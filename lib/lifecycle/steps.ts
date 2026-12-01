import "server-only";
// What each step of the return lifecycle does (workflows/returnLifecycle.ts is
// only the orchestration). Every function takes the run's write capability —
// minted by the step wrapper — and the run's input; every statement is scoped
// to that submission AND its order.
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { mayBeConfirmed } from "@/lib/submissionStates";
import {
  applyResolution,
  ensureEffect,
  resolutionsToApply,
  runEffect,
  type EffectRef,
  type EffectResult,
  type EffectSpec,
  type LifecycleScope,
} from "./effects";
import { SELF_ALERT_AFTER_DAYS, SELF_REMINDER_AFTER_DAYS, type LaneMethod, type PlannedEffect } from "./lanes";
import { labelOnFile } from "./preconditions";
import { amphoraApproveEffect } from "./providers/amphoraApprove";
import { amphoraCreateEffect } from "./providers/amphoraCreate";
import { correosLabelEffect } from "./providers/correosLabel";
import { notifyEffect, type NotifyTemplate } from "./providers/notify";
import { shopifyReturnEffect } from "./providers/shopifyReturn";

/** What the run is started with. Serializable: Workflow stores it. */
export type LifecycleInput = { submissionId: string; orderId: string; generation: number };
export type LifecyclePlan = { method: LaneMethod; shipmentId: string; effects: PlannedEffect[] };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const scopeOf = (job: VerifiedOrderId, input: LifecycleInput): LifecycleScope => ({ ...input, job });

/** The shipment and its planned effects, in plan order. */
export async function loadPlan(job: VerifiedOrderId, input: LifecycleInput): Promise<LifecyclePlan> {
  void job;
  const rows = rowsOf(
    await readQuery(sql`
      SELECT sh.id AS shipment_id, sh.method, e.kind, e.command_key
        FROM return_shipments sh
        JOIN return_submissions s ON s.id = sh.submission_id AND s.order_id = sh.order_id
        JOIN shipment_effects e ON e.shipment_id = sh.id AND e.seq IS NOT NULL
       WHERE sh.submission_id = ${input.submissionId} AND sh.order_id = ${input.orderId}
       ORDER BY e.seq`)
  );
  if (rows.length === 0) {
    throw new Error(`submission ${input.submissionId} of order ${input.orderId} has no planned shipment`);
  }
  return {
    method: rows[0].method,
    shipmentId: String(rows[0].shipment_id),
    effects: rows.map((r) => ({ kind: r.kind, commandKey: r.command_key })),
  };
}

function providerFor(scope: LifecycleScope, shipmentId: string, effect: PlannedEffect) {
  switch (effect.kind) {
    case "shopify_return":
      return shopifyReturnEffect(scope);
    case "correos_label":
      return correosLabelEffect(scope, shipmentId);
    case "amphora_create":
      return amphoraCreateEffect(scope, shipmentId);
    case "amphora_approve":
      return amphoraApproveEffect(scope, shipmentId, effect.commandKey);
    case "notify":
      return notifyEffect(scope, shipmentId, effect.commandKey as NotifyTemplate);
  }
}

/** Run one effect of the plan through the engine. */
export async function runPlanned(
  job: VerifiedOrderId,
  input: LifecycleInput,
  shipmentId: string,
  effect: PlannedEffect
): Promise<EffectResult> {
  return runEffect(specOf(scopeOf(job, input), { shipmentId, kind: effect.kind, commandKey: effect.commandKey }));
}

/** The engine spec of one effect: its kind's provider, its ref, the run's scope. */
function specOf(scope: LifecycleScope, ref: EffectRef): EffectSpec<unknown> {
  const provider = providerFor(scope, ref.shipmentId, ref) as Omit<EffectSpec<unknown>, "ref" | "scope">;
  return { ...provider, ref, scope };
}

/**
 * §1c + N3, Codex #2: apply EVERY operator confirmation of this shipment that
 * is not applied yet — by effect identity, before the run walks its plan — so
 * none depends on the run reaching that effect (a reminder resolved after a
 * verified tracking number is never reached again). Returns how many.
 */
export async function applyResolutions(job: VerifiedOrderId, input: LifecycleInput, shipmentId: string): Promise<number> {
  const scope = scopeOf(job, input);
  let applied = 0;
  for (const ref of await resolutionsToApply(scope, shipmentId)) {
    if (await applyResolution(specOf(scope, ref))) applied += 1;
  }
  return applied;
}

