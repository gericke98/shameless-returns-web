import "server-only";
// Ops confirms or rejects a self-booked tracking attempt that could not be
// verified with the carrier (F4-2 §3). Until then the number is saved but NOT
// at Amphora, where it would be pinned write-once.
//
// Wrapped by `adminAction` (F1 spec §4). Both act on ONE tracking attempt,
// named by its id (`tracking_attempts.id`, what the dashboard rendered),
// through a compare-and-set on `state = 'submitted'` under the submission →
// shipment → registration locks (lib/selfTracking.ts). So a confirm and a
// reject racing cannot both act, and a stale screen cannot act on an attempt
// that was decided after it was rendered.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ok, refuse, type HandlerResult } from "@/lib/actionResult";
import type { AdminContext } from "@/lib/server/actions";
import { confirmTrackingAttempt, rejectTrackingAttempt } from "@/lib/selfTracking";
import { startEffectDispatch, wakeLifecycle } from "@/lib/lifecycle/run";

export const reviewSelfTrackingInput = z.strictObject({
  orderId: z.string().min(1).max(64),
  attemptId: z.string().min(1).max(64),
});
type ReviewInput = z.infer<typeof reviewSelfTrackingInput>;

/** The admin opened the link and the parcel is real: verified, and its approval dispatched. */
export async function confirmSelfTrackingHandler(
  ctx: AdminContext,
  input: ReviewInput
): Promise<HandlerResult<{}, "not-pending" | "tracking-in-use">> {
  const { admin } = ctx.target;
  const id = ctx.order(input.orderId);
  const outcome = await confirmTrackingAttempt(id, input.attemptId, admin);
  if (outcome.kind === "refused") return refuse(outcome.reason);
  try {
    await startEffectDispatch(id, outcome.approveEffectId);
    await wakeLifecycle(id, outcome.submissionId, input.attemptId);
  } catch (error) {
    console.error(`[self-tracking] attempt ${input.attemptId}: dispatch after commit failed; recovery owns it`, error);
  }
  revalidatePath("/dashboard");
  return ok({});
}

/**
 * The number is not a real parcel: the attempt is rejected, so the portal asks
 * for a new one, and the customer's email is a durable effect. Amphora was
 * never told, so nothing there changes.
 */
export async function rejectSelfTrackingHandler(
  ctx: AdminContext,
  input: ReviewInput
): Promise<HandlerResult<{}, "not-pending">> {
  const { admin } = ctx.target;
  const id = ctx.order(input.orderId);
  const outcome = await rejectTrackingAttempt(id, input.attemptId, admin);
  if (outcome.kind === "refused") return refuse(outcome.reason);
  try {
    await startEffectDispatch(id, outcome.notifyEffectId);
  } catch (error) {
    console.error(`[self-tracking] attempt ${input.attemptId}: email dispatch after commit failed; recovery owns it`, error);
  }
  revalidatePath("/dashboard");
  return ok({});
}
