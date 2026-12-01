// One durable run per submission (F4 plan rev 3 §A, rev 4 R1 + R4, breakdown B1).
//
// The workflow function only orchestrates. Every external effect is a step that
// goes through the effect engine (lib/lifecycle/effects.ts): claimed in
// Postgres before the call, never sent twice. The run reads its plan — which
// effects its shipment has — from Postgres, where intent wrote it.
//
// How a run ends:
//   - completed `{ done }`: every planned effect has an outcome;
//   - completed `{ stopped }`: the lifecycle decided to stop (a refusal, an
//     unknown effect waiting for a human) — an alert is already queued; lifecycle
//     recovery does NOT restart it;
//   - failed: a crash or a FatalError (stale generation, a service not
//     configured) — recovery starts the next generation, which resumes from the
//     effect rows.
import { createHook, sleep } from "workflow";
import {
  SELF_ALERT_AFTER_REMINDER,
  SELF_REMINDER_AFTER,
  type PlannedEffect,
} from "@/lib/lifecycle/lanes";
import type { EffectResult } from "@/lib/lifecycle/effects";
import type { LifecycleInput, LifecyclePlan } from "@/lib/lifecycle/steps";

export type LifecycleOutcome = { done: true } | { stopped: string };

/** The SELF tracking hook's token: one per generation (R4). */
export const selfTrackingToken = (submissionId: string, generation: number) =>
  `self-tracking:${submissionId}:g${generation}`;

export async function returnLifecycle(input: LifecycleInput): Promise<LifecycleOutcome> {
  "use workflow";

  const plan = await loadPlan(input);

  for (const effect of plan.effects) {
    // A CORREOS label email needs the label: Correos may register a parcel and
    // return no PDF. Stop and tell a human rather than email nothing.
    if (effect.kind === "notify" && effect.commandKey === "label" && !(await labelStored(input, plan.shipmentId))) {
      await alertStopped(input, effect, "Correos registered the parcel but returned no label PDF");
      return { stopped: "label-missing" };
    }

    const result = await runPlanned(input, plan.shipmentId, effect);
    if (result.status === "confirmed") continue;

    if (result.status === "unknown") return { stopped: `${effect.kind} unknown` }; // the engine alerted
    // rejected
    if (effect.kind === "shopify_return") {
      await failSubmission(input, result.reason);
      return { stopped: `failed: ${result.reason}` };
    }
    await alertStopped(input, effect, result.reason);
    // A refused email does not undo the parcel: carry on with what is left.
    if (effect.kind === "notify") continue;
    return { stopped: `${effect.kind} rejected` };
  }

  if (plan.method === "SELF") return awaitSelfTracking(input, plan.shipmentId);
  return { done: true };
}

/**
 * R4: wait for a VERIFIED tracking attempt (submitTracking's live check or the
 * ops panel resumes the hook with its id). A rejected attempt does not wake the
 * run — the customer submits again. Reminder after 3 days and an ops alert after
 * 10, unless the customer has already given us a number.
 */
async function awaitSelfTracking(input: LifecycleInput, shipmentId: string): Promise<LifecycleOutcome> {
  using hook = createHook<{ attemptId: string }>({ token: selfTrackingToken(input.submissionId, input.generation) });
  const verified = hook.then((payload) => payload);

  const first = await Promise.race([verified, sleep(SELF_REMINDER_AFTER).then(() => "timeout" as const)]);
  let attempt = first === "timeout" ? null : first;
  if (!attempt) {
    await selfNudge(input, shipmentId, "reminder");
    const second = await Promise.race([verified, sleep(SELF_ALERT_AFTER_REMINDER).then(() => "timeout" as const)]);
    if (second === "timeout") {
      await selfNudge(input, shipmentId, "alert");
      attempt = await verified;
    } else {
      attempt = second;
    }
  }

  const approval = await approveAttempt(input, shipmentId, attempt.attemptId);
  if (approval.status === "confirmed") return { done: true };
  if (approval.status === "rejected") {
    await alertStopped(input, { kind: "amphora_approve", commandKey: attempt.attemptId }, approval.reason);
  }
  return { stopped: `amphora_approve ${approval.status}` };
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
