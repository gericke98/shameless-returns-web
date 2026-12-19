import { NextResponse } from "next/server";
import {
  describeListingFailure,
  LISTING_BUDGET_MS,
  readAmphoraReturns,
} from "@/lib/server/amphoraListing";
import { previewAutoApprove } from "@/lib/server/autoApprovePreview";
import { autoApproveConfig } from "@/lib/server/autoApproveConfig";
import {
  getOrdersWithUnsettledReturns,
  getReturnStatusesByIds,
  getVariantSkusByIds,
} from "@/db/queries";
import { matchConflictAlert, matchReturnsToOrderIds, autoApproveReportableConflicts } from "@/lib/amphoraReturnMatch";
import { decideAutoApprove, type GateLine } from "@/lib/autoApproveGate";
import { admitUnderCap, capReached, countsAgainstCap } from "@/lib/autoApproveCap";
import { LEGACY_UNAPPROVED } from "@/lib/settlement/legacy";
import { classifyRows } from "@/lib/settlement/classify";
import { approveTermsCommand } from "@/lib/settlement/approveTermsCommand";
import { systemTarget } from "@/lib/server/identity";
import { settleSubmission } from "@/lib/settlement/settle";
import { alertOps } from "@/lib/server/opsAlert";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";
import { verifyCronRequest } from "@/lib/server/cron";
import { describeError } from "@/lib/describeError";

/**
 * Settle the returns that are already sitting in the warehouse.
 *
 * Every return in this business is settled by hand today: a human opens the
 * dashboard, decides the return is fine, and clicks. For the overwhelming
 * majority they are confirming two facts — the goods came back, and we have not
 * already paid — and both are readable. This job reads them.
 *
 * DRY BY DEFAULT. `AUTO_APPROVE_ENABLED` must be set to "true" before a single
 * euro moves, so deploying this route does nothing until someone deliberately
 * arms it.
 *
 * Three explicit modes (plan 2026-12-14, D1–D4):
 *   · `manual-dry` (`?dry=1`): writes nothing and sends nothing — no conflict
 *     outbox entry, no alert, no hold. It returns the real admission
 *     decisions for every outstanding order (D4).
 *   · `unarmed` (the schedule while AUTO_APPROVE_ENABLED is not "true"):
 *     today's report, its conflict alerts, and the listing-failure alert, so
 *     a broken schedule is still heard.
 *   · `armed`: settles.
 * Every mode reads Amphora's COMPLETE listing or does no listing-dependent
 * work at all.
 */
// 300 gives the run room; it is no longer what keeps a payout from happening
// twice. Every external effect is an operation in the settlement ledger,
// claimed and dispatched through conditional UPDATEs before Shopify is called
// (lib/settlement/), so a run killed mid-flight leaves a `dispatched` row that
// the recovery cron judges from Shopify's own evidence — never a second card.
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/** Stop STARTING new settlements this long into the run, well inside
 *  `maxDuration`, so the response still gets sent. Anything admitted and not
 *  yet run is finished by /api/cron/settlement-recovery. */
const BUDGET_MS = 40_000;

