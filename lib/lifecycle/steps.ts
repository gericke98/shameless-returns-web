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
import { ensureEffect, runEffect, type EffectResult, type EffectSpec, type LifecycleScope } from "./effects";
import type { LaneMethod, PlannedEffect } from "./lanes";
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
  const scope = scopeOf(job, input);
  const provider = providerFor(scope, shipmentId, effect) as Omit<EffectSpec<unknown>, "ref" | "scope">;
  return runEffect({ ...provider, ref: { shipmentId, kind: effect.kind, commandKey: effect.commandKey }, scope });
}

/** Whether Correos gave us this shipment's label PDF. */
export async function labelStored(job: VerifiedOrderId, input: LifecycleInput, shipmentId: string): Promise<boolean> {
  void job;
  const rows = rowsOf(
    await readQuery(sql`
      SELECT 1 FROM return_labels l
        JOIN return_shipments sh ON sh.id = l.shipment_id
       WHERE l.shipment_id = ${shipmentId} AND l.order_id = ${input.orderId}
         AND sh.submission_id = ${input.submissionId}`)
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
 * R4 nudges, decided when they fall due: nothing if the customer already gave
 * a number (it is under review); otherwise the reminder email (its own effect,
 * created now) or, a week later, an ops alert.
 */
export async function selfNudge(
  job: VerifiedOrderId,
  input: LifecycleInput,
  shipmentId: string,
  stage: "reminder" | "alert"
): Promise<void> {
  if (await hasTrackingAttempt(input, shipmentId)) return;
  if (stage === "reminder") {
    const scope = scopeOf(job, input);
    const ref = { shipmentId, kind: "notify" as const, commandKey: "reminder" };
    await ensureEffect(scope, ref);
    await runEffect({ ...(notifyEffect(scope, shipmentId, "reminder") as any), ref, scope });
    return;
  }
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
