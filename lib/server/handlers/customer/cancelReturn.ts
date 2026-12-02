import "server-only";
// The customer's cancellation (F1 spec §4 `cancelReturn`). Wrapped by
// `customerAction` in actions/cancelReturn.ts: `ctx.orderId` is the session's
// order, so the old in-function `hasOrderAccess` check (and its `forbidden`
// refusal) is the factory's `no-session` / `order-mismatch` now.
import axios from "axios";
import { z } from "zod";
import { cancelShopifyReturn, claimOrderForCancellation } from "@/lib/submissionCancellation";
import { cancelEligibility, type CancelBlockedReason } from "@/lib/cancelEligibility";
import { ok, refuse, type HandlerResult } from "@/lib/actionResult";
import type { CustomerContext } from "@/lib/server/actions";
import { readCarrierMovement } from "@/lib/server/shipping";
import { cancelAmphoraReturn } from "@/lib/server/amphora";
import { storedAmphoraReturns } from "@/lib/server/amphoraReturnOf";
import { refundOrderPayment } from "@/lib/server/refundPayment";
import { alertOps } from "@/lib/server/opsAlert";
import { postmarkEnv } from "@/lib/server/serviceEnv";
import { finishCancellation, releaseCancellation } from "@/lib/server/submissionScope";
import { dictionaries, readLocale } from "@/lib/i18n";
import { describeError } from "@/lib/describeError";

export const cancelReturnInput = z.strictObject({ expectedOrderId: z.string() });

export type CancelRefusal = CancelBlockedReason | "carrier-cancel-failed" | "needs-support";

const POSTMARK_API_URL = "https://api.postmarkapp.com/email";

/**
 * Cancel a customer's return or exchange and give them their money back.
 *
 * The order of reversals is the whole design, and it changes meaning halfway
 * through:
 *
 *   0. Claim        — establish EVERY submission behind the return, each with
 *                      its own Shopify return and payment, and take them all
 *                      from settlement (S2 plan L2). Refused, before anything
 *                      external, when any of that cannot be established.
 *   1. Amphora cancel  — FATAL. The only booking either lane lets us release:
 *                        each submission's STORED Amphora return id; a missing
 *                        one (other than a SELF create that never happened)
 *                        refuses and alerts.
 *   2. Shopify cancel  — each submission's OWN return; continue on failure,
 *                        alert a human.
 *   3. Stripe refund   — each submission's OWN payment, key
 *                        `cancel:<submission id>`; continue on failure, alert.
 *   4. One transaction: submissions `cancelled`, then our rows reset.
 *   5. Email the customer.
 *
 * No stock hold is released: none is placed any more (FX); the drafts placed
 * before it are released by scripts/release-hold-drafts.ts.
 *
 * Past step 1 the customer's return no longer exists and, for Spain, their
 * Correos label cannot be voided (probed 2026-08-12: BajaOp rejects our
 * shipments, AnularOp needs Oid/Eid we cannot obtain). So they are owed their
 * refund whatever else breaks, and a partial failure becomes an ops problem
 * rather than a reason to strand them.
 */
