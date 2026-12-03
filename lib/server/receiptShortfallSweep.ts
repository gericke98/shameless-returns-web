import "server-only";
// Short-receipt detection: the warehouse counted fewer units of a SKU than the
// customer still has open. Records each case, resolves it on evidence, and
// alerts ops durably (stage 1 at once, stage 2 after 7 days unresolved).
//
// NOT a server action: nothing here is callable from a client. Runs from
// /api/cron/receipt-shortfalls. It never settles, refunds or emails a customer.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";
import { getReturnStatusesByIds } from "@/db/queries";
import type { SystemTarget, VerifiedOrderId } from "@/lib/server/identity";
import { startParcelEffects } from "@/lib/lifecycle/dispatch";
import {
  advanceShortfallStages,
  listOpenShortfalls,
  recordShortfall,
  resolveShortfallsForRegistration,
  shortfallAlertKey,
  type ShortfallRow,
} from "@/db/receiptShortfalls";
import { Budget } from "@/lib/budget";
import { refreshRegistrations } from "@/lib/parcels/refresh";
import {
  advanceInvestigationStages,
  dueInvestigationStage,
  investigationAlertKey,
  listOpenInvestigations,
  openInvestigation,
  receiptCoverage,
  registrationsByIds,
  registrationsToObserve,
  resolveSettledInvestigations,
  skuBalances,
  unreservedLines,
  WAIT_ALERT_DAYS,
  WAIT_ESCALATE_DAYS,
  type InvestigationCause,
  type InvestigationRow,
} from "@/lib/parcels/receipt";
import { dashboardLinkForAlert } from "./serviceEnv";
import { describeError } from "@/lib/describeError";

export const ESCALATE_AFTER_DAYS = 7;
const MS_PER_DAY = 86_400_000;

export type ShortfallSweepReport = {
  scanned: number;
  short: number;
  resolved: number;
  investigations: number;
  failed: number;
  alertsQueued: number;
  alertsNotQueued: number;
};

type OrderLabel = { id: string; orderNumber: string | null; email: string | null };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

async function orderLabels(ids: readonly string[]): Promise<Map<string, OrderLabel>> {
  if (ids.length === 0) return new Map();
  const list = sql`${`{${ids.map((i) => `"${i.replace(/"/g, "")}"`).join(",")}}`}::text[]`;
  const rows = rowsOf(await readQuery(sql`SELECT id, order_number, email FROM orders WHERE id = ANY (${list})`));
  return new Map(
    rows.map((r) => [String(r.id), { id: String(r.id), orderNumber: r.order_number ?? null, email: r.email ?? null }])
  );
}

