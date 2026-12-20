// Pickup-point notices, the server's side (plan docs/superpowers/plans/
// 2026-12-20-pickup-point-mac-reader.md). Every 15 minutes; each step decides
// by the Madrid clock, so the schedule's UTC cadence and daylight saving do
// not matter:
//   1. discovery: Amphora orders since the stored cursor, and every order seen
//      unshipped re-read by id (an old order shipped today is still found);
//   2. from 07:00 Madrid, today's run and its assigned items (the Mac reads
//      them from 09:00, or when it wakes);
//   3. proposals from the parcels the Mac has observed;
//   4. from 09:00 to 20:59 Madrid, the fenced dispatch of approved emails,
//      only when PICKUP_EMAILS_ENABLED is exactly "true" (a kill switch; the
//      authorization is the persisted approval or policy);
//   5. housekeeping: abandoned dispatches → uncertain, parcels open > 30 days;
//   6. from 11:00 Madrid, coverage computed from the items: a missing or
//      partial run alerts ops once; then the day's digest, once.
// Nothing runs until an operator has set the policy row (go-live boundary).
import { NextResponse } from "next/server";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";
import { madridDate } from "@/lib/returnWindow";
import { readAmphoraOrders } from "@/lib/server/amphoraOrdersListing";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { describeError } from "@/lib/describeError";
import {
  discoveryCursor,
  ensureRun,
  markCoverageAlerted,
  openAgedReviews,
  readDigest,
  readPolicy,
  recordDiscovered,
  runCoverage,
  settleAbandonedDispatches,
  unshippedOrderIds,
} from "@/lib/server/pickupStore";
import { dispatchDue, proposeDue } from "@/lib/server/pickupNotices";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

const madridHour = (now: Date) =>
  Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", hour: "2-digit", hour12: false }).format(now));

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export async function GET(req: Request) {
  if (!verifyCronRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const cap = systemTarget("pickup");
  const now = new Date();
  const today = madridDate(now);
  const hour = madridHour(now);
  const report: Record<string, unknown> = { today, hour };

  const policy = await readPolicy();
  if (!policy) return NextResponse.json({ ...report, skipped: "no pickup_policy row: not live" });

  // 1. Discovery.
  const deadline = Date.now() + 60_000;
  const since = await readAmphoraOrders({ kind: "since", at: await discoveryCursor(policy.openFrom) }, deadline);
  if (!since.ok) {
    await enqueueOpsAlert({
      dedupeKey: `pickup-discovery-unreadable:${today}`,
      subject: "Pickup notices: Amphora orders listing unreadable",
      body: `Discovery could not read Amphora /orders: ${since.detail}. No order was skipped: the cursor did not move.`,
    });
  } else {
    await recordDiscovered(cap, since.orders, policy.openFrom);
    report.discovered = since.orders.length;
  }
  const waiting = await unshippedOrderIds();
  if (waiting.length) {
    const reread = await readAmphoraOrders({ kind: "ids", ids: waiting }, Date.now() + 40_000);
    if (reread.ok) await recordDiscovered(cap, reread.orders, policy.openFrom);
    report.reread = reread.ok ? reread.orders.length : reread.detail;
  }

  // 2. Today's run.
  if (hour >= 7) await ensureRun(cap, today);

  // 3. Proposals.
  report.proposals = await proposeDue(cap, today, policy);

  // 4. Dispatch.
  if (process.env.PICKUP_EMAILS_ENABLED === "true" && hour >= 9 && hour <= 20) {
    try {
      report.dispatch = await dispatchDue(cap, today, intEnv("PICKUP_MAX_EMAILS_PER_RUN", 20));
    } catch (error) {
      report.dispatch = `refused: ${describeError(error)}`;
    }
  }

  // 5. Housekeeping.
  report.abandoned = await settleAbandonedDispatches(cap);
  await openAgedReviews(cap);

  // 6. Coverage and the digest.
  if (hour >= 11) {
    const cov = await runCoverage(today);
    const complete = cov !== null && cov.startedAt !== null && cov.pending === 0;
    report.coverage = cov;
    if (cov && !cov.alertedAt && (!complete || cov.failed > 0) && (await markCoverageAlerted(cap, cov.runId))) {
      await enqueueOpsAlert({
        dedupeKey: `pickup-coverage:${today}`,
        subject: `Pickup reader: ${cov.startedAt ? "incomplete" : "did not run"} on ${today}`,
        body: cov.startedAt
          ? `The Mac reader read ${cov.observed} of ${cov.total} assigned GLS parcels; ${cov.failed} failed, ${cov.pending} not read. Those customers get no pickup email until a later run reads them.`
          : `The Mac reader has not started today's run (${cov.total} GLS parcels assigned). Is the Mac on and awake? It catches up when it wakes.`,
      });
    }
    if (!cov) {
      await enqueueOpsAlert({
        dedupeKey: `pickup-coverage:${today}`,
        subject: `Pickup reader: no run for ${today}`,
        body: "The cron did not create today's run. Check the pickup cron's logs.",
      });
    }
    if (complete) {
      const d = await readDigest(today, cov!.runId);
      const lines = [
        `Run ${today}: ${cov!.observed}/${cov!.total} GLS parcels read, ${cov!.failed} failed.`,
        "",
        `Emails sent today: ${d.sentToday.length}`,
        ...d.sentToday.map((p) => `  ${p.order_name} ${p.purpose} — ${p.shop}, until ${p.deadline}`),
        `Waiting for approval or sending: ${d.proposed.length}`,
        ...d.proposed.map((p) => `  ${p.order_name} ${p.purpose} [${p.state}] id ${p.id} — ${p.shop}, until ${p.deadline}`),
        `Refused or uncertain: ${d.uncertainOrRefused.length}`,
        ...d.uncertainOrRefused.map((p) => `  ${p.order_name} ${p.purpose} [${p.state}]`),
        `Read failures: ${d.failedItems.length}`,
        ...d.failedItems.map((f) => `  ${f.order_name}: ${f.detail}`),
        `Open reviews: ${d.openReviews.length}`,
        ...d.openReviews.map((r) => `  [${r.reason}] ${r.order_name} ${r.carrier ?? ""} ${r.carrier_url ?? ""} (review ${r.id})`),
      ];
      await enqueueOpsAlert({ dedupeKey: `pickup-digest:${today}`, subject: `Pickup points — ${today}`, body: lines.join("\n") });
    }
  }

  return NextResponse.json(report);
}
