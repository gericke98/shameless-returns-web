import "server-only";
// The customer's cancellation (F1 spec §4 `cancelReturn`). Wrapped by
// `customerAction` in actions/cancelReturn.ts: `ctx.orderId` is the session's
// order, so the old in-function `hasOrderAccess` check (and its `forbidden`
// refusal) is the factory's `no-session` / `order-mismatch` now.
import { z } from "zod";
import { cancelShopifyReturn, claimSubmissionForCancellation } from "@/lib/submissionCancellation";
import { cancelEligibility, type CancelBlockedReason } from "@/lib/cancelEligibility";
import { ok, refuse, type HandlerResult } from "@/lib/actionResult";
import type { CustomerContext } from "@/lib/server/actions";
import { readCarrierMovement } from "@/lib/server/shipping";
import { cancelAmphoraReturn } from "@/lib/server/amphora";
import { storedAmphoraReturns } from "@/lib/server/amphoraReturnOf";
import { dispatchPaymentRefunds, requestRefunds, type RefundReport } from "@/lib/payments/refundLedger";
import { alertOps } from "@/lib/server/opsAlert";
import { finishCancellation, releaseCancellation, submissionOf } from "@/lib/server/submissionScope";
import { startEffectDispatch } from "@/lib/lifecycle/run";
import { liveReturnOf } from "@/lib/server/liveReturns";
import { describeError } from "@/lib/describeError";

/** R3: the customer names the submission they cancel; it is bound to the session's order. */
export const cancelReturnInput = z.strictObject({ expectedOrderId: z.string(), submissionId: z.string().uuid() });

export type CancelRefusal = CancelBlockedReason | "carrier-cancel-failed" | "needs-support";

/**
 * What the CUSTOMER is told of each refund the cancellation owes (cm R3-2):
 * a coarse public state, nothing else — no payment id, no ledger detail
 * (Stripe and database text stay in the logs and the ops alerts).
 *  - `refunded`: Stripe holds the refund (or an operator recorded that it does);
 *  - `pending`: owed and recorded; the ledger or settlement-recovery sends it;
 *  - `needs-support`: a human has it (Stripe refused, the outcome is unknown,
 *    or the obligation could not be recorded).
 */
export type PublicRefundState = "refunded" | "pending" | "needs-support";
export type CancelResult = { refunds: Array<{ state: PublicRefundState }> };

function publicState(report: RefundReport | "not-recorded"): PublicRefundState {
  if (report === "not-recorded") return "needs-support";
  if (report.refunded) return "refunded";
  switch (report.state) {
    case "undispatched":
    case "dispatched":
    case "not-run":
      return "pending";
    default:
      return "needs-support";
  }
}


/**
 * Cancel ONE of a customer's returns (a submission, R3) and give them their
 * money back.
 *
 * The order of reversals is the whole design, and it changes meaning halfway
 * through:
 *
 *   0. Claim        — the named submission, with its own Shopify return and
 *                      payment, taken from settlement under its lock (S2 plan
 *                      L2, R4 there too). A parcel or payment it shares with
 *                      another live submission refuses for a human.
 *   1. Amphora cancel  — FATAL. The submission's STORED Amphora return id; a
 *                        missing one (other than a SELF create that never
 *                        happened) refuses and alerts.
 *   2. Refund obligations — one per payment it owns (R3-1's set), recorded in
 *                        the refund ledger (cm R3-2) the moment the customer is
 *                        owed them; a failure to record alerts a human.
 *   3. Shopify cancel  — its OWN return; continue on failure, alert a human.
 *   4. One transaction: the submission `cancelled`, its shipment and parcel,
 *      its lines freed.
 *   5. After that commit, the LEDGER sends each refund once (key
 *      `payment-refund:<payment id>`); whatever it cannot finish it keeps,
 *      alerts on, and `settlement-recovery` runs. This handler never calls
 *      Stripe.
 *   6. Email the customer.
 *
 * Past step 1 the customer's return no longer exists and, for Spain, their
 * Correos label cannot be voided (probed 2026-08-12). So they are owed their
 * refund whatever else breaks, and a partial failure becomes an ops problem
 * rather than a reason to strand them.
 */