async function awaitingSince(registrationId: string): Promise<Date | null> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT awaiting_registration_since FROM parcel_registrations WHERE id = ${registrationId}`)
  );
  return row?.awaiting_registration_since ? new Date(row.awaiting_registration_since) : null;
}

/** The refresh share of the sweep (its cron has the default 300 s; this leaves the rest to Shopify and alerts). */
const SWEEP_REFRESH_BUDGET_MS = 120_000;

/**
 * One sweep, per PARCEL (F4-4a §4): every live registration with an
 * unreserved line, plus every registration with an open shortfall. Each is
 * read from Amphora by ITS stored id, its count recorded, and every unreserved
 * line's typed outcome decided by the same aggregate admission uses:
 * `short` → a shortfall case (registration, SKU); anything else uncovered → an
 * investigation (R3-6). A CLOSED/CANCELED Shopify return alone never resolves
 * anything: an unreserved payable line on one is itself an investigation.
 * Throws only when a read every parcel depends on fails (Amphora by id,
 * Shopify statuses); a per-parcel failure is counted and the rest go ahead.
 */
export async function sweepReceiptShortfalls(
  job: SystemTarget,
  /** The route's credential per order, to start the parcel emails a refresh recorded (F1: minted by the caller). */
  mint: (orderId: string) => VerifiedOrderId,
  now: Date = new Date(),
  budget: Budget = Budget.of(SWEEP_REFRESH_BUDGET_MS)
): Promise<ShortfallSweepReport> {
  const report: ShortfallSweepReport = {
    scanned: 0, short: 0, resolved: 0, investigations: 0, failed: 0, alertsQueued: 0, alertsNotQueued: 0,
  };

  const openBefore = await listOpenShortfalls();
  const ids = await registrationsToObserve(
    Array.from(new Set(openBefore.map((r) => r.registrationId).filter((r): r is string => !!r)))
  );
  const parcels = await registrationsByIds(ids);
  // Each parcel's facts, refreshed by the one writer (F4-3 §7, R1), from its own record read by its stored id.
  const outcomes = await refreshRegistrations(job, parcels.filter((p) => p.amphoraReturnId).map((p) => p.id), budget);
  await startParcelEffects(mint, outcomes.flatMap((o) => (o.kind === "refreshed" ? [o] : [])));
  const refreshed = new Map(outcomes.map((o) => [o.registrationId, o]));
  const linesOf = new Map<string, Awaited<ReturnType<typeof unreservedLines>>>();
  for (const parcel of parcels) linesOf.set(parcel.id, await unreservedLines(parcel.id));
  const shopifyStatus = await getReturnStatusesByIds(
    Array.from(new Set(Array.from(linesOf.values()).flatMap((ls) => ls.map((l) => l.returnId).filter((r): r is string => !!r))))
  );

  for (const parcel of parcels) {
    report.scanned += 1;
    try {
      const lines = linesOf.get(parcel.id) ?? [];
      const investigate = async (cause: InvestigationCause, submissionId: string | null, detail: string, since: Date | null = null) => {
        await openInvestigation(job, { orderId: parcel.orderId, registrationId: parcel.id, submissionId }, cause, detail, since);
        report.investigations += 1;
      };

      // The parcel's own record, by its stored id.
      if (parcel.amphoraReturnId) {
        const observed = refreshed.get(parcel.id);
        if (!observed || observed.kind === "unreadable") {
          throw new Error(`Amphora record ${parcel.amphoraReturnId} unreadable${observed ? `: ${observed.error}` : ""}`);
        }
        if (observed.kind === "absent") {
          if (lines.length > 0) await investigate("no_registration_record", null, `Amphora returned no record for ${parcel.amphoraReturnId}`);
        } else if (observed.kind === "refreshed") {
          if (observed.observation.kind === "unreadable_count") {
            await investigate("unreadable_count", null, `${parcel.amphoraReturnId}: ${observed.observation.reason}`);
          }
        } else if (observed.kind !== "not-refreshable") {
          // Nothing written (a newer refresh, or a member joined): the next sweep decides this parcel.
          continue;
        }
      }

      // The goods: the same aggregate decision admission takes.
      const coverage = await receiptCoverage(lines.map((l) => l.productsorderId));
      const shortSkus = new Set<string>();
      for (const c of coverage) {
        const line = lines.find((l) => l.productsorderId === c.productsorderId)!;
        if (c.outcome === "covered") continue;
        if (c.outcome === "short") {
          shortSkus.add(line.sku);
          continue;
        }
        const since = c.outcome === "awaiting_registration" ? await awaitingSince(parcel.id) : null;
        await investigate(c.outcome, line.submissionId, `row ${c.productsorderId} (${line.sku}): ${c.outcome}`, since);
      }
      if (shortSkus.size > 0) {
        const balances = await skuBalances(parcel.id);
        const returnIds = Array.from(new Set(lines.map((l) => l.returnId).filter((r): r is string => !!r)));
        for (const sku of Array.from(shortSkus).sort()) {
          const b = balances.find((x) => x.sku === sku)!;
          await recordShortfall(job, {
            registrationId: parcel.id,
            amphoraReturnId: parcel.amphoraReturnId ?? "",
            orderId: parcel.orderId,
            sku,
            shopifyReturnIds: returnIds,
            declaredQty: b.unreserved,
            receivedQty: Math.max(0, b.received - b.reserved),
          });
          report.short += 1;
        }
      }
      // Positive observation: every SKU not short now is covered (or has no
      // unreserved demand left at all).
      report.resolved += await resolveShortfallsForRegistration(job, parcel.id, Array.from(shortSkus));

      // Shopify's word on each unreserved payable line.
      for (const line of lines) {
        if (!line.returnId) {
          await investigate("missing_return_identity", line.submissionId, `row ${line.productsorderId} has no Shopify return id`);
          continue;
        }
        const status = shopifyStatus[line.returnId];
        if (status === undefined) {
          await investigate("unreadable_shopify_read", line.submissionId, `${line.returnId} could not be read`);
        } else if (status === "CLOSED") {
          await investigate("closed_in_shopify_with_payable_lines", line.submissionId, `${line.returnId} is CLOSED; row ${line.productsorderId} holds no reservation`);
        } else if (status !== "OPEN") {
          await investigate("non_open_shopify_return", line.submissionId, `${line.returnId} is ${status}`);
        }
      }
    } catch (error: any) {
      report.failed += 1;
      console.error(`[receipt-shortfalls] registration ${parcel.id} failed:`, describeError(error));
    }
  }
  report.resolved += await resolveSettledInvestigations(job);

  // Stages advance only on what Postmark accepted (read from the outbox), then
  // whatever is due is queued. Re-queuing an already-queued key is a no-op.
  await advanceShortfallStages(job);
  await advanceInvestigationStages(job);
  const shortfalls = await listOpenShortfalls();
  const investigations = await listOpenInvestigations();
  const labels = await orderLabels(
    Array.from(new Set([...shortfalls.map((r) => r.orderId), ...investigations.map((r) => r.orderId)]))
  );
  const due = [
    ...shortfalls.flatMap((row) => {
      const stage = dueStage(row, now);
      return stage ? [shortfallAlert(row, labels.get(row.orderId) ?? null, stage)] : [];
    }),
    ...investigations.flatMap((row) => {
      const stage = dueInvestigationStage(row, now);
      return stage ? [investigationAlert(row, labels.get(row.orderId) ?? null, stage)] : [];
    }),
  ];
  const { failed } = await enqueueOpsAlerts(due);
  report.alertsQueued = due.length - failed;
  report.alertsNotQueued = failed;

  return report;
}

export function investigationAlert(
  row: InvestigationRow,
  order: OrderLabel | null,
  stage: 1 | 2
): { dedupeKey: string; subject: string; body: string } {
  const label = order?.orderNumber ?? `order id ${row.orderId}`;
  return {
    dedupeKey: investigationAlertKey(row, stage),
    subject:
      stage === 1
        ? `[returns] RECEIPT INVESTIGATION — ${label} (${row.cause})`
        : `[returns] RECEIPT INVESTIGATION ESCALATED — ${label} (${row.cause})`,
    body: [
      `A parcel's lines cannot be settled and need a person: ${row.cause}.`,
      ``,
      `Order:         ${label}`,
      `Customer:      ${order?.email ?? "(unknown)"}`,
      `Registration:  ${row.registrationId ?? "(none)"}`,
      `Submission:    ${row.submissionId ?? "(whole parcel)"}`,
      `Detail:        ${row.detail ?? ""}`,
      `Blocked since: ${row.blockedSince.toISOString()}`,
      `Dashboard:     ${dashboardLinkForAlert()}`,
      ``,
      `It closes only by settlement, a disposition, or`,
      `registration-ops resolve-investigation with evidence — never by waiting`,
      `(waiting causes alert at ${WAIT_ALERT_DAYS} days and escalate at ${WAIT_ESCALATE_DAYS}).`,
    ].join("\n"),
  };
}

