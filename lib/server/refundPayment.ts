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
import { classifyStripeError } from "@/lib/server/stripeErrors";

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
 * Classify a thrown error (lib/server/stripeErrors.ts, Stripe's documented
 * semantics), then look our refund up where Stripe's answer says one may
 * already exist under our key: an idempotency error (our key ran with other
 * parameters) or charge_already_refunded (ours, after the key's 24 h, or
 * someone else's by hand). A refund found is classified by its status.
 */
async function classifyError(client: Stripe, payment: OwnedPayment, key: string, error: unknown): Promise<RefundDispatch> {
  const base = classifyStripeError(error);
  if (error instanceof Stripe.errors.StripeError && error.statusCode !== 409) {
    if (error.type === "StripeIdempotencyError") {
      const found = await ourRefund(client, payment, key);
      if (found) return classifyRefund(found, foundBy);
      return { kind: "ambiguous", reason: `${key} was used with other parameters and no refund under it is found: ${error.message}`, evidence: (base as any).evidence };
    }
    if ((error.type === "StripeInvalidRequestError" || error.type === "StripeCardError") && error.code === "charge_already_refunded") {
      const found = await ourRefund(client, payment, key);
      if (found === undefined) return { kind: "ambiguous", reason: `already refunded, and our refund could not be looked up`, evidence: (base as any).evidence };
      if (found) return classifyRefund(found, foundBy);
    }
  }
  return base;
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
