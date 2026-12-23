import { NextResponse } from "next/server";
import { routeBudget, shareOf } from "@/lib/routeBudgets";
import { healthAlert, registrationReadHealth, utcDay } from "@/lib/evidenceHealth";
import { refreshRegistrations, registrationsToRefresh, type RefreshOutcome } from "@/lib/parcels/refresh";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";
import { settleStaleProposals } from "@/lib/server/checkoutSettlement";
import { reconcilePayLinks } from "@/lib/methodChange/payment";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";
import { startParcelEffects } from "@/lib/lifecycle/dispatch";
import { describeError } from "@/lib/describeError";

/**
 * Refresh every live parcel registration that stores an Amphora return id
 * (F4-3 §7): in pages of 50, the least recently refreshed first, each through
 * the one writer of a registration's facts (lib/parcels/refresh.ts). Nothing
 * is matched by order: a record no registration stores is not ours to apply.
 * The webhook is the same trigger; whichever refreshes first writes, the other
 * finds the version moved (stale-observation) or nothing new.
 *
 * D8-A: ONE budget for the whole run (lib/routeBudgets.ts "cron/amphora-sync";
 * the literal below must equal it — Next reads it from the AST): the stale
 * proposals and the pay links each take at most their share of it, the
 * refresh the rest; the reserve after it is the emails' start and the report.
 */
export const maxDuration = 60;