export async function cancelReturnHandler(
  ctx: CustomerContext,
  _input: Record<string, never>
): Promise<HandlerResult<{}, CancelRefusal>> {
  const orderId = ctx.orderId;

  // `getOrderById` is memoized by React `cache()` for the lifetime of one
  // render pass — right for a page reading an order from several components,
  // wrong here: this ACTS on what it reads (refund, settle, reset), and a
  // warm serverless instance replaying a stale snapshot is exactly the
  // incident `getOrderByIdFresh` exists to prevent (see db/queries.ts). A
  // stale `refunded: false` would walk through the already-settled gate into
  // a second refund; a stale `returnStatus` would walk through in-transit
  // into refunding a garment already on its way to us.
  const order = await ctx.order.read();
  // `carrier` decides WHICH carrier may be asked. `locator` holds a Correos
  // CodEnvio for a Spanish return but Amphora's carrier_number for an
  // international one, and asking Correos about a UPS reference reads back as
  // "unreadable" — which used to block every non-Spain cancellation forever.
  const movement = await readCarrierMovement(order?.locator, (order as any)?.carrier);
  const decision = cancelEligibility(order as any, movement);
  if (!decision.cancellable) return refuse(decision.reason);

  // 0. Ownership and membership, BEFORE the first external effect.
  //    Settlement that has admitted anything owns the submission; then this
  //    return is settling. A row or payment nobody can attribute is a human's.
  const claim = await claimOrderForCancellation(orderId, ((order as any)?.products ?? []) as any[]);
  if (!claim.ok) {
    if (claim.reason === "needs-support") {
      await alertOps(
        `Cancellation REFUSED — cannot attribute the return (${(order as any)?.orderNumber})`,
        `A customer asked to cancel the return on order ${orderId}. Nothing was cancelled or refunded:\n` +
          `${claim.detail}\n\nThe customer was asked to email us. Cancel it by hand.`
      );
    }
    return refuse(claim.reason);
  }
  const members = claim.members;
  const submissions = members.map((m) => m.submission);
  const giveBack = async () => {
    for (const sub of submissions) await releaseCancellation(sub);
  };

  // 1. FATAL. Nothing below runs if the warehouse still expects the parcel.
  //    Each submission's OWN Amphora return, by the id Amphora gave us and we
  //    stored — never derived from the order (#313313: `SHP <order>` was
  //    cancelled while Amphora's return was `RET …`). A missing id is a fact
  //    to act on, decided from the data before anything external (F7).
  const stored = await storedAmphoraReturns(orderId, submissions.map((s) => s.id));
  const unknown = members
    .map((m) => ({ submission: m.submission.id, found: stored.get(m.submission.id) }))
    .filter((x) => x.found?.kind !== "stored" && x.found?.kind !== "none");
  if (unknown.length > 0) {
    await alertOps(
      `Cancellation REFUSED — no stored Amphora return (${(order as any)?.orderNumber})`,
      `A customer asked to cancel the return on order ${orderId}. Nothing was cancelled or refunded: ` +
        `the Amphora return to cancel is not known from our data.\n` +
        unknown.map((x) => `  ${x.submission}: ${x.found?.kind === "missing" ? x.found.why : "not read"}`).join("\n") +
        `\n\nFind the return in Amphora by this order, then cancel by hand.`
    );
    await giveBack();
    return refuse("carrier-cancel-failed");
  }
  const cancelled: string[] = [];
  // F4-4a: the Amphora record is the PARCEL's, so each is cancelled ONCE —
  // never once per member submission (a shared parcel was refused above).
  const seen = new Set<string>();
  for (const member of members) {
    const found = stored.get(member.submission.id)!;
    if (found.kind !== "stored") continue; // SELF, never created at Amphora: nothing to cancel
    if (seen.has(found.returnId)) continue;
    seen.add(found.returnId);
    try {
      await cancelAmphoraReturn(found.returnId);
      cancelled.push(found.returnId);
    } catch (error: any) {
      // Any failure, a 404 included: the id is the one Amphora gave us, so
      // "not found" is not "nothing to cancel".
      console.error(
        `Cancel aborted for ${orderId}: Amphora would not cancel return ${found.returnId}:`,
        describeError(error)
      );
      if (cancelled.length > 0) {
        await alertOps(
          `Cancellation STOPPED half-way — Amphora (${(order as any)?.orderNumber})`,
          `Order ${orderId}: Amphora cancelled ${cancelled.join(", ")} but refused ${found.returnId} ` +
            `(${describeError(error)}). Nothing was refunded and the customer was told it could not be cancelled. ` +
            `Decide by hand.`
        );
      }
      // Nothing else moved: settlement may have it back.
      await giveBack();
      return refuse("carrier-cancel-failed");
    }
  }

  // 2. Each submission's OWN Shopify return. Continue on failure — an open
  //    Shopify return is an ops problem, and stopping here would leave the
  //    customer with no return and no money.
  for (const member of members) {
    const cancelled = await cancelShopifyReturn(member.returnId);
    if (!cancelled.success) {
      await alertOps(
        `Shopify return ${member.returnId} still open after cancellation (${(order as any).orderNumber})`,
        `Order ${orderId} (submission ${member.submission.id}) was cancelled by the customer and refunded, ` +
          `but returnCancel failed:\n${JSON.stringify(cancelled.errors)}\n\n` +
          `Close it by hand, or an admin validating it later will refund the garment too.`
      );
    }
  }

  // 3. Each submission's OWN payment, keyed by its own id: a retry of the same
  //    cancellation reuses each key, and no payment is refunded on another's
  //    behalf. `not-found` is not a failure: a free return had nothing to refund.
  for (const member of members) {
    if (member.payment.kind === "none") continue;
    const paymentIntent =
      member.payment.kind === "intent" ? member.payment.paymentIntent : (order as any).stripePaymentIntent;
    const refund = await refundOrderPayment(
      { id: orderId, email: (order as any).email, stripePaymentIntent: paymentIntent },
      member.submission.id
    );
    if (!refund.refunded && refund.reason === "error") {
      await alertOps(
        `Refund FAILED after cancelling ${(order as any).orderNumber}`,
        `Order ${orderId} (submission ${member.submission.id}) was cancelled at the customer's request and ` +
          `their return is gone, but the refund did not go through. Refund them by hand in Stripe.\n\n` +
          // Step 4 clears `stripe_payment_intent` from the order row; the
          // submission keeps its own.
          `Payment intent: ${paymentIntent || "not stored — find the Checkout Session by " +
            `customer_email ${(order as any).email} and metadata.id ${orderId}`}`
      );
    }
  }

  // 4. Clean slate — they can start a fresh return immediately.
  //
  // Guarded because it is two separate updates and the customer's money has
  // already moved. A throw escaping here would skip step 5 as well: no email,
  // no alert, and a row still `confirmed` with a `return_id` for a Shopify
  // return that no longer exists — a phantom live return on the dashboard that
  // an admin would settle, refunding the garment on top of the fee.
  try {
    await finishCancellation(orderId, submissions);
  } catch (error: any) {
    await alertOps(
      `Order rows NOT reset after cancelling ${(order as any).orderNumber}`,
      `Order ${orderId} was cancelled at the customer's request and refunded, but ` +
        `finishCancellation threw:\n${describeError(error)}\n\n` +
        `The order and/or its lines may still carry confirmed = true and a return_id for a ` +
        `Shopify return that is already cancelled, so the dashboard may show a PHANTOM live ` +
        `return. Its submission stays held by cancellation, so settlement will not pay it; ` +
        `the recovery cron alerts on it after an hour. Clear the rows by hand.`
    );
  }

  // 5. Tell them, in the language they used.
  await sendCancellationEmail(order as any);

  return ok({});
}

/**
 * Best effort. The cancellation is already done and correct; failing to
 * announce it must not report failure to a customer whose return is gone.
 */
async function sendCancellationEmail(order: {
  email: string;
  locale?: string | null;
  orderNumber: string;
}): Promise<void> {
  const t = dictionaries[readLocale(order.locale)];
  try {
    // Inside the try: an environment with no Postmark is logged below like
    // any other failed send, never skipped in silence.
    const token = postmarkEnv().serverToken;
    await axios.post(
      POSTMARK_API_URL,
      {
        From: "hello@shamelesscollective.com",
        To: order.email,
        Subject: `${t.cancel.emailSubject} ${order.orderNumber}`,
        TextBody: `${t.cancel.emailBody}\n\n${t.cancel.emailLabelWarning}`,
        MessageStream: "outbound",
      },
      {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Postmark-Server-Token": token,
        },
      }
    );
  } catch (error: any) {
    console.error(`Cancellation email failed for ${order.orderNumber}:`, describeError(error));
  }
}
