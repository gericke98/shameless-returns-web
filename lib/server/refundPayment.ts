import "server-only";
// DELIBERATELY NOT a server action, and it must never be imported by a client
// component: the directive would publish it as an addressable POST endpoint
// that refunds any PaymentIntent in our Stripe account. A server-side helper,
// called from server modules only.
//
// F4-2 R6/Q1: a refund is OF A PAYMENT — an `order_payments` row, written by
// the one paid-acceptance statement (lib/server/submissionScope.ts
// recordIntent) or bound at cutover from evidence. Nothing here resolves a
// payment from the order or scans Stripe for one: who paid what is data.

import { stripeClient } from "@/lib/stripe";
import { describeErrorWithStack } from "@/lib/describeError";

export type RefundOutcome = { refunded: true } | { refunded: false; reason: "error" };

/** The payment being refunded, as `order_payments` stores it. */
export type OwnedPayment = { id: string; paymentIntent: string };

/** One refund per payment, ever (R6): the obligation key every cancellation planner uses. */
export const paymentRefundKey = (paymentId: string) => `payment-refund:${paymentId}`;

/**
 * Refund everything the customer paid in that Checkout: the return fee, any
 * exchange price difference, and both shipping legs.
 *
 * Never throws. By the time this runs the Amphora return is already cancelled
 * and — for Spain — the label is dead, so the caller must be able to finish
 * the cancellation and raise an alert rather than die here.
 *
 * Keyed by the PAYMENT (`payment-refund:<payment id>`): a retry, a double
 * click, or a second planner reaching the same payment collapse onto one
 * Stripe refund, and a new payment is a new key.
 */
export async function refundPayment(payment: OwnedPayment): Promise<RefundOutcome> {
  try {
    await stripeClient().refunds.create(
      { payment_intent: payment.paymentIntent },
      { idempotencyKey: paymentRefundKey(payment.id) }
    );
    return { refunded: true };
  } catch (error) {
    console.error(`Refund failed for payment ${payment.id}:`, describeErrorWithStack(error));
    return { refunded: false, reason: "error" };
  }
}