/** Whether Correos gave us this shipment's label PDF (the same rule recovery reads). */
export async function labelStored(job: VerifiedOrderId, input: LifecycleInput, shipmentId: string): Promise<boolean> {
  void job;
  const rows = rowsOf(
    await readQuery(sql`
      SELECT 1 FROM return_shipments sh
       WHERE sh.id = ${shipmentId} AND sh.order_id = ${input.orderId}
         AND sh.submission_id = ${input.submissionId}
         AND ${labelOnFile(sql`sh`)}`)
  );
  return rows.length > 0;
}

/**
 * Shopify refused the return (plan §A, §G calls 1–2): processing → failed, and
 * ops hears about it. A paid submission's money is decided by a human.
 */
export async function failSubmission(job: VerifiedOrderId, input: LifecycleInput, reason: string): Promise<void> {
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE return_submissions s
         SET state = 'failed', failed_at = now(), failed_reason = ${reason}
       WHERE s.id = ${input.submissionId} AND s.order_id = ${input.orderId}
         AND s.lifecycle_generation = ${input.generation}
         AND ${mayBeConfirmed(sql`s`)}
      RETURNING s.stripe_charge_cents, s.stripe_payment_intent`)
  );
  if (rows.length === 0) return; // no longer this generation's to fail
  const paidCents = Number(rows[0].stripe_charge_cents ?? 0);
  await enqueueOpsAlert({
    dedupeKey: `submission-failed:${input.submissionId}`,
    subject: `RETURN REFUSED — order ${input.orderId}`,
    body: [
      `The customer's return could not be created in Shopify, so nothing was booked.`,
      ``,
      `Order:       ${input.orderId}`,
      `Submission:  ${input.submissionId}`,
      `Reason:      ${reason}`,
      reason === "shopify-request-open"
        ? `             The customer has a return REQUESTED in Shopify that holds these items. Decline or process it there first.`
        : ``,
      ``,
      paidCents > 0
        ? `They PAID ${(paidCents / 100).toFixed(2)} EUR (intent ${rows[0].stripe_payment_intent ?? "?"}). Refund or rebook by hand.`
        : `Nothing was charged.`,
    ]
      .filter((line, i, all) => line !== `` || all[i - 1] !== ``)
      .join("\n"),
  });
}

/** An effect was refused: tell ops which, for whom, and why. */
export async function alertStopped(
  job: VerifiedOrderId,
  input: LifecycleInput,
  effect: PlannedEffect,
  reason: string
): Promise<void> {
  void job;
  await enqueueOpsAlert({
    dedupeKey: `lifecycle-stopped:${input.submissionId}:${effect.kind}:${effect.commandKey}`,
    subject: `RETURN STEP REFUSED — ${effect.kind} for order ${input.orderId}`,
    body: [
      `The return lifecycle could not complete ${effect.kind}${effect.commandKey ? ` (${effect.commandKey})` : ""}.`,
      ``,
      `Order:       ${input.orderId}`,
      `Submission:  ${input.submissionId}`,
      `Reason:      ${reason}`,
      ``,
      `The Shopify return exists. Decide by hand what the customer needs next.`,
    ].join("\n"),
  });
}

