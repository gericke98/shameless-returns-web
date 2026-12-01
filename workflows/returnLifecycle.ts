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
//     `stopsLifecycle`: an unknown or refused effect, a provider's refusal) — an
//     alert is already queued; recovery does NOT restart it while the effect
//     rows say it is stopped (the same rule, in SQL);
//   - failed: a crash or a FatalError (stale generation, a service not
//     configured) — recovery starts the next generation, which resumes from the
//     effect rows.
import { createHook, sleep } from "workflow";
import { lifecycleToken, resultStops, type PlannedEffect } from "@/lib/lifecycle/lanes";
import type { EffectResult } from "@/lib/lifecycle/effects";
import type { LifecycleInput, LifecyclePlan, SelfWaitState } from "@/lib/lifecycle/steps";

export type LifecycleOutcome = { done: true } | { stopped: string };

/** What a SELF customer's verified tracking wakes the run with (T7 §4). */
export type TrackingWake = { attemptId: string };

export async function returnLifecycle(input: LifecycleInput): Promise<LifecycleOutcome> {
  "use workflow";

  // The run's start Hook (start({ experimental_hook }), lib/lifecycle/run.ts) IS
  // the SELF tracking hook (T7 §4). Opened here, at the top level, with `const`
  // — never `using` in an inner scope, which would release the token while the
  // run lives. Payloads resumed before this line are kept by the SDK.
  const hook = createHook<TrackingWake>({ token: lifecycleToken(input.submissionId, input.generation) });

  const plan = await loadPlan(input);
  // Every operator confirmation is applied first, by effect identity — never
  // only when the walk below happens to reach that effect (§1c, Codex #2).
  await applyResolutions(input, plan.shipmentId);

  for (const effect of plan.effects) {
    // A CORREOS label email needs the label: Correos may register a parcel and
    // return no PDF. Stop and tell a human rather than email nothing; recovery
    // resumes the lifecycle once a label is on file (T7 §3, B10).
    if (effect.kind === "notify" && effect.commandKey === "label" && !(await labelStored(input, plan.shipmentId))) {
      await alertStopped(input, effect, "Correos registered the parcel but returned no label PDF");
      return { stopped: "label-missing" };
    }

    const result = await runPlanned(input, plan.shipmentId, effect);
    if (result.status === "confirmed") continue;

    // One rule, shared with lifecycle recovery (lanes.ts, T7 §2).
    const stops = resultStops(effect.kind, true, result);
    if (result.status === "rejected" && result.state === "rejected") {
      // The provider said no. Shopify's no fails the submission (B11).
      if (effect.kind === "shopify_return") {
        await failSubmission(input, result.reason);
        return { stopped: `failed: ${result.reason}` };
      }
      await alertStopped(input, effect, result.reason);
    }
    // unknown and refused were alerted by the engine; an operator's rejection was the operator's.
    if (stops) return { stopped: `${effect.kind} ${result.status === "rejected" ? result.state : result.status}` };
    // A refused email does not undo the parcel: carry on with what is left.
  }

  if (plan.method === "SELF") return awaitSelfTracking(input, plan.shipmentId, hook);
  return { done: true };
}

/**
 * R4 + T7 §4: wait for a VERIFIED tracking attempt. The producer commits the
 * attempt and then resumes the start Hook with its id; every wait starts from
 * `selfWaitState` (Postgres), so a verification committed before this run read
 * it is never lost. Deadlines are absolute (processing_at + 3 d / + 10 d) and
 * compared with a clock recorded by a step at each decision; a past deadline
 * never reaches `sleep`. The hook's promise is created once and raced each time.
 */
async function awaitSelfTracking(
  input: LifecycleInput,
  shipmentId: string,
  hook: PromiseLike<TrackingWake>
): Promise<LifecycleOutcome> {
  const verified = Promise.resolve(hook).then((payload) => payload.attemptId);
  const until = async (deadline: number): Promise<string | null> => {
    const r = await Promise.race([verified, sleep(new Date(deadline)).then(() => null)]);
    return r;
  };

  let wait = await selfWaitState(input, shipmentId);
  let attemptId = wait.verifiedAttemptId;
  if (!attemptId && wait.now < wait.reminderAt) attemptId = await until(wait.reminderAt);
  if (!attemptId) {
    await selfNudge(input, shipmentId, "reminder"); // claim-guarded (§1d)
    wait = await selfWaitState(input, shipmentId); // fresh clock, and verified again (C11)
    attemptId = wait.verifiedAttemptId;
  }
  if (!attemptId && wait.now < wait.alertAt) attemptId = await until(wait.alertAt);
  if (!attemptId) {
    await selfNudge(input, shipmentId, "alert");
    wait = await selfWaitState(input, shipmentId);
    attemptId = wait.verifiedAttemptId ?? (await verified);
  }

  const effect: PlannedEffect = { kind: "amphora_approve", commandKey: attemptId };
  const approval = await approveAttempt(input, shipmentId, attemptId);
  if (approval.status === "confirmed") return { done: true };
  if (approval.status === "rejected" && approval.state === "rejected") await alertStopped(input, effect, approval.reason);
  return { stopped: `amphora_approve ${approval.status === "rejected" ? approval.state : approval.status}` };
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

async function failSubmission(input: LifecycleInput, reason: string): Promise<void> {
  "use step";
  const { steps, job } = await lifecycle(input);
  await steps.failSubmission(job, input, reason);
}

async function alertStopped(input: LifecycleInput, effect: PlannedEffect, reason: string): Promise<void> {
  "use step";
  const { steps, job } = await lifecycle(input);
  await steps.alertStopped(job, input, effect, reason);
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

async function approveAttempt(input: LifecycleInput, shipmentId: string, attemptId: string): Promise<EffectResult> {
  "use step";
  const { steps, job } = await lifecycle(input);
  return steps.approveAttempt(job, input, shipmentId, attemptId);
}
