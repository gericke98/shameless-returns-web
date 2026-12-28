import "server-only";
// Lifecycle recovery (F4 plan R1, T7 §5; its own cron, app/api/cron/lifecycle-recovery).
//
// A submission's lifecycle is (re)started when, and only when, the DATA says it
// is unfinished and nothing is moving it.
//
// Eligible = the lifecycle may still dispatch for it, it is past a 2-minute
//   grace (the request that accepted it is starting its run), AND EITHER
//   - (unfinished AND NOT stopped AND NOT waiting for a label), where
//     - unfinished: a planned effect is `undispatched|dispatched`, OR a SELF
//       shipment has no confirmed approval;
//     - NOT stopped: no effect matches lanes.ts `stopsLifecycleSql` — the same
//       rule the run uses (§2);
//     - NOT waiting for a label: a CORREOS shipment whose label is confirmed
//       and applied, whose `notify:label` is undispatched, and with no label
//       on file (preconditions.ts `labelOnFile`, the run's own rule, §3). A
//       label stored later makes it eligible again;
//   - OR an operator's confirmation is not applied yet (`resolved/confirmed`,
//     `applied_at IS NULL`, §1c — whatever its plan position, whatever stopped
//     the run, F4-1 T9.3): the run applies it and stops again. Once applied
//     (or refused back to `unknown`) it is no longer a reason.
//
//   - OR (W2) a SELF wake is owed: a verified attempt of its live SELF shipment
//     whose id is not `self_woken_attempt_id` — the wake lib/lifecycle/run.ts
//     `wakeLifecycle` records only once Workflow answered. Explicit progress,
//     never a clock watermark: a wake that failed, or an attempt decided while
//     a scan ran, stays owed until delivered.
//
// Fair rotation (C4): candidates are read oldest-CHECKED first
// (`lifecycle_checked_at NULLS FIRST, id`) and stamped as each is checked, so
// those recovery can only skip (a SELF run waiting for tracking) move to the
// back and never monopolise the scan. `lifecycle_checked_at` is read for this
// rotation ONLY.
//
// Per candidate:
//   - configuration is asked of what the run will do FIRST → skip
//     (waitingForConfig) when it is missing — no generation churn on a preview
//     without Amphora:
//       - an operator's confirmation awaiting application is applied first
//         (workflows/returnLifecycle.ts `applyResolutions`), so the gate is the
//         configuration of THOSE confirmations' own providers, whatever the
//         next effect needs (Codex T9 review #3; gap c);
//       - otherwise, the next undispatched effect's;
//   - its run is `running` → skip; a SELF wake owed (W2) is delivered first:
//     - `running`/`pending`: woken (round-2 C7: a producer that died between
//       commit and resume, or whose resume failed);
//     - ended: `wakeLifecycle` finds no run (HookNotFound, success) and records
//       it; restarted below only if the run still has work;
//     - no run recorded: the start path below (same generation) — it finds a
//       run started but never recorded (HookConflict) and records it, or starts
//       one; the next scan wakes it;
//   - `pending` → start the SAME generation: the SDK re-publishes a pending
//     run's lost first queue message on a duplicate start (C6);
//   - no run recorded → start this generation (idempotent per token);
//   - ended (completed, failed, cancelled) → generation n → n+1 (CAS) and
//     start: the old run, were any step of it still alive, can no longer claim.
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { cancellationNotice, lifecycleMayDispatch } from "@/lib/submissionStates";
import { SEND_FENCE_SECONDS, type EffectKind } from "./effects";
import { approvePrerequisite } from "./providers/amphoraApprove";
import { releasePrerequisite } from "./providers/amphoraReserveRelease";
import { stockHoldRelease } from "@/lib/stockHolds/predicates";
import { changeEffectRunnable } from "@/lib/methodChange/outcomes";
import { askReady, noticeReady } from "@/lib/collection/outcomes";
import { stopsLifecycleSql } from "./lanes";
import { labelOnFile } from "./preconditions";
import { everVerified } from "@/lib/trackingAttemptStates";
import { effectConfigured } from "./providers/config";
import { advanceGeneration, lifecycleRunState, startEffectDispatch, startLifecycle, wakeLifecycle, wakeLifecycleForChange } from "./run";

/** Leave a fresh submission to the request that is starting it. */
const GRACE = "2 minutes";

