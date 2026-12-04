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

import Stripe from "stripe";
import { stripeClient } from "@/lib/stripe";
import { describeError, describeErrorWithStack } from "@/lib/describeError";

export type RefundOutcome = { refunded: true } | { refunded: false; reason: "error" };

/** The payment being refunded, as `order_payments` stores it. */
export type OwnedPayment = { id: string; paymentIntent: string };

/** One refund per payment, ever (R6): the obligation key every cancellation planner uses. */
export const paymentRefundKey = (paymentId: string) => `payment-refund:${paymentId}`;

/**
 * What ONE refund request did (cm B1 R3-2), in the effect engine's terms
 * (lib/lifecycle/effects.ts `DispatchOutcome`):
 *  - `confirmed`: Stripe holds a refund made under our key (`externalId`).
 *  - `rejected`: Stripe's definitive "no" for this request.
 *  - `not-sent`: refused before execution — Stripe saved nothing under the
 *    key, so nothing happened — and it heals by itself (429, a concurrent
 *    request under our key); safe to send again.
 *  - `blocked`: refused before execution (nothing happened) for a reason
 *    that will NOT heal by itself — an invalid key (401), a missing
 *    permission (403), a client that cannot be built. Safe to send again
 *    once a human fixes the configuration; until then it must reach one.
 *  - `ambiguous`: it may have happened (no answer, a 5xx, an error we cannot
 *    place). Never sent again automatically.
 */
export type RefundDispatch =
  | { kind: "confirmed"; externalId: string; evidence: unknown }
  | { kind: "rejected"; reason: string; evidence?: unknown }
  | { kind: "not-sent"; reason: string }
  | { kind: "blocked"; reason: string }
  | { kind: "ambiguous"; reason: string; evidence?: unknown };

/** The key a refund carries in its metadata: how we find OUR refund again. */
const KEY_FIELD = "payment_refund_key";

const refundEvidence = (r: Stripe.Refund) => ({ refund: r.id, status: r.status, amount: r.amount, currency: r.currency });

/**
 * THE classifier of a refund object Stripe holds (Codex 283822e K2): the one
 * the create answered with and the one recovered under our key go through it
 * alike. Identity (our key) only proves the refund is OURS; its status alone
 * says whether it worked:
 *  - `succeeded` / `pending` → confirmed (the status is kept as evidence, so
 *    a pending refund is recorded as pending);
 *  - `failed` / `canceled` → rejected (the debt stays; the ledger alerts);
 *  - anything else (`requires_action`, no status, a status Stripe adds later)
 *    → ambiguous: never guessed, never re-sent; an operator resolves it.
 */
export function classifyRefund(r: Stripe.Refund, extra: Record<string, unknown> = {}): RefundDispatch {
  const evidence = { ...refundEvidence(r), ...extra };
  switch (r.status) {
    case "succeeded":
    case "pending":
      return { kind: "confirmed", externalId: r.id, evidence };
    case "failed":
    case "canceled":
      return { kind: "rejected", reason: `refund ${r.id} is ${r.status}: ${r.failure_reason ?? "no reason given"}`, evidence };
    default:
      return { kind: "ambiguous", reason: `refund ${r.id} has status ${r.status ?? "none"}, which says neither done nor failed`, evidence };
  }
}

const foundBy = { foundBy: `metadata.${KEY_FIELD}` };

/**
 * The refund Stripe holds under our key, if any: the payment's refunds,
 * matched on the key we stamped in metadata — an explicit id, never an
 * amount or a date. `undefined` when the read itself failed.
 */
async function ourRefund(client: Stripe, payment: OwnedPayment, key: string): Promise<Stripe.Refund | null | undefined> {
  try {
    const page = await client.refunds.list({ payment_intent: payment.paymentIntent, limit: 100 });
    return page.data.find((r) => r.metadata?.[KEY_FIELD] === key) ?? null;
  } catch (error) {
    console.error(`Refund lookup failed for payment ${payment.id}:`, describeError(error));
    return undefined;
  }
}

