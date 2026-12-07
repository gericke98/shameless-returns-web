import "server-only";
// What each step of the return lifecycle does (workflows/returnLifecycle.ts is
// only the orchestration). Every function takes the run's write capability —
// minted by the step wrapper — and the run's input; every statement is scoped
// to that submission AND its order.
import { SELF_LANE_REASON, selfLaneHolds } from "@/lib/lifecycle/selfNotices";
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import {
  applyResolution,
  ensureEffect,
  isRegistrationRef,
  type EffectScope,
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
import { amphoraPickupEffect } from "./providers/amphoraPickup";
import { amphoraReserveEffect } from "./providers/amphoraReserve";
import { amphoraReserveReleaseEffect } from "./providers/amphoraReserveRelease";
import { correosLabelEffect } from "./providers/correosLabel";
import { notifyEffect, type NotifyTemplate } from "./providers/notify";
import { parcelNotifyEffect } from "./providers/parcelNotify";
import { shopifyReturnEffect } from "./providers/shopifyReturn";
import { wakeCollectionAsks, wakeStockHolds, wakeWaitingApprovals } from "./dispatch";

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
      return shopifyReturnEffect(scope, shipmentId);
    case "correos_label":
      return correosLabelEffect(scope, shipmentId);
    case "amphora_create":
      return amphoraCreateEffect(scope, shipmentId);
    case "amphora_approve":
      return amphoraApproveEffect(scope, shipmentId, effect.commandKey);
    case "amphora_pickup":
      // cm-plan N1: an ask is its parcel's effect (a registration ref), never a shipment's.
      throw new Error(`amphora_pickup ${effect.commandKey} is a parcel's collection ask, not a shipment effect`);
    case "amphora_reserve":
      return amphoraReserveEffect(scope, shipmentId, effect.commandKey);
    case "amphora_reserve_release":
      return amphoraReserveReleaseEffect(scope, shipmentId, effect.commandKey);
    case "notify":
      // The reminder is claim-guarded (§1d) wherever it runs: the SELF run or
      // the unplanned-effect executor (F4-2 §1).
      if (effect.commandKey === "reminder") {
        return { ...notifyEffect(scope, shipmentId, "reminder"), claimGuard: () => reminderClaimGuard };
      }
      return notifyEffect(scope, shipmentId, effect.commandKey);
  }
}

/** Run one effect of the plan through the engine. */
export async function runPlanned(
  job: VerifiedOrderId,
  input: LifecycleInput,
  shipmentId: string,
  effect: PlannedEffect
): Promise<EffectResult> {
  const result = await runEffect(specOf(scopeOf(job, input), { shipmentId, kind: effect.kind, commandKey: effect.commandKey }));
  // Q3 wakers: the confirmation stored the parcel's Amphora record; approvals
  // waiting on it are started now (lib/lifecycle/dispatch.ts). A crash here is
  // covered by recovery's unplanned phase.
  if (effect.kind === "amphora_create" && result.status === "confirmed") {
    await wakeWaitingApprovals(job, shipmentId);
    await wakeCollectionAsks(job, shipmentId);
  }
  // Exchange reservation plan R2-1: the acceptance inserted the exchange's
  // stock-hold reserves; they are started now.
  if (effect.kind === "shopify_return" && result.status === "confirmed") await wakeStockHolds(job, input.submissionId);
  return result;
}

/**
 * The engine spec of one effect: its kind's provider, its ref, the run's
 * scope. A parcel's email (a registration ref) runs under a RegistrationScope.
 */
export function specOf(scope: EffectScope, ref: EffectRef): EffectSpec<unknown> {
  if (isRegistrationRef(ref)) {
    if (scope.submissionId !== null) throw new Error(`parcel effect ${ref.commandKey} given a submission scope`);
    const provider = (
      ref.kind === "amphora_pickup"
        ? amphoraPickupEffect(scope, ref.registrationId, ref.commandKey)
        : parcelNotifyEffect(scope, ref.registrationId, ref.commandKey)
    ) as Omit<EffectSpec<unknown>, "ref" | "scope">;
    return { ...provider, ref, scope };
  }
  if (scope.submissionId === null) throw new Error(`shipment effect ${ref.kind} given no submission`);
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
    if (await applyResolution(specOf(scope, ref))) {
      applied += 1;
      if (ref.kind === "amphora_create") {
        await wakeWaitingApprovals(job, shipmentId);
        await wakeCollectionAsks(job, shipmentId);
      }
      if (ref.kind === "shopify_return") await wakeStockHolds(job, input.submissionId);
    }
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
  // Change-method R3-4: and only while the return is still self-shipped (a
  // committed change switched the lane under the same shipment lock).
  // K6: the SELF-lane half is the one every SELF-only notice carries (selfNotices.ts).
  holds: sql`(${selfLaneHolds} AND NOT EXISTS (SELECT 1 FROM tracking_attempts t
                          WHERE t.shipment_id = sh.id AND t.state IN ('submitted', 'verified')))`,
  reason: `the customer has already given a tracking number, or ${SELF_LANE_REASON}`,
};

/**
 * R4 nudges, decided when they fall due. The reminder is its own effect,
 * created now and claim-guarded (§1d): withheld when the customer already gave
 * a number. Never a stop: an unplanned reminder's unknown, refusal or
 * rejection is alerted by the engine. The alert, a week later, is skipped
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
    // Its outcome is alerted by the engine with the state change (T9.4).
    await runEffect(specOf(scope, ref));
    return;
  }
  if (await hasTrackingAttempt(input, shipmentId)) return;
  if (!(await selfWaitState(job, input, shipmentId)).selfLane) return; // R3-4: no longer self-shipped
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
  /** Change-method R3-4: the return is still self-shipped (shipment AND submission lane). */
  selfLane: boolean;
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
             now() AS now,
             (sh.method = 'SELF' AND s.return_method = 'SELF') AS self_lane
        FROM return_shipments sh
        JOIN return_submissions s ON s.id = sh.submission_id AND s.order_id = sh.order_id
       WHERE sh.id = ${shipmentId} AND sh.submission_id = ${input.submissionId} AND sh.order_id = ${input.orderId}`)
  );
  if (!row) throw new Error(`shipment ${shipmentId} is not submission ${input.submissionId}'s`);
  if (row.reminder_at === null) throw new Error(`submission ${input.submissionId} has no processing_at`);
  const ms = (v: unknown) => new Date(v as string | Date).getTime();
  return {
    verifiedAttemptId: row.verified_attempt_id ? String(row.verified_attempt_id) : null,
    selfLane: row.self_lane === true || row.self_lane === "t",
    reminderAt: ms(row.reminder_at),
    alertAt: ms(row.alert_at),
    now: ms(row.now),
  };
}