export async function cancelReturnHandler(
  ctx: CustomerContext,
  input: { submissionId: string }
): Promise<HandlerResult<CancelResult, CancelRefusal>> {
  const orderId = ctx.orderId;
  // Bound to the session's order: another order's id reads as no return.
  const sub = await submissionOf(orderId, input.submissionId);
  if (!sub) return refuse("no-return");

  // Fresh reads, never a render's snapshot: this ACTS on what it reads. The
  // return comes from the submission's own data (R4): its registration's
  // status and locator/carrier, and its tracking attempts.
  const live = await liveReturnOf(sub);
  const movement = await readCarrierMovement(live?.locator ?? null, live?.carrier ?? null);
  const decision = cancelEligibility(live, movement);
  if (!decision.cancellable) return refuse(decision.reason);
  const order = await ctx.order.read();

  // 0. Ownership and membership, BEFORE the first external effect.
  const claim = await claimSubmissionForCancellation(sub);
  if (!claim.ok) {
    if (claim.reason === "needs-support") {
      await alertOps(
        `Cancellation REFUSED — needs a human (${(order as any)?.orderNumber})`,
        `A customer asked to cancel submission ${sub.id} on order ${orderId}. Nothing was cancelled or refunded:\n` +
          `${claim.detail}\n\nThe customer was asked to email us. Cancel it by hand.`
      );
    }
    return refuse(claim.reason);
  }
  const { member } = claim;
  const giveBack = () => releaseCancellation(sub);

  // 1. FATAL. Nothing below runs if the warehouse still expects the parcel.
  //    The submission's OWN Amphora return, by the id Amphora gave us and we
  //    stored — never derived from the order (#313313).
  const found = (await storedAmphoraReturns(orderId, [sub.id])).get(sub.id);
  if (found?.kind !== "stored" && found?.kind !== "none") {
    await alertOps(
      `Cancellation REFUSED — no stored Amphora return (${(order as any)?.orderNumber})`,
      `A customer asked to cancel submission ${sub.id} on order ${orderId}. Nothing was cancelled or refunded: ` +
        `the Amphora return to cancel is not known from our data (${found?.kind === "missing" ? found.why : "not read"}).\n\n` +
        `Find the return in Amphora by this order, then cancel by hand.`
    );
    await giveBack();
    return refuse("carrier-cancel-failed");
  }
  if (found.kind === "stored") {
    try {
      await cancelAmphoraReturn(found.returnId);
    } catch (error: any) {
      // Any failure, a 404 included: the id is the one Amphora gave us, so
      // "not found" is not "nothing to cancel". Nothing else moved.
      console.error(`Cancel aborted for ${orderId}: Amphora would not cancel return ${found.returnId}:`, describeError(error));
      await giveBack();
      return refuse("carrier-cancel-failed");
    }
  }

  // 2. The customer is owed every payment it owns from here on, whatever
  //    else breaks (R2-2/R3-1: the set its claim froze). The obligations, one
  //    per payment, recorded before anything else can fail (cm R3-2). A free
  //    return owes nothing.
  const paymentIds = member.payments.map((p) => p.id);
  let notRecorded: string | null = null;
  try {
    await requestRefunds(orderId, { orderId, paymentIds, reason: `cancellation:${sub.id}`, requestedBy: "customer" });
  } catch (error) {
    notRecorded = describeError(error);
    await alertOps(
      `Refund NOT recorded after cancelling ${(order as any)?.orderNumber}`,
      `Order ${orderId} (submission ${sub.id}) was cancelled at the customer's request and their return is gone, ` +
        `but the refund obligation could not be written:\n${notRecorded}\n\nNothing was refunded. Refund them by hand in Stripe:\n` +
        member.payments.map((p) => `  payment ${p.id}, intent ${p.paymentIntent}`).join("\n")
    );
  }

  // 3. Its OWN Shopify return. Continue on failure — an open Shopify return
  //    is an ops problem; stopping here would leave no return and no money.
  const shopify = await cancelShopifyReturn(member.returnId);
  if (!shopify.success) {
    await alertOps(
      `Shopify return ${member.returnId} still open after cancellation (${(order as any)?.orderNumber})`,
      `Order ${orderId} (submission ${sub.id}) was cancelled by the customer (its refund is owed and recorded), ` +
        `but returnCancel failed:\n${JSON.stringify(shopify.errors)}\n\n` +
        `Close it by hand, or an admin validating it later will refund the garment too.`
    );
  }

  // 4. One transaction: the submission, its shipment and parcel, its lines,
  //    and (F7) the customer's cancellation notice as a durable effect.
  //    Guarded: the customer is already owed their money (step 2), and a
  //    throw escaping here would skip the alert and the refund dispatch.
  let notices: string[] = [];
  try {
    notices = await finishCancellation(orderId, [sub]);
  } catch (error: any) {
    await alertOps(
      `Submission NOT finished after cancelling ${(order as any)?.orderNumber}`,
      `Submission ${sub.id} of order ${orderId} was cancelled at the customer's request (its refund is owed and recorded), but ` +
        `finishCancellation threw:\n${describeError(error)}\n\n` +
        `Its lines may still carry confirmed = true and a return_id for a Shopify return that is already ` +
        `cancelled. The submission stays held by cancellation, so settlement will not pay it; the recovery ` +
        `cron alerts on it after an hour. Finish it by hand. The customer has NOT been emailed yet: the ` +
        `cancellation notice is queued by the write that finishes it.`
    );
  }

  // 5. The refunds, after the commit: the ledger sends each once and keeps
  //    whatever it cannot finish (settlement-recovery runs it). The ids and
  //    the detail are logged here; the customer gets the coarse state only.
  const reports: Array<RefundReport | "not-recorded"> =
    notRecorded === null ? await dispatchPaymentRefunds(orderId, paymentIds) : paymentIds.map(() => "not-recorded" as const);
  reports.forEach((r, i) =>
    console.log(
      `[cancel ${orderId}/${sub.id}] refund of payment ${r === "not-recorded" ? paymentIds[i] : r.paymentId}: ` +
        (r === "not-recorded" ? `not recorded (${notRecorded})` : `${r.state}${r.detail ? ` (${r.detail})` : ""}`)
    )
  );
  const refunds = reports.map((r) => ({ state: publicState(r) }));

  // 6. Tell them — through the effect engine, after the commit (F7). A start
  //    that fails, or a crash before it, is recovery's unplanned phase.
  for (const effectId of notices) {
    try {
      await startEffectDispatch(orderId, effectId);
    } catch (error) {
      console.error(`Cancellation notice ${effectId} for ${orderId} not started (recovery owns it):`, describeError(error));
    }
  }

  return ok({ refunds });
}