export type LifecycleRecoveryReport = {
  started: Array<{ submission: string; generation: number }>;
  running: number;
  woken: Array<{ submission: string; attempt: string }>;
  waitingForConfig: Array<{ submission: string; kind: EffectKind; commandKey: string }>;
  /** cm-plan N1: parcels alerted `collection-unconfirmed:<registration id>` this scan. */
  unconfirmedCollections: string[];
  /** Change-method R3-4: method-change wakes delivered (lifecycle_wakes). */
  changeWakes: Array<{ submission: string; change: string }>;
  /** F4-2 R7: unplanned effects whose executor was (re)started. */
  dispatched: Array<{ effect: string; kind: EffectKind; commandKey: string }>;
  failedToStart: Array<{ submission: string; error: string }>;
  /** Exchange reservation plan: what the stock-hold observer did this scan. */
  stockHolds?: import("@/lib/stockHolds/observe").StockHoldReport;
  budgetExhausted: boolean;
};

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

type Candidate = {
  submissionId: string;
  orderId: string;
  method: string;
  /** The effect the run would send next (its first undispatched one), if any. */
  next: { kind: EffectKind; commandKey: string } | null;
  /** The operator confirmations on this shipment not applied yet (§1c, T9.3), in apply order. */
  unapplied: Array<{ kind: EffectKind; commandKey: string }>;
  /**
   * W2: a SELF shipment's verified attempt whose wake is still owed (not
   * `self_woken_attempt_id`): its run, if still waiting, is woken to end.
   */
  verifiedAttempt: string | null;
  /** Unfinished and not stopped, or an operator confirmation to apply: the run has work. */
  needsRun: boolean;
};

/** The eligible submissions, oldest-checked first. */
export async function lifecycleCandidates(limit: number): Promise<Candidate[]> {
  // The run has work: unfinished and not stopped, or an operator's
  // confirmation to apply.
  const needsRun = sql`(
           (
             (
               EXISTS (SELECT 1 FROM shipment_effects e
                        WHERE e.shipment_id = sh.id AND e.seq IS NOT NULL
                          AND e.state IN ('undispatched', 'dispatched'))
               -- F4-2 §1: a SELF run waits for a verified attempt (its deadlines);
               -- the approval is the unplanned executor's, not the run's.
               OR (sh.method = 'SELF' AND NOT EXISTS (
                     SELECT 1 FROM tracking_attempts t
                      WHERE t.shipment_id = sh.id AND ${everVerified(sql`t`)}))
             )
             AND NOT EXISTS (SELECT 1 FROM shipment_effects e WHERE e.shipment_id = sh.id AND ${stopsLifecycleSql(sql`e`)})
             AND NOT (
               sh.method = 'CORREOS'
               AND EXISTS (SELECT 1 FROM shipment_effects e
                            WHERE e.shipment_id = sh.id AND e.kind = 'correos_label' AND e.applied_at IS NOT NULL)
               AND EXISTS (SELECT 1 FROM shipment_effects e
                            WHERE e.shipment_id = sh.id AND e.kind = 'notify' AND e.command_key = 'label'
                              AND e.state = 'undispatched')
               AND NOT ${labelOnFile(sql`sh`)}
             )
           )
           -- T9.3: an operator's confirmation not applied yet is work, whatever
           -- else stopped the run (a stopped run applies resolutions and stops).
           OR EXISTS (SELECT 1 FROM shipment_effects e
                       WHERE e.shipment_id = sh.id AND e.state = 'resolved' AND e.resolution = 'confirmed'
                         AND e.applied_at IS NULL)
  )`;
  // W2: a verified attempt whose wake was not delivered — recorded or not, a
  // run may be waiting for it (an unrecorded one is found by the start path).
  const owedWake = sql`t.shipment_id = sh.id AND t.state = 'verified' AND t.id IS DISTINCT FROM s.self_woken_attempt_id`;
  const selfWake = sql`(sh.method = 'SELF' AND EXISTS (SELECT 1 FROM tracking_attempts t WHERE ${owedWake}))`;
  return rowsOf(
    await readQuery(sql`
      SELECT s.id, s.order_id, sh.method,
             (SELECT t.id FROM tracking_attempts t
               WHERE sh.method = 'SELF' AND ${owedWake}
               ORDER BY t.decided_at, t.id LIMIT 1) AS verified_attempt,
             ${needsRun} AS needs_run,
             next_effect.kind AS next_kind, next_effect.command_key AS next_command_key,
             COALESCE((SELECT json_agg(json_build_object('kind', e.kind, 'commandKey', e.command_key)
                                       ORDER BY e.seq NULLS LAST, e.created_at, e.id)
                         FROM shipment_effects e
                        WHERE e.shipment_id = sh.id AND e.state = 'resolved' AND e.resolution = 'confirmed'
                          AND e.applied_at IS NULL), '[]'::json) AS unapplied
        FROM return_submissions s
        JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
        LEFT JOIN LATERAL (SELECT e.kind, e.command_key FROM shipment_effects e
                            WHERE e.shipment_id = sh.id AND e.state = 'undispatched'
                            ORDER BY e.seq NULLS LAST, e.created_at, e.id LIMIT 1) next_effect ON true
       WHERE ${lifecycleMayDispatch(sql`s`)}
         AND s.processing_at < now() - ${GRACE}::interval
         AND (${needsRun} OR ${selfWake})
       ORDER BY s.lifecycle_checked_at NULLS FIRST, s.id
       LIMIT ${limit}`)
  ).map((r) => ({
    submissionId: String(r.id),
    orderId: String(r.order_id),
    method: String(r.method),
    next: r.next_kind ? { kind: r.next_kind as EffectKind, commandKey: String(r.next_command_key) } : null,
    unapplied: (typeof r.unapplied === "string" ? JSON.parse(r.unapplied) : r.unapplied ?? []).map((u: any) => ({
      kind: u.kind as EffectKind,
      commandKey: String(u.commandKey),
    })),
    verifiedAttempt: r.verified_attempt ? String(r.verified_attempt) : null,
    needsRun: r.needs_run === true || r.needs_run === "t",
  }));
}