export async function GET(req: Request) {
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const runStartedAt = Date.now();
  // Armed only by an explicit env var. An operator who deploys and forgets gets
  // a report, not a hundred payouts.
  const mode: "manual-dry" | "unarmed" | "armed" =
    url.searchParams.get("dry") === "1"
      ? "manual-dry"
      : process.env.AUTO_APPROVE_ENABLED === "true"
        ? "armed"
        : "unarmed";
  const dry = mode !== "armed";
  const { cap, graceDays } = autoApproveConfig();

  // Every page, or nothing (plan 2026-12-14): a return listed only on page 2
  // is owed exactly like one on page 1.
  const listing = await readAmphoraReturns(
    { kind: "all" },
    { caller: "auto-approve", deadline: runStartedAt + LISTING_BUDGET_MS }
  );
  const listedAt = Date.now();
  if (!listing.ok) {
    const failure = listing.failure;
    console.error("[auto-approve] Amphora listing unreadable:", describeListingFailure(failure));
    let alertsNotQueued = 0;
    if (mode !== "manual-dry") {
      const day = new Date().toISOString().slice(0, 10);
      ({ failed: alertsNotQueued } = await enqueueOpsAlerts([
        {
          dedupeKey: `amphora-listing:auto-approve:${failure.kind}:${day}`,
          subject: `[returns] AMPHORA LISTING UNREADABLE — auto-approve (${failure.kind}, ${day})`,
          body: [
            `Auto-approve could not read Amphora's complete returns listing, so it settled,`,
            `recorded and queued nothing this run (mode: ${mode}).`,
            ``,
            `First failure today: ${describeListingFailure(failure)}`,
          ].join("\n"),
        },
      ]));
    }
    return NextResponse.json(
      { error: "Amphora listing unreadable", failure: failure.kind, mode, alertsNotQueued },
      { status: 502 }
    );
  }

  // A conflicted Amphora record is refused by the matcher, so its order finds no
  // record here and is held. The alert is queued; /api/cron/ops-alerts delivers it.
  const { matches, conflicts } = matchReturnsToOrderIds(listing.records);
  const amphoraByOrderId = new Map(matches.map((m) => [m.orderId, m]));
  const orders = await getOrdersWithUnsettledReturns();
  // Report what is ours: any conflict involving a record we created, and one
  // among Amphora's own records only when this run would otherwise settle it.
  const reportable = autoApproveReportableConflicts(conflicts, new Set(orders.map((o: any) => String(o.id))));
  // A manual dry run queues nothing: it lists what it WOULD have alerted.
  let { failed: alertsNotQueued } =
    mode === "manual-dry" ? { failed: 0 } : await enqueueOpsAlerts(reportable.map(matchConflictAlert));

  // One batched Shopify read for the whole run, not one per order.
  const allReturnIds = orders.flatMap((o: any) =>
    o.products.filter((p: any) => !p.refunded && p.return_id).map((p: any) => p.return_id)
  );
  let shopifyReturnStatus: Record<string, string | undefined>;
  try {
    shopifyReturnStatus = await getReturnStatusesByIds(allReturnIds);
  } catch (error: any) {
    // Without this we cannot tell paid from unpaid, and the whole point of the
    // job is not paying twice. Refuse the run.
    console.error("[auto-approve] could not read Shopify return statuses:", describeError(error));
    return NextResponse.json({ error: "Shopify unreachable" }, { status: 502 });
  }

  // Likewise ONE read for every confirmed line in the sweep. This used to sit
  // inside the loop — one Shopify round trip per scanned order, which on the
  // current backlog is on its own most of a minute before a single euro moves.
  // Settled lines too: the receipt pool nets out what they already used, so
  // their SKU is needed as much as a pending line's.
  const allVariantIds = orders.flatMap((o: any) =>
    o.products.map((p: any) => String(p.variant_id))
  );
  let skusById: Record<string, string>;
  try {
    skusById = await getVariantSkusByIds(allVariantIds);
  } catch (error: any) {
    // An unresolved SKU is never eligible, so a failure here would hold every
    // order for a reason that says nothing. Refuse the run instead.
    console.error("[auto-approve] could not read variant SKUs:", describeError(error));
    return NextResponse.json({ error: "Shopify unreachable" }, { status: 502 });
  }

  if (mode === "manual-dry") {
    // D4: the real gate and the real admission reads for EVERY outstanding
    // order, uncapped and unbudgeted, plus the capped forecast. Nothing is
    // written or sent, on a conflict, a throw or anything else.
    const readsDoneAt = Date.now();
    const preview = await previewAutoApprove({
      orders,
      amphoraByOrderId,
      shopifyReturnStatus,
      skusById,
      now: new Date(),
      graceDays,
      cap,
      orderTarget: (orderId) => systemTarget(orderId, "auto-approve"),
    });
    return NextResponse.json({
      mode,
      dry: true,
      listing: { pages: listing.pages, records: listing.records.length, rawCount: listing.rawCount, duplicates: listing.duplicates },
      ...preview,
      conflictsWouldAlert: reportable.map((c) => ({ kind: c.kind, amphoraId: c.amphoraId, dedupeKey: matchConflictAlert(c).dedupeKey })),
      timingsMs: {
        listing: listedAt - runStartedAt,
        reads: readsDoneAt - listedAt,
        decisions: Date.now() - readsDoneAt,
        total: Date.now() - runStartedAt,
      },
    });
  }

  const held: Array<{ order: string; reason: string }> = [];
  /** Admitted, not yet paid: in flight, goods pending, or unresolved. */
  const unfinished: Array<{ order: string; row: number; status: string }> = [];
  /** Orders classified (pass 1: every outstanding order). */
  let scanned = 0;
  /** Orders whose owned rows pass 2 reached before the cap or the budget stopped it. */
  let entered = 0;
  let settledCount = 0;
  let capped = false;
  let budgetExhausted = false;
  const startedAt = Date.now();

  // Named for the alerts below: only a throw AFTER `settleSubmission` was
  // entered may claim money might have moved.
  const alertThrow = async (label: string, enteredSettle: boolean, error: unknown) => {
    // One bad order must not stop the sweep — the rest are still owed their
    // money.
    console.error(`[auto-approve] ${label} failed:`, describeError(error));
    held.push({ order: label, reason: "threw" });
    // Say only what is true. A throw BEFORE the first `settleSubmission`
    // cannot have moved a cent, and an alert that says otherwise sends
    // whoever is on call hunting a refund that never happened — this repo
    // has already done that once.
    await alertOps(
      enteredSettle
        ? `[returns] AUTO-APPROVE FAILED — order ${label}`
        : `[returns] AUTO-APPROVE HELD — order ${label}`,
      enteredSettle
        ? [
            `The auto-approve run threw while settling ${label}.`,
            `Every effect is an operation in the settlement ledger, so nothing is paid twice: anything dispatched is judged from Shopify's evidence by the recovery cron.`,
            `Check the order's settlement operations if this repeats.`,
            `Error: ${describeError(error)}`,
          ].join("\n")
        : [
            `The auto-approve run threw while EVALUATING ${label}, before any payout was attempted.`,
            `NO MONEY MOVED and nothing was written. The order is simply held for the next run.`,
            `Error: ${describeError(error)}`,
          ].join("\n")
    );
  };

  // Pass 1 — classification, for EVERY order, before the cap (plan rev 4.5
  // F1, rev 4.3 #8): the gate, then the one classifier the preview also uses
  // (lib/settlement/classify.ts). `classifyRows` writes nothing (D4 = A), so
  // dry and armed make the SAME lookups. Every hold is recorded here, and the
  // armed run raises its alert in this run, whichever order fills the cap: a
  // held line (a legacy row with no approved terms, or any other admission
  // hold) never takes a place under the cap and is never counted settled.
  // Neither capped nor budgeted: it reads only our database, as the preview.
  const toSettle: Array<{ label: string; owned: Array<{ id: number; submissionId: string }> }> = [];
  for (const order of orders as any[]) {
    scanned += 1;
    const label = order.orderNumber ?? String(order.id);
    try {
      const lines: GateLine[] = order.products.map((p: any) => ({
        id: String(p.id),
        variant_id: String(p.variant_id),
        quantity: Number(p.quantity),
        return_id: p.return_id ?? null,
        refunded: p.refunded ?? false,
        confirmed: p.confirmed ?? false,
        sku: skusById[String(p.variant_id)] ?? null,
      }));

      const verdict = decideAutoApprove({
        lines,
        amphora: amphoraByOrderId.get(String(order.id))?.ret ?? null,
        shopifyReturnStatus,
        now: new Date(),
        graceDays,
      });

      if (!verdict.settle) {
        held.push({ order: label, reason: verdict.reason });
        continue;
      }

      const classified = await classifyRows(
        systemTarget(String(order.id), "auto-approve"),
        verdict.lines.map((line) => Number(line.id))
      );
      const unapproved: number[] = [];
      for (const { id, held: why } of classified.held) {
        held.push({ order: label, reason: `held:${why}` });
        if (why === LEGACY_UNAPPROVED) {
          unapproved.push(id);
          if (dry) console.log(`[auto-approve] WOULD hold ${label} / row ${id} (${LEGACY_UNAPPROVED})`);
        } else if (!dry) {
          await alertNotSettled(label, `held:${why}`);
        }
      }
      if (!dry && unapproved.length) {
        const { failed } = await enqueueOpsAlerts(legacyUnapprovedAlerts(order, label, unapproved));
        alertsNotQueued += failed;
      }
      if (classified.owned.length) toSettle.push({ label, owned: classified.owned });
    } catch (error: any) {
      await alertThrow(label, false, error);
    }
  }

  // Pass 2 — settlement: only owned rows, in the same order, under the cap
  // and the budget. The capacity rules are shared with the preview's capped
  // forecast (lib/autoApproveCap.ts). Settlement executes a SUBMISSION, never
  // a row: the admitted rows are grouped by the agreement they belong to.
  for (const { label, owned } of toSettle) {
    if (capReached(cap, settledCount)) {
      capped = true;
      break;
    }
    if (Date.now() - startedAt >= BUDGET_MS) {
      budgetExhausted = true;
      break;
    }
    entered += 1;

    let enteredSettle = false;
    try {
      const bySubmission = new Map<string, number[]>();
      const { take, cut } = admitUnderCap(owned.map((o) => o.id), cap, settledCount);
      if (cut) capped = true;
      const ownerOf = new Map(owned.map((o) => [o.id, o.submissionId]));
      for (const id of take) {
        const submissionId = ownerOf.get(id)!;
        if (dry) {
          settledCount += 1;
          console.log(`[auto-approve] WOULD settle ${label} / row ${id} (submission ${submissionId})`);
          continue;
        }
        bySubmission.set(submissionId, [...(bySubmission.get(submissionId) ?? []), id]);
      }

      for (const [submissionId, ids] of Array.from(bySubmission)) {
        if (Date.now() - startedAt >= BUDGET_MS) {
          budgetExhausted = true;
          break;
        }
        enteredSettle = true;
        const report = await settleSubmission(systemTarget("auto-approve"), submissionId, ids, {
          deadline: startedAt + BUDGET_MS,
        });
        for (const line of report.lines) {
          if (!countsAgainstCap(line.status)) {
            held.push({ order: label, reason: line.status });
            continue;
          }
          settledCount += 1;
          if (line.status !== "paid") {
            // In flight or unresolved: the ledger owns it now. Recovery
            // finishes what is in flight; an unresolved op already raised its
            // own durable alert.
            unfinished.push({ order: label, row: line.productsorderId, status: line.status });
          }
          console.log(`[auto-approve] ${label} / row ${line.productsorderId}: ${line.status}`);
        }
        const refused = report.lines.filter((l) => l.status.startsWith("held:"));
        if (refused.length && report.holdId) {
          // A settlement hold refused it: the hold raised its own alert once,
          // with the commands that resolve it. Repeating it every run only
          // buries the alerts that need someone.
          console.log(`[auto-approve] ${label}: held by settlement hold ${report.holdId}; its own alert stands`);
        } else if (refused.length) {
          await alertNotSettled(label, refused.map((l) => `row ${l.productsorderId}: ${l.status}`).join(", "));
        }
      }
    } catch (error: any) {
      await alertThrow(label, enteredSettle, error);
    }
  }

  // Name the held orders. A bare count tells whoever is on call that something
  // is waiting but not which customer — the delay this job exists to end.
  if (held.length) {
    console.warn(
      `[auto-approve] held ${held.length}: ` +
        held.map((h) => `${h.order} (${h.reason})`).join(", ")
    );
  }

  if (budgetExhausted) {
    console.warn(
      `[auto-approve] stopped at the ${BUDGET_MS}ms budget after settling ${entered} of ${toSettle.length} orders (${scanned} classified); the rest wait for the next run.`
    );
  }

  return NextResponse.json({
    scanned,
    settled: settledCount,
    held,
    unfinished,
    capped,
    budgetExhausted,
    dry,
    mode,
    conflicts: conflicts.length,
    alertsNotQueued,
  });
}

