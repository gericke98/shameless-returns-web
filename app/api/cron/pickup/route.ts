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
//
// Time (plan 2026-12-23-f4-pickup-integration.md §5.2): ONE budget for the
// whole run (lib/routeBudgets.ts "cron/pickup"; the literal below must equal
// it — Next reads it from the AST), created on the handler's first line;
// every external call takes its timeout from it or from a share of it.
//
// Amphora (§5.1): both reads go through the one paged reader. Only a complete
// discovery writes orders and their creation time (the cursor); the reread
// only updates the mutable facts of orders it asked about. Each read's
// evidence is reported by its typed status (lib/evidenceHealth.ts).
import { NextResponse } from "next/server";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";
import { madridDate } from "@/lib/returnWindow";
import { readAmphoraOrders } from "@/lib/server/amphoraOrdersListing";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { describeError } from "@/lib/describeError";
import { healthAlert, madridDay, orderListingHealth } from "@/lib/evidenceHealth";
import { routeBudget, shareOf } from "@/lib/routeBudgets";
import {
  discoveryCursor,
  ensureRun,
  openAgedReviews,
  readDigest,
  readSendDigest,
  readPolicy,
  recordDiscovered,
  refreshOrders,
  runCoverage,
  settleAbandonedDispatches,
  liveOrderIds,
} from "@/lib/server/pickupStore";
import { dispatchDue, proposeDue } from "@/lib/server/pickupNotices";
import { sendDigestKey } from "@/lib/pickup/selections";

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
  const budget = routeBudget("cron/pickup");
  if (!verifyCronRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const cap = systemTarget("pickup");
  const now = new Date();
  const today = madridDate(now);
  const hour = madridHour(now);
  const report: Record<string, unknown> = { today, hour };

  const policy = await readPolicy();
  if (!policy) return NextResponse.json({ ...report, skipped: "no pickup_policy row: not live" });

  // Each step is independent: one that throws is reported and alerted, and the
  // rest (the coverage check above all) still run (Codex code review M10).
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      // A step with nothing to report still says it ran (JSON drops undefined).
      report[name] = (await fn()) ?? "done";
    } catch (error) {
      report[name] = `failed: ${describeError(error)}`;
      await enqueueOpsAlert({
        dedupeKey: `pickup-step-failed:${name}:${today}`,
        subject: `Pickup notices: step ${name} failed`,
        body: `The pickup cron's ${name} step failed on ${today}: ${describeError(error)}`,
      }).catch(() => undefined);
    }
  };

  // The work budget ran out inside a step: durable, once per step and Madrid date.
  const budgetAlert = (name: string, detail: string) =>
    enqueueOpsAlert({
      dedupeKey: `pickup-budget-exhausted:${name}:${today}`,
      subject: `Pickup notices: the ${name} step ran out of time`,
      body: `The pickup cron's ${name} step stopped on its time budget on ${today}: ${detail} Nothing was superseded or sent twice; the next run continues.`,
    });

  // 1. Discovery: new orders since the cursor, then every unshipped or open
  //    order again by id (shipped since, new link or number, cancelled).
  //    An incomplete read writes nothing and is alerted durably by its typed
  //    status; ids a complete reread did not return are a separate report.
  await step("discovered", async () => {
    const at = await discoveryCursor(policy.openFrom);
    const since = await readAmphoraOrders(
      { kind: "since", at },
      { caller: "pickup-discovery", budget: shareOf(budget, "cron/pickup", "discovery") }
    );
    if (since.ok) await recordDiscovered(cap, since.orders, policy.openFrom);
    const health = orderListingHealth("amphora-orders-discovery", null, since);
    // The run's Madrid business date, like every other marker of this cron.
    const alert = healthAlert("pickup", health, madridDay(today));
    if (alert) await enqueueOpsAlert(alert);
    return { ...health, recorded: since.ok ? since.orders.length : 0 };
  });
  await step("reread", async () => {
    const live = await liveOrderIds();
    if (live.length === 0) return orderListingHealth("amphora-orders-reread", live, null);
    const reread = await readAmphoraOrders(
      { kind: "ids", ids: live },
      { caller: "pickup-reread", budget: shareOf(budget, "cron/pickup", "reread") }
    );
    if (reread.ok) await refreshOrders(cap, reread.orders, policy.openFrom);
    const health = orderListingHealth("amphora-orders-reread", live, reread);
    const alert = healthAlert("pickup", health, madridDay(today));
    if (alert) await enqueueOpsAlert(alert);
    if (health.absent.length) {
      await enqueueOpsAlert({
        dedupeKey: `pickup-reread-missing:${today}`,
        subject: "Pickup notices: Amphora did not return some orders",
        body: `Asked Amphora for ${live.length} orders by id; a complete answer did not include these, so they were not updated:\n${health.absent.join("\n")}`,
      });
    }
    return { ...health, refreshed: reread.ok ? reread.orders.length : 0 };
  });

  // 2. Today's run.
  if (hour >= 7) await step("run", () => ensureRun(cap, today));

  // 3. Proposals: only for parcels read in today's run; approved under the
  //    standing approval in force, otherwise waiting for an approval by id.
  //    At most the proposals share of the budget; what it did not reach is
  //    proposed on a later run.
  await step("proposals", async () => {
    const r = await proposeDue(cap, today, shareOf(budget, "cron/pickup", "proposals"));
    if (r.exhausted) await budgetAlert("proposals", `${r.unattempted.length} candidate(s) not reached: ${r.unattempted.join(", ")}`);
    return r;
  });

  // 4. Dispatch of approved versions, with what remains of the work budget.
  if (process.env.PICKUP_EMAILS_ENABLED === "true" && hour >= 9 && hour <= 20) {
    await step("dispatch", async () => {
      const r = await dispatchDue(cap, today, intEnv("PICKUP_MAX_EMAILS_PER_RUN", 20), budget);
      if (r.stopped === "budget-exhausted") {
        await budgetAlert("dispatch", `${r.leftClaimed} claim(s) left undispatched (recovered when their lease expires); ${r.sent} sent before.`);
      }
      return r;
    });
  }

  // 5. Housekeeping.
  await step("abandoned", () => settleAbandonedDispatches(cap));
  await step("aged", () => openAgedReviews(cap));

  // 6. Coverage and the digest. The outbox's dedupe key is the only "sent once"
  //    marker: an alert is never marked before it is queued.
  if (hour >= 11) {
    const cov = await runCoverage(today);
    const complete = cov !== null && cov.startedAt !== null && cov.pending === 0;
    report.coverage = cov;
    if (!cov) {
      await enqueueOpsAlert({
        dedupeKey: `pickup-coverage:${today}`,
        subject: `Pickup reader: no run for ${today}`,
        body: "The cron did not create today's run. Check the pickup cron's logs.",
      });
    } else if (!complete || cov.failed > 0) {
      await enqueueOpsAlert({
        dedupeKey: `pickup-coverage:${cov.runId}`,
        subject: `Pickup reader: ${cov.startedAt ? "incomplete" : "did not run"} on ${today}`,
        body: cov.startedAt
          ? `The Mac reader read ${cov.observed} of ${cov.total} assigned GLS parcels; ${cov.failed} failed, ${cov.pending} not read. Those customers get no pickup email until a later run reads them.`
          : `The Mac reader has not started today's run (${cov.total} GLS parcels assigned). Is the Mac on and awake? It catches up when it wakes.`,
      });
    }
    if (complete) {
      const d = await readDigest(today, cov!.runId);
      const lines = [
        `Run ${today}: ${cov!.observed}/${cov!.total} GLS parcels read, ${cov!.failed} failed.`,
        "",
        `Emails to send today (proposed or approved; what went out is in the evening digest): ${d.proposed.length}`,
        ...d.proposed.map((p) => `  ${p.order_name} ${p.purpose} [${p.state}] id ${p.id} — ${p.shop}, until ${p.deadline}`),
        `Read failures: ${d.failedItems.length}`,
        ...d.failedItems.map((f) => `  ${f.order_name}: ${f.detail}`),
        `GLS incidences (read, not interpreted): ${d.incidences.length}`,
        ...d.incidences.map((i) => `  ${i.order_name} ${i.carrier_url}`),
        `Open reviews: ${d.openReviews.length}`,
        ...d.openReviews.map((r) => `  [${r.reason}] ${r.order_name} ${r.carrier ?? ""} ${r.carrier_url ?? ""} (review ${r.id})`),
        `Open parcels no machine reads (DHL, UPS, CTT, others): ${d.manualCarriers.length}`,
        ...d.manualCarriers.map((m) => `  ${m.carrier ?? "?"} ${m.order_name} shipped ${m.shipped} ${m.carrier_url ?? "(no link)"}`),
      ];
      await enqueueOpsAlert({ dedupeKey: `pickup:${cov!.runId}`, subject: `Pickup points — ${today}`, body: lines.join("\n") });
    }
  }

  // 7. The evening send digest, after the dispatch window (09:00–20:59) has
  //    closed: what the attempt ledger says went out today, whatever the
  //    reader's coverage was. One per Madrid date.
  if (hour >= 21) {
    await step("send-digest", async () => {
      const d = await readSendDigest(today);
      const outcome = (a: any) =>
        a.outcome === "accepted" ? `sent, Postmark ${a.message_id}` : a.outcome ? `${a.outcome}${a.error ? `: ${a.error}` : ""}` : "no outcome yet (becomes uncertain, goes to review)";
      const lines = [
        `Pickup emails dispatched on ${today}: ${d.dispatched.length}`,
        ...d.dispatched.map((a) => `  ${a.order_name} ${a.purpose} (${a.locale}) — ${a.shop}, until ${a.deadline}: ${outcome(a)}`),
        `Due by today and not sent: ${d.notSent.length}`,
        ...d.notSent.map((p) => `  ${p.order_name} ${p.purpose} [${p.state}] id ${p.id}, until ${p.deadline}`),
      ];
      await enqueueOpsAlert({ dedupeKey: sendDigestKey(today), subject: `Pickup emails — ${today}`, body: lines.join("\n") });
      return { dispatched: d.dispatched.length, notSent: d.notSent.length };
    });
  }

  return NextResponse.json(report);
}