/** Whether the customer has given us a tracking number for this shipment. */
async function hasTrackingAttempt(input: LifecycleInput, shipmentId: string): Promise<boolean> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT 1 FROM tracking_attempts t
        JOIN return_shipments sh ON sh.id = t.shipment_id
       WHERE t.shipment_id = ${shipmentId} AND sh.submission_id = ${input.submissionId}
         AND sh.order_id = ${input.orderId} AND t.state IN ('submitted', 'verified')`)
  );
  return rows.length > 0;
}

/**
 * T7 §1d: the reminder may be sent only while the shipment has no tracking
 * attempt under review or accepted — evaluated by the claim itself, after the
 * shipment row is locked. The tracking writer locks the same row before it
 * inserts an attempt (producer contract, lanes.ts), so an attempt committed
 * before the claim always withholds it.
 */
export const reminderClaimGuard = {
  holds: sql`NOT EXISTS (SELECT 1 FROM tracking_attempts t
                          WHERE t.shipment_id = sh.id AND t.state IN ('submitted', 'verified'))`,
  reason: "the customer has already given a tracking number",
};

/**
 * R4 nudges, decided when they fall due. The reminder is its own effect,
 * created now and claim-guarded (§1d): withheld when the customer already gave
 * a number. Never a stop: an unplanned reminder's unknown or refusal is alerted
 * by the engine, a provider's refusal here. The alert, a week later, is skipped
 * if a number is under review.
 */
export async function selfNudge(
  job: VerifiedOrderId,
  input: LifecycleInput,
  shipmentId: string,
  stage: "reminder" | "alert"
): Promise<void> {
  if (stage === "reminder") {
    const scope = scopeOf(job, input);
    const ref = { shipmentId, kind: "notify" as const, commandKey: "reminder" };
    await ensureEffect(scope, ref);
    const result = await runEffect({
      ...(notifyEffect(scope, shipmentId, "reminder") as Omit<EffectSpec<unknown>, "ref" | "scope">),
      claimGuard: reminderClaimGuard,
      ref,
      scope,
    });
    if (result.status === "rejected" && result.state !== "refused") {
      await alertStopped(job, input, { kind: "notify", commandKey: "reminder" }, `${result.reason} (the run keeps waiting)`);
    }
    return;
  }
  if (await hasTrackingAttempt(input, shipmentId)) return;
  await enqueueOpsAlert({
    dedupeKey: `self-no-tracking:${input.submissionId}`,
    subject: `SELF RETURN, NO TRACKING — order ${input.orderId}`,
    body: [
      `A customer chose to ship their own return and never told us how.`,
      ``,
      `Order:       ${input.orderId}`,
      `Submission:  ${input.submissionId}`,
      `Waiting:     10+ days, reminder already sent`,
      ``,
      `The Shopify return is live and the Amphora ticket is still PENDING, so no`,
      `courier was dispatched and nothing was charged. Decide whether to chase`,
      `them, cancel the return, or leave it open — the run keeps waiting.`,
    ].join("\n"),
  });
}

/** What a SELF run waits for, read fresh at every deadline decision (T7 §4). */
export type SelfWaitState = {
  /** A VERIFIED tracking attempt of this shipment, if one exists. */
  verifiedAttemptId: string | null;
  /** processing_at + 3 days, epoch ms. */
  reminderAt: number;
  /** processing_at + 10 days, epoch ms. */
  alertAt: number;
  /** The database's clock now, epoch ms — recorded by the step, so replay-safe. */
  now: number;
};

export async function selfWaitState(job: VerifiedOrderId, input: LifecycleInput, shipmentId: string): Promise<SelfWaitState> {
  void job;
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT (SELECT t.id FROM tracking_attempts t
               WHERE t.shipment_id = sh.id AND t.state = 'verified'
               ORDER BY t.decided_at, t.id LIMIT 1) AS verified_attempt_id,
             s.processing_at + make_interval(days => ${SELF_REMINDER_AFTER_DAYS}) AS reminder_at,
             s.processing_at + make_interval(days => ${SELF_ALERT_AFTER_DAYS}) AS alert_at,
             now() AS now
        FROM return_shipments sh
        JOIN return_submissions s ON s.id = sh.submission_id AND s.order_id = sh.order_id
       WHERE sh.id = ${shipmentId} AND sh.submission_id = ${input.submissionId} AND sh.order_id = ${input.orderId}`)
  );
  if (!row) throw new Error(`shipment ${shipmentId} is not submission ${input.submissionId}'s`);
  if (row.reminder_at === null) throw new Error(`submission ${input.submissionId} has no processing_at`);
  const ms = (v: unknown) => new Date(v as string | Date).getTime();
  return {
    verifiedAttemptId: row.verified_attempt_id ? String(row.verified_attempt_id) : null,
    reminderAt: ms(row.reminder_at),
    alertAt: ms(row.alert_at),
    now: ms(row.now),
  };
}

/** R4: approve the Amphora ticket with a VERIFIED attempt's carrier data. */
export async function approveAttempt(
  job: VerifiedOrderId,
  input: LifecycleInput,
  shipmentId: string,
  attemptId: string
): Promise<EffectResult> {
  const scope = scopeOf(job, input);
  const ref = { shipmentId, kind: "amphora_approve" as const, commandKey: attemptId };
  await ensureEffect(scope, ref);
  return runEffect({ ...(amphoraApproveEffect(scope, shipmentId, attemptId) as any), ref, scope });
}