/** Which alert, if any, an open case is owed now. */
export function dueStage(
  row: Pick<ShortfallRow, "alertStage" | "firstAlertAcceptedAt">,
  now: Date
): 1 | 2 | null {
  if (row.alertStage === 0) return 1;
  if (
    row.alertStage === 1 &&
    row.firstAlertAcceptedAt &&
    now.getTime() - new Date(row.firstAlertAcceptedAt).getTime() >= ESCALATE_AFTER_DAYS * MS_PER_DAY
  ) {
    return 2;
  }
  return null;
}

export function shortfallAlert(
  row: ShortfallRow,
  order: OrderLabel | null,
  stage: 1 | 2
): { dedupeKey: string; subject: string; body: string } {
  const label = order?.orderNumber ?? `order id ${row.orderId}`;
  const dashboard = dashboardLinkForAlert();
  return {
    dedupeKey: shortfallAlertKey(row, stage),
    subject:
      stage === 1
        ? `[returns] SHORT RECEIPT — ${label} (${row.sku})`
        : `[returns] SHORT RECEIPT UNRESOLVED ${ESCALATE_AFTER_DAYS} DAYS — ${label} (${row.sku})`,
    body: [
      stage === 2
        ? `This short receipt was first reported ${ESCALATE_AFTER_DAYS} days ago and is still open.`
        : `The warehouse counted fewer units than the customer returned on this order.`,
      ``,
      `Order:      ${label}`,
      `Customer:   ${order?.email ?? "(unknown)"}`,
      `SKU:        ${row.sku} — declared ${row.declaredQty}, received ${row.receivedQty}`,
      `Parcel:     ${row.registrationId ?? "(none)"} (Amphora ${row.amphoraReturnId || "(none)"})`,
      `Shopify:    ${(row.shopifyReturnIds ?? []).join(", ") || "(none)"}`,
      `Dashboard:  ${dashboard}`,
      ``,
      `Auto-approve holds this order until it is resolved. What to do:`,
      `- Ask the customer whether they sent the garment.`,
      `- If they kept it: withdraw that line by hand.`,
      `- If they sent it: open an Amphora "order chn_ret" ticket to recount.`,
      ``,
      `This case closes by itself once the count is corrected or the lines are settled.`,
      `A closed Shopify return alone does not close it.`,
    ].join("\n"),
  };
}
