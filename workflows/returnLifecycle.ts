// One durable run per submission (F4 plan rev 3 §A, rev 4 R1 + R4, breakdown B1).
//
// The workflow function only orchestrates. Every external effect is a step that
// goes through the effect engine (lib/lifecycle/effects.ts): claimed in
// Postgres before the call, never sent twice. The run reads its plan — which
// effects its shipment has — from Postgres, where intent wrote it.
//
// How a run ends:
//   - completed `{ done }`: every planned effect has an outcome;
//   - completed `{ stopped }`: the lifecycle decided to stop (lanes.ts
//     `stopsLifecycle`: an unknown or refused effect, a provider's refusal) — the
//     engine queued its alert with the state change (T9.4); recovery does NOT restart it while the effect
//     rows say it is stopped (the same rule, in SQL);
//   - failed: a crash or a FatalError (stale generation, a service not
//     configured) — recovery starts the next generation, which resumes from the
//     effect rows.
import { createHook, sleep } from "workflow";
import { lifecycleToken, resultStops, type PlannedEffect } from "@/lib/lifecycle/lanes";
import type { EffectResult } from "@/lib/lifecycle/effects";
import type { LifecycleInput, LifecyclePlan, SelfWaitState } from "@/lib/lifecycle/steps";

export type LifecycleOutcome = { done: true } | { stopped: string };

/**
 * What wakes a waiting SELF run (T7 §4; change-method R3-4): a verified
 * tracking attempt, or a committed change of the return's method. A wake is
 * only a signal — the run reads what is true from Postgres after every one.
 * (`attemptId` stays on the tracking wake: a run started before the union
 * reads only it.)
 */
export type LifecycleWake = { kind: "tracking"; attemptId: string } | { kind: "method-change"; id: string };

export async function returnLifecycle(input: LifecycleInput): Promise<LifecycleOutcome> {
  "use workflow";

  // The run's start Hook (start({ experimental_hook }), lib/lifecycle/run.ts) IS
  // the SELF tracking hook (T7 §4). Opened here, at the top level, with `const`
  // — never `using` in an inner scope, which would release the token while the
  // run lives. Payloads resumed before this line are kept by the SDK.
  const hook = createHook<LifecycleWake>({ token: lifecycleToken(input.submissionId, input.generation) });

  const plan = await loadPlan(input);
  // Every operator confirmation is applied first, by effect identity — never
  // only when the walk below happens to reach that effect (§1c, Codex #2).
  await applyResolutions(input, plan.shipmentId);

  for (const effect of plan.effects) {
    // A CORREOS label email needs the label: Correos may register a parcel and
    // return no PDF. Stop and tell a human rather than email nothing; recovery
    // resumes the lifecycle once a label is on file (T7 §3, B10).
    // (The label-missing alert was queued with the label's confirmation:
    // correosLabel onConfirmed, T9.4.)
    if (effect.kind === "notify" && effect.commandKey === "label" && !(await labelStored(input, plan.shipmentId))) {
      return { stopped: "label-missing" };
    }

    const result = await runPlanned(input, plan.shipmentId, effect);
    if (result.status === "confirmed") continue;

    // The body only decides to stop: every definitive outcome, its
    // consequence (a refused Shopify return fails the submission) and its
    // alert were written by the engine in one statement (T9.4).
    if (effect.kind === "shopify_return" && result.status === "rejected") return { stopped: `failed: ${result.reason}` };
    // One rule, shared with lifecycle recovery (lanes.ts, T7 §2).
    if (resultStops(effect.kind, true, result)) {
      return { stopped: `${effect.kind} ${result.status === "rejected" ? result.state : result.status}` };
    }
    // A refused email does not undo the parcel: carry on with what is left.
  }

  if (plan.method === "SELF") return awaitSelfTracking(input, plan.shipmentId, hook);
  return { done: true };
}