/** Stamp the candidate as checked: it moves to the back of the next scan. */
async function stampChecked(job: VerifiedOrderId, submissionId: string) {
  await writeDb(job).execute(sql`
    UPDATE return_submissions SET lifecycle_checked_at = now() WHERE id = ${submissionId} AND order_id = ${job}`);
}

/**
 * `mint` is the caller's (the cron route's) credential for one order: identity
 * is minted only at the allowed entry points (F1 boundary), never in lib/.
 */
export async function recoverLifecycles(
  mint: (orderId: string) => VerifiedOrderId,
  options: { deadline: number; limit?: number }
): Promise<LifecycleRecoveryReport> {
  const report: LifecycleRecoveryReport = {
    started: [],
    running: 0,
    woken: [],
    changeWakes: [],
    unconfirmedCollections: [],
    waitingForConfig: [],
    dispatched: [],
    failedToStart: [],
    budgetExhausted: false,
  };

  for (const candidate of await lifecycleCandidates(options.limit ?? 50)) {
    if (Date.now() >= options.deadline) {
      report.budgetExhausted = true;
      break;
    }
    const { submissionId, orderId } = candidate;
    const job = mint(orderId);
    try {
      await stampChecked(job, submissionId);
      // W2 SELF wake owed: its tracking is verified; a run still waiting is
      // woken to end (the approval is not the run's). wakeLifecycle records
      // the delivery once Workflow answered; if it throws, it stays owed.
      if (candidate.method === "SELF" && candidate.verifiedAttempt) {
        const { state } = await lifecycleRunState(submissionId, orderId);
        if (state !== "none") {
          if ((await wakeLifecycle(job, submissionId, candidate.verifiedAttempt)).woken) {
            report.woken.push({ submission: submissionId, attempt: candidate.verifiedAttempt });
          }
          if (state === "running" || state === "pending") {
            report.running++;
            continue;
          }
          // Ended: no run to wake (recorded); restarted below only if it has work.
          if (!candidate.needsRun) continue;
        }
        // No run recorded: the start path below finds (HookConflict) or starts
        // this generation's run; the next scan wakes it.
      }
      // What the run does first needs its configuration here (see the header).
      const first = candidate.unapplied.length > 0 ? candidate.unapplied : candidate.next ? [candidate.next] : [];
      const unconfigured = first.find((effect) => !effectConfigured(effect));
      if (unconfigured) {
        report.waitingForConfig.push({ submission: submissionId, ...unconfigured });
        continue;
      }
      const { generation, state } = await lifecycleRunState(submissionId, orderId);
      if (state === "running") {
        report.running++;
        continue;
      }
      // none: the start never happened or was never recorded; pending: its
      // first message may be lost — both start THIS generation's token again.
      // A recorded run that ended: the next generation.
      const next = state === "none" || state === "pending" ? generation : await advanceGeneration(job, submissionId, generation);
      if (next === null) continue; // someone else moved it first
      await startLifecycle(job, submissionId, next);
      report.started.push({ submission: submissionId, generation: next });
    } catch (error) {
      report.failedToStart.push({ submission: submissionId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // R3-4: every method-change wake still owed, whatever the submission's
  // stage — delivered_at is set only once Workflow answered.
  for (const wake of await owedChangeWakes(options.limit ?? 50)) {
    if (Date.now() >= options.deadline) {
      report.budgetExhausted = true;
      break;
    }
    try {
      // R1-A9: examined now, whatever the wake answers (the rotation's position).
      await writeDb(mint(wake.orderId)).execute(
        sql`UPDATE lifecycle_wakes SET recovery_examined_at = now() WHERE method_change_id = ${wake.changeId} AND delivered_at IS NULL`
      );
      await wakeLifecycleForChange(mint(wake.orderId), wake.changeId);
      report.changeWakes.push({ submission: wake.submissionId, change: wake.changeId });
    } catch (error) {
      report.failedToStart.push({ submission: wake.submissionId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // R7: the unplanned effects, independent of any booking lifecycle.
  for (const effect of await unplannedEffectsToRecover(options.limit ?? 50)) {
    if (Date.now() >= options.deadline) {
      report.budgetExhausted = true;
      break;
    }
    try {
      // R1-A9: examined now, before anything it does can fail or hang — the
      // durable scan position (drizzle/0036): the next pass begins with what
      // was examined least recently, so an effect that stays eligible never
      // keeps a later one from being examined.
      await writeDb(mint(effect.orderId)).execute(
        sql`UPDATE shipment_effects SET recovery_examined_at = now() WHERE id = ${effect.effectId}`
      );
      if (!effectConfigured(effect)) {
        report.waitingForConfig.push({ submission: effect.submissionId, kind: effect.kind, commandKey: effect.commandKey });
        continue;
      }
      await startEffectDispatch(mint(effect.orderId), effect.effectId);
      report.dispatched.push({ effect: effect.effectId, kind: effect.kind, commandKey: effect.commandKey });
    } catch (error) {
      report.failedToStart.push({ submission: effect.submissionId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // Exchange reservation plan R2-1/R2-3: the Amphora stock holds' one observer.
  if (Date.now() < options.deadline) {
    const [{ observeStockHolds }, { dispatchEffect }] = await Promise.all([import("@/lib/stockHolds/observe"), import("./dispatch")]);
    report.stockHolds = await observeStockHolds(
      { mint, start: startEffectDispatch, reenter: (job, effectId) => dispatchEffect(job, { effectId, orderId: job }) },
      { deadline: options.deadline, limit: options.limit ?? 50 }
    );
  }

  // R2-5 / C7: a sent pickup ticket whose date nobody confirmed in 3 days.
  if (Date.now() < options.deadline) {
    const { alertUnconfirmedCollections } = await import("@/lib/collection/unconfirmed");
    report.unconfirmedCollections = await alertUnconfirmedCollections(options.limit ?? 50);
  }

  if (report.failedToStart.length > 0) {
    await enqueueOpsAlert({
      dedupeKey: `lifecycle-recovery-failed:${new Date().toISOString().slice(0, 13)}`,
      subject: `[returns] RETURN LIFECYCLE COULD NOT BE RESTARTED — ${report.failedToStart.length} submission(s)`,
      body: [
        `Recovery found returns whose lifecycle is unfinished and could not start it.`,
        `It retries every 15 minutes; this alert repeats at most hourly.`,
        ``,
        ...report.failedToStart.map((f) => `  ${f.submission}: ${f.error}`),
      ].join("\n"),
    });
  }
  return report;
}

/**
 * R3-4: every undelivered `lifecycle_wakes` row — no stage, lane or generation
 * filter — least recently examined first (R1-A9, drizzle/0036), then oldest.
 */
export async function owedChangeWakes(limit: number): Promise<Array<{ changeId: string; submissionId: string; orderId: string }>> {
  return rowsOf(
    await readQuery(sql`
      SELECT w.method_change_id, w.submission_id, mc.order_id
        FROM lifecycle_wakes w
        JOIN method_changes mc ON mc.id = w.method_change_id AND mc.submission_id = w.submission_id
       WHERE w.delivered_at IS NULL
       ORDER BY w.recovery_examined_at ASC NULLS FIRST, w.created_at, w.id
       LIMIT ${limit}`)
  ).map((r) => ({ changeId: String(r.method_change_id), submissionId: String(r.submission_id), orderId: String(r.order_id) }));
}

/** `owner`: the submission id, or `parcel:<registration id>` for a parcel's email (R8). */
type UnplannedEffect = { effectId: string; orderId: string; submissionId: string; kind: EffectKind; commandKey: string };

/**
 * F4-2 R7: the unplanned effects (`seq IS NULL`) whose executor must run, with
 * no `processing_at` and no generation requirement — the effect row is the
 * owner:
 *   - `undispatched`, past the 2-minute grace its producer has to start it,
 *     and its owner may still send it: a shipment's submission may still
 *     dispatch and it is not waiting on a prerequisite (Q3: an approval whose
 *     parcel has no confirmed Amphora record is woken by the writer of that
 *     record, not polled); a parcel's email (R8) while the parcel is `live`
 *     and — a collection request's notice — once its request is confirmed
 *     (cm-plan N1 R3-b, the notice's own prerequisite);
 *   - `dispatched` past the send fence: the executor re-enters it — never a
 *     re-send — and records `unknown` with its alert;
 *   - an operator's confirmation not applied yet: the executor applies it.
 * Least recently examined first (R1-A9: `recovery_examined_at`, stamped by
 * recovery when it examines one; drizzle/0036), then oldest: every eligible
 * effect is examined eventually, whether or not those before it resolve.
 * `submissionId` reports the owner: the submission, or
 * `parcel:<registration id>`.
 */
export async function unplannedEffectsToRecover(limit: number): Promise<UnplannedEffect[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT e.id, COALESCE(sh.order_id, e.order_id) AS order_id,
             COALESCE(sh.submission_id::text, 'parcel:' || e.registration_id::text) AS owner, e.kind, e.command_key
        FROM shipment_effects e
        LEFT JOIN return_shipments sh ON sh.id = e.shipment_id
        LEFT JOIN return_submissions s ON s.id = sh.submission_id AND s.order_id = sh.order_id
        LEFT JOIN parcel_registrations r ON r.id = e.registration_id AND r.order_id = e.order_id
       WHERE e.seq IS NULL
         AND (s.id IS NOT NULL OR r.id IS NOT NULL)
         AND (
           (e.state = 'undispatched' AND e.created_at < now() - ${GRACE}::interval
             AND (CASE WHEN e.registration_id IS NOT NULL THEN r.state = 'live'
                            AND (e.kind <> 'amphora_pickup' OR ${askReady(sql`e`)})
                            AND (e.kind <> 'notify' OR ${noticeReady(sql`e`)})
                       ELSE (${lifecycleMayDispatch(sql`s`)} OR ${cancellationNotice(sql`e`, sql`s`)} OR ${stockHoldRelease(sql`e`)})
                            AND (e.kind <> 'amphora_approve' OR ${approvePrerequisite(sql`sh`)})
                            AND (e.kind <> 'amphora_reserve_release' OR ${releasePrerequisite(sql`e`)})
                            AND ${changeEffectRunnable(sql`e`)} END))
           OR (e.state = 'dispatched' AND e.dispatched_at < now() - make_interval(secs => ${SEND_FENCE_SECONDS}))
           OR (e.state = 'resolved' AND e.resolution = 'confirmed' AND e.applied_at IS NULL)
         )
       ORDER BY e.recovery_examined_at ASC NULLS FIRST, e.created_at, e.id
       LIMIT ${limit}`)
  ).map((r) => ({
    effectId: String(r.id),
    orderId: String(r.order_id),
    submissionId: String(r.owner),
    kind: r.kind as EffectKind,
    commandKey: String(r.command_key),
  }));
}
