import { NextResponse } from "next/server";
import { Budget } from "@/lib/budget";
import { refreshRegistrations, registrationsToRefresh, type RefreshOutcome } from "@/lib/parcels/refresh";
import { sweepSelfReturns } from "@/lib/server/selfReturnSweep";
import { alertOps } from "@/lib/server/opsAlert";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";
import { settleStaleProposals } from "@/lib/server/checkoutSettlement";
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
 */
export const maxDuration = 60;

/** The share of this run that settling stale proposals may take (Stripe reads); the rest is Amphora's. */
const STALE_PROPOSAL_BUDGET_MS = 15_000;
/** The refresh's budget: what is left of maxDuration after the proposals, with room to report. */
const REFRESH_BUDGET_MS = 35_000;
const PAGE = 50;
// Always hit Amphora; a cached response would defeat the point.
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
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
      deadline: Date.now() + STALE_PROPOSAL_BUDGET_MS,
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

  const budget = Budget.of(REFRESH_BUDGET_MS);
  const seen = new Set<string>();
  const outcomes: RefreshOutcome[] = [];
  try {
    while (!budget.exhausted()) {
      const page = (await registrationsToRefresh(seen.size + PAGE)).filter((id) => !seen.has(id)).slice(0, PAGE);
      if (page.length === 0) break;
      for (const id of page) seen.add(id);
      outcomes.push(...(await refreshRegistrations(job, page, budget)));
    }
  } catch (error) {
    console.error("[amphora-sync] could not list registrations:", describeError(error));
    return NextResponse.json({ error: "registrations unreadable" }, { status: 500 });
  }

  // After every commit: the parcel emails the refreshes recorded go to the
  // executor (a failed start is recovery's).
  await startParcelEffects(
    (orderId) => systemTarget(orderId, "amphora-sync"),
    outcomes.flatMap((o) => (o.kind === "refreshed" ? [o] : []))
  );

  const count = (kind: RefreshOutcome["kind"]) => outcomes.filter((o) => o.kind === kind).length;
  const unreadable = outcomes.filter((o): o is Extract<RefreshOutcome, { kind: "unreadable" }> => o.kind === "unreadable");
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

  // Every read failing is not a bad row, it is a broken sync (2026-09-03:
  // ~15 h of silence). Partial failures stay quiet; the next run reads again.
  if (unreadable.length > 0 && unreadable.length === outcomes.length) {
    await alertOps(
      `[returns] AMPHORA SYNC FAILING — ${unreadable.length}/${outcomes.length} parcels unreadable`,
      [
        `Every parcel this run tried to refresh could not be read, so the sync did nothing.`,
        ``,
        `First error: ${unreadable[0].error}`,
      ].join("\n")
    );
  }

  let selfReturns = { reminded: 0, alerted: 0 };
  try {
    selfReturns = await sweepSelfReturns(job);
  } catch (error: any) {
    // The Amphora poll above already did its work; a sweep failure must not
    // discard those results.
    const detail = describeError(error);
    console.error("[amphora-sync] self-return sweep failed:", detail);
    // A healthy poll with a broken sweep is invisible to the total-failure
    // alert above, and on 2026-09-03 the sweep failed on every run for ~15
    // hours behind nothing but this console.error. Self-booked customers are
    // the ones who go quiet here: the sweep is what reminds them to post their
    // parcel and what flags the ones who never did.
    await alertOps(
      `[returns] SELF-RETURN SWEEP FAILED — no reminders sent this run`,
      [
        `The Amphora poll finished, but the self-return sweep threw:`,
        ``,
        `${detail}`,
        ``,
        `No self-booked customer was reminded and no stalled return was flagged`,
        `on this run. It runs every 15 minutes, so it is still failing now.`,
      ].join("\n")
    );
  }

  // Durable; /api/cron/ops-alerts delivers them.
  const { failed: alertsNotQueued } = await enqueueOpsAlerts(alertsToQueue);

  return NextResponse.json({
    refreshed: count("refreshed"),
    changed: changed.length,
    stale: count("stale-observation"),
    membershipChanged: count("membership-changed"),
    numberClaimLost: count("number-claim-lost"),
    unreadable: unreadable.length,
    absent: absent.length,
    budgetExhausted: budget.exhausted(),
    selfReturns,
    alertsQueued: alertsToQueue.length - alertsNotQueued,
    alertsNotQueued,
    abandonedSubmissions,
  });
}