/**
 * R4 + T7 §4, F4-2 §1, change-method R3-4: wait while the return is still
 * self-shipped and has no VERIFIED tracking attempt, sending the day-3
 * reminder and the day-10 ops alert. The wait ends when `selfWaitState`
 * (Postgres) says a verified attempt exists OR the lane is no longer SELF (a
 * committed method change). The run does NOT approve: the writer of the
 * verified attempt (or the change's commit) created its effects and the
 * unplanned-effect executor dispatches them (workflows/effectDispatch.ts).
 * Producers commit and then resume the start Hook; every decision re-reads
 * Postgres, so a fact committed before this run read it is never lost.
 * Deadlines are absolute (processing_at + 3 d / + 10 d) and compared with a
 * clock recorded by a step at each decision; a past deadline never reaches
 * `sleep`. Each event is awaited by ONE promise, raced until it resolves, and
 * only then is the next one created (hooks.mdx: one awaiter at a time).
 */
async function awaitSelfTracking(
  input: LifecycleInput,
  shipmentId: string,
  hook: PromiseLike<LifecycleWake>
): Promise<LifecycleOutcome> {
  let event = Promise.resolve(hook).then((payload) => payload);
  /** Until the deadline (null: none) or the next wake. True when a wake came: that event is consumed. */
  const woke = async (deadline: number | null): Promise<boolean> => {
    const r = deadline === null ? await event : await Promise.race([event, sleep(new Date(deadline)).then(() => null)]);
    if (r === null) return false;
    event = Promise.resolve(hook).then((payload) => payload);
    return true;
  };

  // Postgres is read at the start, after every wake and after every nudge
  // (fresh clock, verified, lane — C11); a deadline that elapsed goes
  // straight to its nudge, which is claim-guarded.
  let wait = await selfWaitState(input, shipmentId);
  let reminded = false;
  let alerted = false;
  for (;;) {
    if (!wait.selfLane || wait.verifiedAttemptId) return { done: true };
    if (!reminded && wait.now < wait.reminderAt && (await woke(wait.reminderAt))) {
      wait = await selfWaitState(input, shipmentId);
      continue;
    }
    if (!reminded) {
      await selfNudge(input, shipmentId, "reminder"); // claim-guarded (§1d), SELF only
      reminded = true;
      wait = await selfWaitState(input, shipmentId);
      continue;
    }
    if (!alerted && wait.now < wait.alertAt && (await woke(wait.alertAt))) {
      wait = await selfWaitState(input, shipmentId);
      continue;
    }
    if (!alerted) {
      await selfNudge(input, shipmentId, "alert"); // SELF only
      alerted = true;
      wait = await selfWaitState(input, shipmentId);
      continue;
    }
    await woke(null);
    wait = await selfWaitState(input, shipmentId);
  }
}

// ── steps ────────────────────────────────────────────────────────────────
// Each is a thin "use step" wrapper: it mints the run's write capability (a
// step is invoked only by Workflow's own queue — the credential, F1 rule 4) and
// calls the logic in lib/lifecycle/steps.ts, unit-tested without the runtime.
// Imports are inside the steps so the workflow body's sandbox never loads them.

async function lifecycle(input: LifecycleInput) {
  const [steps, { systemTarget }] = await Promise.all([
    import("@/lib/lifecycle/steps"),
    import("@/lib/server/identity"),
  ]);
  return { steps, job: systemTarget(input.orderId, "return-lifecycle") };
}

async function loadPlan(input: LifecycleInput): Promise<LifecyclePlan> {
  "use step";
  const { steps, job } = await lifecycle(input);
  return steps.loadPlan(job, input);
}

async function applyResolutions(input: LifecycleInput, shipmentId: string): Promise<number> {
  "use step";
  const { steps, job } = await lifecycle(input);
  return steps.applyResolutions(job, input, shipmentId);
}

async function runPlanned(input: LifecycleInput, shipmentId: string, effect: PlannedEffect): Promise<EffectResult> {
  "use step";
  const { steps, job } = await lifecycle(input);
  return steps.runPlanned(job, input, shipmentId, effect);
}

async function labelStored(input: LifecycleInput, shipmentId: string): Promise<boolean> {
  "use step";
  const { steps, job } = await lifecycle(input);
  return steps.labelStored(job, input, shipmentId);
}

async function selfWaitState(input: LifecycleInput, shipmentId: string): Promise<SelfWaitState> {
  "use step";
  const { steps, job } = await lifecycle(input);
  return steps.selfWaitState(job, input, shipmentId);
}

async function selfNudge(input: LifecycleInput, shipmentId: string, stage: "reminder" | "alert"): Promise<void> {
  "use step";
  const { steps, job } = await lifecycle(input);
  await steps.selfNudge(job, input, shipmentId, stage);
}