/**
 * D4 = A (plan 2026-12-15 rev 4.1 #2): legacy rows the gate found ready that
 * have no approved terms and no reconciliation evidence. One durable alert
 * per Shopify return, keyed by that return, so it is raised once and never
 * repeated each run. It says what the state proves — nothing approved, so
 * nothing paid — and never claims the customer is owed: that is exactly what
 * no record says yet.
 */
function legacyUnapprovedAlerts(
  order: { id: unknown; products: Array<{ id: unknown; return_id?: string | null }> },
  label: string,
  rows: number[]
): Array<{ dedupeKey: string; subject: string; body: string }> {
  const returnOf = new Map(order.products.map((p) => [Number(p.id), p.return_id ?? null]));
  const byReturn = new Map<string, number[]>();
  for (const id of rows) {
    const ret = String(returnOf.get(id) ?? "");
    byReturn.set(ret, [...(byReturn.get(ret) ?? []), id]);
  }
  return Array.from(byReturn, ([ret, ids]) => ({
    dedupeKey: `legacy-unapproved:${ret}`,
    subject: `[returns] LEGACY RETURN HELD — order ${label} (no approved terms)`,
    body: [
      `Auto-approve found order ${label} (id ${String(order.id)}) ready in the warehouse and did not settle it.`,
      `Shopify return: ${ret}`,
      `Rows: ${ids.join(", ")}`,
      ``,
      `These rows were confirmed before submissions existed and have no approved terms or evidence (held ${LEGACY_UNAPPROVED}, D4 = A).`,
      `Nothing was paid and nothing was written. They stay held until an operator records approved terms or reconciliation evidence for them.`,
      ``,
      `To approve this basket's terms, start from the dry run (W4; it writes nothing and prints the --terms digest --write needs):`,
      `  ${approveTermsCommand(String(order.id), ret, ids)}`,
    ].join("\n"),
  }));
}

