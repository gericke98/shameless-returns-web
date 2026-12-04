import "server-only";
// What a thrown Stripe error says about the request that raised it — ONE
// classification, by Stripe's documented semantics (docs.stripe.com/
// error-low-level, /api/idempotent_requests): a result is saved under the
// idempotency key once the endpoint BEGINS executing (500s included); errors
// raised before execution (invalid parameters, an invalid key, rate limiting,
// a concurrent request under the same key) save nothing.
//
//   not-sent   refused before execution, heals by itself (409 under our key, 429)
//   blocked    refused before execution, will NOT heal by itself (401, 403)
//   rejected   Stripe's definitive "no" to this request (invalid request, card error)
//   ambiguous  it may have happened (no answer, 5xx, our key reused with other
//              parameters, anything we cannot place)
//
// Used by the refund sender (lib/server/refundPayment.ts, which adds its
// refund lookups) and the pay-link creation (lib/methodChange/payment.ts, K7).
// NOT "use server".
import Stripe from "stripe";
import { describeError } from "@/lib/describeError";

export type StripeErrorClass =
  | { kind: "not-sent"; reason: string }
  | { kind: "blocked"; reason: string }
  | { kind: "rejected"; reason: string; evidence: unknown }
  | { kind: "ambiguous"; reason: string; evidence?: unknown };

export function classifyStripeError(error: unknown): StripeErrorClass {
  const what = describeError(error);
  if (!(error instanceof Stripe.errors.StripeError)) return { kind: "ambiguous", reason: `not a Stripe answer: ${what}` };
  const status = error.statusCode;
  const evidence = { type: error.type, status: status ?? null, code: error.code ?? null, requestId: error.requestId ?? null };
  // A request under our key still executing (409): nothing was saved for this one.
  if (status === 409) return { kind: "not-sent", reason: `concurrent request under our key (409 ${error.code ?? ""})` };
  switch (error.type) {
    case "StripeConnectionError":
      return { kind: "ambiguous", reason: `no answer from Stripe: ${what}`, evidence };
    case "StripeRateLimitError":
      return { kind: "not-sent", reason: `${error.type} (${status ?? "no status"}): ${error.message}` };
    case "StripeAuthenticationError":
    case "StripePermissionError":
      return { kind: "blocked", reason: `${error.type} (${status ?? "no status"}): ${error.message}` };
    case "StripeIdempotencyError":
      // Our key already ran, with other parameters: what it did is not in this answer.
      return { kind: "ambiguous", reason: `our key was used with other parameters: ${error.message}`, evidence };
    case "StripeInvalidRequestError":
    case "StripeCardError":
      return { kind: "rejected", reason: `${error.code ?? error.type} (${status ?? "no status"}): ${error.message}`, evidence };
    default:
      // StripeAPIError (5xx) and anything else: it may have happened.
      return { kind: "ambiguous", reason: `${error.type} (${status ?? "no status"}): ${error.message}`, evidence };
  }
}