/**
 * Classify a thrown error by Stripe's documented semantics
 * (docs.stripe.com/error-low-level, /api/idempotent_requests): a result is
 * saved under the idempotency key once the endpoint BEGINS executing (500s
 * included); errors raised before execution — invalid parameters, an invalid
 * key, rate limiting, a concurrent request under the same key — save nothing.
 */
async function classifyError(client: Stripe, payment: OwnedPayment, key: string, error: unknown): Promise<RefundDispatch> {
  const what = describeError(error);
  if (!(error instanceof Stripe.errors.StripeError)) return { kind: "ambiguous", reason: `not a Stripe answer: ${what}` };
  const status = error.statusCode;
  const evidence = { type: error.type, status: status ?? null, code: error.code ?? null, requestId: error.requestId ?? null };
  // A request under our key still executing (409): nothing was saved for this one.
  if (status === 409) return { kind: "not-sent", reason: `concurrent request under ${key} (409 ${error.code ?? ""})` };
  switch (error.type) {
    case "StripeConnectionError":
      return { kind: "ambiguous", reason: `no answer from Stripe: ${what}`, evidence };
    case "StripeRateLimitError":
      return { kind: "not-sent", reason: `${error.type} (${status ?? "no status"}): ${error.message}` };
    case "StripeAuthenticationError":
    case "StripePermissionError":
      return { kind: "blocked", reason: `${error.type} (${status ?? "no status"}): ${error.message}` };
    case "StripeIdempotencyError": {
      // Our key already ran, with other parameters: whatever it did is the outcome.
      const found = await ourRefund(client, payment, key);
      if (found) return classifyRefund(found, foundBy);
      return { kind: "ambiguous", reason: `${key} was used with other parameters and no refund under it is found: ${error.message}`, evidence };
    }
    case "StripeInvalidRequestError":
    case "StripeCardError": {
      if (error.code === "charge_already_refunded") {
        // Ours (the key's 24 h replay window passed) or someone else's (by hand).
        const found = await ourRefund(client, payment, key);
        if (found === undefined) return { kind: "ambiguous", reason: `already refunded, and our refund could not be looked up`, evidence };
        if (found) return classifyRefund(found, foundBy);
      }
      return { kind: "rejected", reason: `${error.code ?? error.type} (${status ?? "no status"}): ${error.message}`, evidence };
    }
    default:
      // StripeAPIError (5xx) and anything else: it may have happened.
      return { kind: "ambiguous", reason: `${error.type} (${status ?? "no status"}): ${error.message}`, evidence };
  }
}

/**
 * Send ONE refund of `payment` and say what happened. Never throws.
 *
 * Keyed by the PAYMENT (`payment-refund:<payment id>`): a retry, a double
 * click, or a second planner reaching the same payment collapse onto one
 * Stripe refund, and a new payment is a new key. The key is also stamped in
 * the refund's metadata, so a refund made under it is found again after
 * Stripe has pruned the key.
 */
export async function sendPaymentRefund(payment: OwnedPayment): Promise<RefundDispatch> {
  const key = paymentRefundKey(payment.id);
  let client: Stripe;
  try {
    client = stripeClient();
  } catch (error) {
    // No request was built, let alone sent; missing keys do not heal by themselves.
    return { kind: "blocked", reason: describeError(error) };
  }
  try {
    const refund = await client.refunds.create(
      { payment_intent: payment.paymentIntent, metadata: { [KEY_FIELD]: key, payment_id: payment.id } },
      { idempotencyKey: key }
    );
    return classifyRefund(refund);
  } catch (error) {
    const out = await classifyError(client, payment, key, error);
    if (out.kind !== "confirmed") console.error(`Refund ${out.kind} for payment ${payment.id}:`, describeErrorWithStack(error));
    return out;
  }
}

/**
 * The unclassified answer (kept for its callers): refunded only when Stripe
 * holds a refund under our key.
 */
export async function refundPayment(payment: OwnedPayment): Promise<RefundOutcome> {
  const out = await sendPaymentRefund(payment);
  return out.kind === "confirmed" ? { refunded: true } : { refunded: false, reason: "error" };
}
