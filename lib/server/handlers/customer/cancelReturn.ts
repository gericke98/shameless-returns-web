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
import { storedAmphoraReturns } from "@/lib/server/amphoraReturnOf";
import type { RefundReport } from "@/lib/payments/refundLedger";
import { alertOps } from "@/lib/server/opsAlert";
import { submissionOf } from "@/lib/server/submissionScope";
import { dispatchCustomerCancel, followUpCustomerCancel, loadCommand, refuseCustomerCancel } from "@/lib/cancellation/customer";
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
 *  - `needs-support`: a human has it (Stripe refused, or the outcome is unknown).
 */
export type PublicRefundState = "refunded" | "pending" | "needs-support";
export type CancelResult = { refunds: Array<{ state: PublicRefundState }> };

function publicState(report: RefundReport): PublicRefundState {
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
 * money back — on ONE durable command (K1, lib/cancellation/commands.ts):
 *
 *   0. Claim (one statement) — the named submission taken from settlement
 *      under its lock, the `customer-cancel` command that holds it, its
 *      frozen payment set and one refund obligation per payment,
 *      `conditional` on the command. A parcel or payment it shares with
 *      another live submission refuses for a human.
 *   1. Dispatch — `undispatched → dispatched`, then Amphora cancels the
 *      submission's STORED return. Its answer is recorded by ONE statement:
 *        confirmed → the obligations become owed in that statement;
 *        rejected  → they are void and the hold is released;
 *        unknown   → nothing moves; ops are alerted and decide.
 *      A missing stored id (other than a SELF create that never happened)
 *      refuses the command before any send, and alerts.
 *   2. Follow-up (followUpCustomerCancel) — its own Shopify return (an open
 *      one is alerted, never a reason to strand the customer), the submission
 *      finished with the command, the refunds sent by the ledger, the notice.
 *      Whatever does not finish here, settlement-recovery resumes from the
 *      command. There is no moment at which Amphora has cancelled and the
 *      refunds are not recorded.
 *
 * This handler never calls Stripe directly.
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

  // 0. Ownership, membership, the command and its conditional refunds.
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
  const { member, commandId } = claim;
  const command = await loadCommand(commandId);
  if (!command) throw new Error(`cancel command ${commandId} vanished after its claim`);

  // 1. The submission's OWN Amphora return, by the id Amphora gave us and we
  //    stored — never derived from the order (#313313) — in the parcel the
  //    command froze at its claim (cm-plan Q2), never a later one.
  const found = (await storedAmphoraReturns(orderId, [sub.id], { registrationId: command.registration_id })).get(sub.id);
  if (found?.kind !== "stored" && found?.kind !== "none") {
    const why = `the Amphora return to cancel is not known from our data (${found?.kind === "missing" ? found.why : "not read"})`;
    await refuseCustomerCancel(orderId, command, why);
    await alertOps(
      `Cancellation REFUSED — no stored Amphora return (${(order as any)?.orderNumber})`,
      `A customer asked to cancel submission ${sub.id} on order ${orderId}. Nothing was cancelled or refunded: ${why}.\n\n` +
        `Find the return in Amphora by this order, then cancel by hand.`
    );
    return refuse("carrier-cancel-failed");
  }
  const sent = await dispatchCustomerCancel(orderId, command, { shopifyReturnId: member.returnId }, {
    returnId: found.kind === "stored" ? found.returnId : null,
  });
  if (sent.kind !== "confirmed") {
    console.error(`Cancel of ${orderId}/${sub.id} (command ${command.id}): ${sent.kind}: ${sent.detail}`);
    // rejected / refused: nothing moved and the hold is released. unknown /
    // lost: the command holds it and ops decide (the transition alerted).
    return refuse(sent.kind === "rejected" || sent.kind === "refused" ? "carrier-cancel-failed" : "needs-support");
  }

  // 2. The follow-up. The refunds are owed since the confirmation; a failure
  //    here is settlement-recovery's to resume, never the customer's.
  let reports: RefundReport[];
  try {
    const done = await followUpCustomerCancel(orderId, command.id, {
      shopifyCancel: async (gid) => {
        const r = await cancelShopifyReturn(gid);
        return { ok: r.success, detail: r.success ? undefined : JSON.stringify(r.errors) };
      },
      startNotice: (order, effectId) => startEffectDispatch(order, effectId),
    });
    reports = done.refunds;
  } catch (error) {
    console.error(`Cancel of ${orderId}/${sub.id} (command ${command.id}) confirmed; follow-up left to recovery:`, describeError(error));
    return ok({ refunds: member.payments.map(() => ({ state: "pending" as const })) });
  }
  reports.forEach((r) =>
    console.log(`[cancel ${orderId}/${sub.id}] refund of payment ${r.paymentId}: ${r.state}${r.detail ? ` (${r.detail})` : ""}`)
  );
  return ok({ refunds: reports.map((r) => ({ state: publicState(r) })) });
}
