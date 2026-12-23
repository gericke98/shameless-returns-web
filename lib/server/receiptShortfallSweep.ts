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
import type { Budget } from "@/lib/budget";
import { shareOf } from "@/lib/routeBudgets";
import {
  healthAlert,
  readStatuses,
  registrationReadHealth,
  shopifyStatusHealth,
  type RegistrationReadHealth,
  type ShopifyStatusHealth,
  utcDay,
} from "@/lib/evidenceHealth";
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
  unreservedLinesOf,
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
  /** Parcels whose decision threw (a database write or read). */
  failed: number;
  alertsQueued: number;
  alertsNotQueued: number;
  /** D8-A / R2-8: how complete each source's evidence was. */
  evidence: { amphora: RegistrationReadHealth; shopify: ShopifyStatusHealth };
  /** Parcels the run's work budget did not reach: decided by the next run. */
  unattempted: string[];
  budgetExhausted: boolean;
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

/**
 * One sweep, per PARCEL (F4-4a §4): every live registration with an
 * unreserved line, plus every registration with an open shortfall. Each is
 * read from Amphora by ITS stored id, its count recorded, and every unreserved
 * line's typed outcome decided by the same aggregate admission uses:
 * `short` → a shortfall case (registration, SKU); anything else uncovered → an
 * investigation (R3-6). A CLOSED/CANCELED Shopify return alone never resolves
 * anything: an unreserved payable line on one is itself an investigation.
 *
 * D8-A: ONE budget, the route's (lib/routeBudgets.ts), through every external
 * read: the parcel reads take at most their share, the Shopify read its own,
 * and a parcel is decided only while the budget lasts — the rest are
 * `unattempted`. A read that did not answer decides nothing: no parcel is
 * judged from an Amphora read that failed, and no line is investigated on a
 * Shopify read that failed (only on one that answered without its return).
 * Throws only when a database read every parcel depends on fails.
 */
export async function sweepReceiptShortfalls(
  job: SystemTarget,
  /** The route's credential per order, to start the parcel emails a refresh recorded (F1: minted by the caller). */
  mint: (orderId: string) => VerifiedOrderId,
  /** The route's ONE work budget (routeBudget("cron/receipt-shortfalls")). */
  budget: Budget,
  now: Date = new Date()
): Promise<ShortfallSweepReport> {
  const report: Omit<ShortfallSweepReport, "evidence"> = {
    scanned: 0, short: 0, resolved: 0, investigations: 0, failed: 0, alertsQueued: 0, alertsNotQueued: 0,
    unattempted: [], budgetExhausted: false,
  };

  const openBefore = await listOpenShortfalls();
  const ids = await registrationsToObserve(
    Array.from(new Set(openBefore.map((r) => r.registrationId).filter((r): r is string => !!r)))
  );
  const parcels = await registrationsByIds(ids);
  // Each parcel's facts, refreshed by the one writer (F4-3 §7, R1), from its own record read by its stored id.
  const outcomes = await refreshRegistrations(
    job,
    parcels.filter((p) => p.amphoraReturnId).map((p) => p.id),
    shareOf(budget, "cron/receipt-shortfalls", "refresh")
  );
  // R1-A10: the starts share the route's one budget (a start it does not reach is recovery's).
  await startParcelEffects(mint, outcomes.flatMap((o) => (o.kind === "refreshed" ? [o] : [])), budget);
  const refreshed = new Map(outcomes.map((o) => [o.registrationId, o]));
  // One bounded read for every parcel's lines (never one query per parcel before the budget is asked).
  const linesOf = await unreservedLinesOf(parcels.map((p) => p.id));
  const returnIds = Array.from(
    new Set(Array.from(linesOf.values()).flatMap((ls) => ls.map((l) => l.returnId).filter((r): r is string => !!r)))
  );
  const statusRead = await readStatuses(
    (ids, b) => getReturnStatusesByIds([...ids], b),
    returnIds,
    shareOf(budget, "cron/receipt-shortfalls", "shopify")
  );
  const shopifyStatus = statusRead.kind === "answered" ? statusRead.statuses : null;

  for (const parcel of parcels) {
    if (budget.exhausted()) {
      report.budgetExhausted = true;
      report.unattempted.push(parcel.id);
      continue;
    }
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
        // Not read (no outcome, or the read did not answer): nothing is decided
        // for this parcel; the evidence report names it and its failure.
        if (!observed || observed.kind === "unreadable") continue;
        if (observed.kind === "absent") {
          if (lines.length > 0) await investigate("no_registration_record", null, `Amphora returned no record for ${parcel.amphoraReturnId}`);
        } else if (observed.kind === "refreshed") {
          // R1-A1: the read's count validity is now the parcel's stored
          // count_state, so the coverage below names an unreadable count per
          // unreserved line (one definition, the same admission reads).
        } else if (observed.kind !== "not-refreshable") {
          // Nothing written (a newer refresh, or a member joined): the next sweep decides this parcel.
          continue;
        }
      }

      // The goods: the same aggregate decision admission takes.
      const coverage = await receiptCoverage(lines.map((l) => l.productsorderId));
      const shortSkus = new Set<string>();
      // R1-A1: a SKU is resolved only on a POSITIVE observation (every line
      // of it covered) — an unreadable or unfinished count proves nothing.
      const unprovenSkus = new Set<string>();
      for (const c of coverage) {
        const line = lines.find((l) => l.productsorderId === c.productsorderId)!;
        if (c.outcome === "covered") continue;
        unprovenSkus.add(line.sku);
        if (c.outcome === "short") {
          shortSkus.add(line.sku);
          continue;
        }
        // R1-A4: a contested parcel's facts prove nothing either way; its
        // undecided identity conflict is the open record, not an investigation.
        if (c.outcome === "identity_contested") continue;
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
      // Positive observation: every SKU whose lines are all covered now (or
      // with no unreserved demand left at all).
      report.resolved += await resolveShortfallsForRegistration(job, parcel.id, Array.from(unprovenSkus));

      // Shopify's word on each unreserved payable line — only from a read
      // that answered: a gid absent from a complete answer is that line's gap.
      for (const line of lines) {
        if (!line.returnId) {
          await investigate("missing_return_identity", line.submissionId, `row ${line.productsorderId} has no Shopify return id`);
          continue;
        }
        if (shopifyStatus === null) continue;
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

  const evidence = {
    amphora: registrationReadHealth(outcomes),
    shopify: shopifyStatusHealth(returnIds, statusRead),
  };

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
    // R2-8: an incomplete source is alerted durably, once per UTC day.
    ...[healthAlert("receipt-shortfalls", evidence.amphora, utcDay(now)), healthAlert("receipt-shortfalls", evidence.shopify, utcDay(now))].filter(
      (a): a is NonNullable<typeof a> => a !== null
    ),
  ];
  const { failed } = await enqueueOpsAlerts(due);
  report.alertsQueued = due.length - failed;
  report.alertsNotQueued = failed;

  return { ...report, evidence };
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