const PAGE = 50;
// Always hit Amphora; a cached response would defeat the point.
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const budget = routeBudget("cron/amphora-sync");
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // The job's capability, minted at its entry after the cron secret (F1 spec §11).
  const job = systemTarget("amphora-sync");

  // Bookkeeping, before the Amphora call so an Amphora outage does not skip
  // it: proposals awaiting payment for longer than a Stripe session can stay
  // open are SETTLED on Stripe's evidence (lib/server/checkoutSettlement.ts,
  // F4-1 T9.2) — an expired session releases the proposal's lines, a complete
  // one is accepted exactly as the webhook would. Age only selects them; it
  // never proves nobody paid. Each order's credential is minted here (F1).
  let abandonedSubmissions = 0;
  try {
    const settled = await settleStaleProposals((orderId) => systemTarget(orderId, "amphora-sync"), {
      deadline: shareOf(budget, "cron/amphora-sync", "staleProposals").deadlineAt(),
    });
    abandonedSubmissions = settled.released.length;
    for (const f of settled.failed) {
      console.error(`[amphora-sync] proposal ${f.submission} not settled: ${f.error}`);
    }
    for (const u of settled.unsettled) {
      console.error(`[amphora-sync] proposal ${u.submission} left awaiting payment: ${u.detail}`);
    }
  } catch (error: any) {
    console.error("[amphora-sync] could not settle stale proposals:", describeError(error));
  }

  // Change-method R2-3: every method change awaiting its pay link is READ at
  // Stripe (lib/methodChange/payment.ts) — a payment whose webhook never came
  // is applied through the one application, an expired link expires the
  // change, a link never attached is attached. Its own budget.
  try {
    const links = await reconcilePayLinks((orderId) => systemTarget(orderId, "amphora-sync"), {
      deadline: shareOf(budget, "cron/amphora-sync", "payLinks").deadlineAt(),
    });
    for (const f of links.failed) console.error(`[amphora-sync] method change ${f.change} not reconciled: ${f.error}`);
  } catch (error: any) {
    console.error("[amphora-sync] could not reconcile method-change pay links:", describeError(error));
  }

  const seen = new Set<string>();
  const outcomes: RefreshOutcome[] = [];
  let unattempted: string[] = [];
  let unattemptedComplete = true;
  // R1-A10: the refresh pages have their own share, so the effect starts and
  // the evidence report below always have the rest of the one budget.
  const refreshBudget = shareOf(budget, "cron/amphora-sync", "refresh");
  // A listing or a page that throws ends the paging, never the run: what was
  // committed before it is still started, reported and alerted (the evidence
  // contract holds on every controlled exit), and the route then answers 500.
  let pagingFailed: string | null = null;
  try {
    while (!refreshBudget.exhausted()) {
      const page = (await registrationsToRefresh(seen.size + PAGE)).filter((id) => !seen.has(id)).slice(0, PAGE);
      if (page.length === 0) break;
      for (const id of page) seen.add(id);
      outcomes.push(...(await refreshRegistrations(job, page, refreshBudget)));
    }
    // D8-A: what the budget did not reach (the next page), reported apart from
    // what it could not read. One id past that page says whether more remain:
    // then the listing is a lower bound, and the report says so (P2).
    if (refreshBudget.exhausted()) {
      const next = (await registrationsToRefresh(seen.size + PAGE + 1)).filter((id) => !seen.has(id));
      unattempted = next.slice(0, PAGE);
      unattemptedComplete = next.length <= PAGE;
    }
  } catch (error) {
    pagingFailed = describeError(error);
    console.error("[amphora-sync] registration paging failed; reporting what was committed:", pagingFailed);
  }

  // After every commit: the parcel emails the refreshes recorded go to the
  // executor, within the budget (a start it does not reach is recovery's).
  const starts = await startParcelEffects(
    (orderId) => systemTarget(orderId, "amphora-sync"),
    outcomes.flatMap((o) => (o.kind === "refreshed" ? [o] : [])),
    budget
  );

  const count = (kind: RefreshOutcome["kind"]) => outcomes.filter((o) => o.kind === kind).length;
  const absent = outcomes.filter((o): o is Extract<RefreshOutcome, { kind: "absent" }> => o.kind === "absent");
  const changed = outcomes.filter(
    (o): o is Extract<RefreshOutcome, { kind: "refreshed" }> =>
      o.kind === "refreshed" &&
      (o.decision.status !== null || o.decision.tracking !== null || o.decision.exception !== undefined || o.effects.length > 0)
  );
  for (const o of changed) {
    console.log(`[amphora-sync] parcel ${o.registrationId}: ${o.record.internal_status}${o.effects.length ? ` (${o.effects.length} email effect(s))` : ""}`);
  }

  // A registration that stores an id Amphora does not return is a parcel we
  // can no longer observe: a human's, said once per parcel.
  const alertsToQueue = absent.map((o) => ({
    dedupeKey: `registration-absent:${o.registrationId}`,
    subject: `[returns] AMPHORA HAS NO RECORD FOR A PARCEL WE STORE — ${o.amphoraReturnId}`,
    body: [
      `Parcel ${o.registrationId} (order ${o.orderId}) stores Amphora return ${o.amphoraReturnId},`,
      `and Amphora returned no record for it. Its status can no longer be observed.`,
      `Check the return in Amphora; correct the stored id with registration-ops link if it changed.`,
    ].join("\n"),
  }));

  // R2-8: the reads' completeness, aggregated with registration ids, failure
  // kinds and the work committed — complete, partial, unreadable or
  // budget-exhausted — and alerted DURABLY once per UTC day when incomplete
  // (2026-09-03: ~15 h of silence was an every-read failure nobody heard).
  const health = registrationReadHealth(outcomes, unattempted, unattemptedComplete);
  const healthAlertDue = healthAlert("amphora-sync", health, utcDay(new Date()));
  if (healthAlertDue) alertsToQueue.push(healthAlertDue);
  if (pagingFailed !== null) {
    // R1-A10: the registrations past the failure were not reached; said durably, once per UTC day.
    alertsToQueue.push({
      dedupeKey: `amphora-sync-paging-failed:${new Date().toISOString().slice(0, 10)}`,
      subject: `[returns] AMPHORA SYNC STOPPED PAGING — parcels after ${seen.size} not refreshed`,
      body: [
        `Listing or refreshing a page of parcel registrations failed: ${pagingFailed}`,
        `The ${outcomes.length} refresh outcome(s) before it were committed, started and reported; the rest`,
        `of the parcels were not read this run. The next run starts again; this alert is sent once per UTC day.`,
      ].join("\n"),
    });
  }

  // F4-2 §9 / A3: no order-level SELF sweep. A lifecycle SELF return is
  // reminded and alerted by its own run (lib/lifecycle/lanes.ts); a legacy
  // one awaiting tracking at cutover is on the cutover's ops list, with no
  // automatic email.

  // Durable; /api/cron/ops-alerts delivers them.
  const { failed: alertsNotQueued } = await enqueueOpsAlerts(alertsToQueue);

  return NextResponse.json({
    ...(pagingFailed !== null ? { error: "registration paging failed", detail: pagingFailed } : {}),
    refreshed: count("refreshed"),
    changed: changed.length,
    stale: count("stale-observation"),
    membershipChanged: count("membership-changed"),
    numberClaimLost: count("number-claim-lost"),
    contested: count("contested"),
    unreadable: health.missed.length,
    absent: absent.length,
    budgetExhausted: budget.exhausted(),
    evidence: health,
    alertsQueued: alertsToQueue.length - alertsNotQueued,
    alertsNotQueued,
    abandonedSubmissions,
    effectStarts: starts,
  }, { status: pagingFailed !== null ? 500 : 200 });
}