/**
 * A REFUSAL is not a gate hold. The gate holds for ordinary reasons by the
 * hundred; reaching here means the gate said yes and admission (or Shopify)
 * refused, so a customer is owed money and only a human can unstick it.
 *
 * Says only what the state proves (S2 plan L8): an admission hold means THIS
 * run dispatched nothing — it proves nothing about earlier runs, which may
 * have paid a sibling effect (finding 11); a rejected effect did not happen,
 * but a sibling effect of the same line (its gift card, say) may already be
 * done — and stays done, never repeated.
 */
async function alertNotSettled(label: string, reason: string) {
  const rejected = reason.includes("held:rejected:");
  await alertOps(
    `[returns] AUTO-APPROVE NOT SETTLED — order ${label}`,
    [
      `The auto-approve run judged ${label} eligible and then could not pay it.`,
      `Reason: ${reason}`,
      rejected
        ? `Shopify REJECTED an effect, so that effect did not happen. Any other effect of the line already recorded done stays done and is never repeated — check the order's settlement operations.`
        : `This run dispatched nothing to Shopify (admission was refused). That says nothing about effects earlier runs may have recorded — check the order's settlement operations before assuming the customer received nothing.`,
      `The customer is still owed. This will keep failing every run until someone looks.`,
    ].join("\n")
  );
}
