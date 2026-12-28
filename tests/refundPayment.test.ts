import { beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";

// Giving the customer their money back (F4-2 R6/Q1): a refund is of a PAYMENT
// we own as data — never resolved from the order or by scanning Stripe — and
// one refund per payment, ever.
//
// cm B1 R3-2: the classified sender. Stripe saves an idempotent result once
// the endpoint BEGINS executing (500s included) and saves nothing for an
// error raised before it (validation, an invalid key, rate limiting, a
// concurrent request under the same key) — docs.stripe.com/error-low-level.
// So: an answer with a refund → confirmed; a refusal before execution →
// not-sent; Stripe's definitive "no" → rejected; no answer or a 5xx →
// ambiguous. A refund already made under OUR key (found by the key we stamp
// in its metadata) is confirmed.

const refunds: Array<{ args: any; options: any }> = [];
const state = {
  create: null as null | (() => any),
  list: [] as any[],
  listThrows: false,
  clientThrows: null as null | Error,
};
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => {
    if (state.clientThrows) throw state.clientThrows;
    return {
      refunds: {
        create: async (args: any, options: any) => {
          refunds.push({ args, options });
          if (state.create) return state.create();
          return { id: "re_1", status: "succeeded", amount: 500, currency: "eur" };
        },
        list: async (args: any) => {
          if (state.listThrows) throw new Stripe.errors.StripeConnectionError({ message: "socket hang up", type: "api_error" });
          expect(args).toMatchObject({ payment_intent: expect.any(String) });
          return { data: state.list, has_more: false };
        },
      },
    };
  },
}));

beforeEach(() => {
  refunds.length = 0;
  state.create = null;
  state.list = [];
  state.listThrows = false;
  state.clientThrows = null;
});

const P1 = { id: "11111111-1111-4111-8111-111111111111", paymentIntent: "pi_one" };
const P2 = { id: "22222222-2222-4222-8222-222222222222", paymentIntent: "pi_two" };
const KEY1 = `payment-refund:${P1.id}`;
const raise = (error: Error) => () => {
  throw error;
};

describe("refundPayment", () => {
  it("refunds the payment's intent under the key payment-refund:<payment id>, stamped with that key", async () => {
    const { refundPayment } = await import("@/lib/server/refundPayment");
    expect(await refundPayment(P1)).toEqual({ refunded: true });
    expect(refunds).toEqual([
      {
        args: { payment_intent: "pi_one", metadata: { payment_refund_key: KEY1, payment_id: P1.id } },
        options: { idempotencyKey: KEY1 },
      },
    ]);
  });

  it("a repeat uses the same key (Stripe collapses it); another payment has its own", async () => {
    const { refundPayment } = await import("@/lib/server/refundPayment");
    await refundPayment(P1);
    await refundPayment(P1);
    await refundPayment(P2);
    expect(refunds.map((r) => r.options.idempotencyKey)).toEqual([KEY1, KEY1, `payment-refund:${P2.id}`]);
  });

  it("never throws: a Stripe failure is an error outcome the caller alerts on", async () => {
    state.create = raise(new Stripe.errors.StripeAPIError({ message: "stripe down", statusCode: 500, type: "api_error" }));
    const { refundPayment } = await import("@/lib/server/refundPayment");
    expect(await refundPayment(P1)).toEqual({ refunded: false, reason: "error" });
  });
});

describe("sendPaymentRefund — the classified sender", () => {
  const send = async () => (await import("@/lib/server/refundPayment")).sendPaymentRefund(P1);

  it("a refund in the answer is confirmed, with Stripe's id and status as evidence", async () => {
    expect(await send()).toEqual({
      kind: "confirmed",
      externalId: "re_1",
      evidence: { refund: "re_1", status: "succeeded", amount: 500, currency: "eur" },
    });
  });

  it("a refund Stripe created but failed or cancelled is rejected", async () => {
    state.create = () => ({ id: "re_9", status: "failed", failure_reason: "expired_or_canceled_card" });
    expect(await send()).toMatchObject({ kind: "rejected", reason: expect.stringMatching(/re_9.*failed.*expired_or_canceled_card/) });
  });

  it("a refusal before execution that heals by itself is not-sent: rate limit, a concurrent request under our key", async () => {
    for (const error of [
      new Stripe.errors.StripeRateLimitError({ message: "slow down", statusCode: 429, type: "rate_limit_error" }),
      new Stripe.errors.StripeInvalidRequestError({ message: "in use", statusCode: 409, code: "idempotency_key_in_use", type: "invalid_request_error" }),
    ]) {
      state.create = raise(error);
      expect(await send()).toMatchObject({ kind: "not-sent" });
    }
  });

  it("a refusal before execution that will NOT heal by itself is blocked: invalid key, missing permission", async () => {
    for (const error of [
      new Stripe.errors.StripeAuthenticationError({ message: "bad key", statusCode: 401, type: "authentication_error" }),
      new Stripe.errors.StripePermissionError({ message: "no", statusCode: 403, type: "invalid_request_error" }),
    ]) {
      state.create = raise(error);
      expect(await send()).toMatchObject({ kind: "blocked" });
    }
  });

  it("a client that cannot be built never sent anything, and will not heal by itself: blocked", async () => {
    state.clientThrows = new Error("not-configured:stripe");
    expect(await send()).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/not-configured/) });
    expect(refunds).toEqual([]);
  });

  it("Stripe's definitive no is rejected: invalid request, card error", async () => {
    for (const error of [
      new Stripe.errors.StripeInvalidRequestError({ message: "No such payment_intent", statusCode: 400, code: "resource_missing", type: "invalid_request_error" }),
      new Stripe.errors.StripeCardError({ message: "declined", statusCode: 402, type: "card_error" }),
    ]) {
      state.create = raise(error);
      expect(await send()).toMatchObject({ kind: "rejected" });
    }
  });

  it("no answer, a 5xx, or an error we cannot place is ambiguous", async () => {
    for (const error of [
      new Stripe.errors.StripeConnectionError({ message: "socket hang up", type: "api_error" }),
      new Stripe.errors.StripeAPIError({ message: "boom", statusCode: 500, type: "api_error" }),
      Stripe.errors.StripeError.generate({ message: "?", statusCode: 418, type: "something_new" } as any),
      new Error("ECONNRESET"),
    ]) {
      state.create = raise(error);
      expect(await send()).toMatchObject({ kind: "ambiguous" });
    }
  });

  it("already refunded: a refund under OUR key (its metadata) is confirmed; anyone else's is rejected", async () => {
    state.create = raise(
      new Stripe.errors.StripeInvalidRequestError({ message: "already refunded", statusCode: 400, code: "charge_already_refunded", type: "invalid_request_error" })
    );
    state.list = [{ id: "re_hand", status: "succeeded", metadata: {} }];
    expect(await send()).toMatchObject({ kind: "rejected", reason: expect.stringMatching(/charge_already_refunded/) });
    state.list = [{ id: "re_hand", status: "succeeded", metadata: {} }, { id: "re_ours", status: "succeeded", amount: 500, currency: "eur", metadata: { payment_refund_key: KEY1 } }];
    expect(await send()).toEqual({
      kind: "confirmed",
      externalId: "re_ours",
      evidence: { refund: "re_ours", status: "succeeded", amount: 500, currency: "eur", foundBy: "metadata.payment_refund_key" },
    });
  });

  it("our key reused with other parameters: confirmed if the refund under our key is found, ambiguous if not", async () => {
    state.create = raise(new Stripe.errors.StripeIdempotencyError({ message: "Keys for idempotent requests can only be used with the same parameters", statusCode: 400, type: "idempotency_error" }));
    expect(await send()).toMatchObject({ kind: "ambiguous" });
    state.list = [{ id: "re_ours", status: "pending", metadata: { payment_refund_key: KEY1 } }];
    expect(await send()).toMatchObject({ kind: "confirmed", externalId: "re_ours" });
  });

  // Codex code review 283822e finding 2 / K2: a matching key proves the refund
  // is OURS; only its status says whether it worked. A created refund and a
  // recovered one go through the same classifier.
  it("K2: a recovered refund under our key that failed or was cancelled is rejected, not confirmed", async () => {
    for (const error of [
      new Stripe.errors.StripeIdempotencyError({ message: "same key, other parameters", statusCode: 400, type: "idempotency_error" }),
      new Stripe.errors.StripeInvalidRequestError({ message: "already refunded", statusCode: 400, code: "charge_already_refunded", type: "invalid_request_error" }),
    ]) {
      for (const status of ["failed", "canceled"]) {
        state.create = raise(error);
        state.list = [{ id: "re_failed", status, failure_reason: "lost_or_stolen_card", amount: 500, currency: "eur", metadata: { payment_refund_key: KEY1 } }];
        const out = await send();
        expect(out).toMatchObject({ kind: "rejected", reason: expect.stringMatching(new RegExp(`re_failed.*${status}`)) });
        expect(out).toMatchObject({ evidence: { refund: "re_failed", status, foundBy: "metadata.payment_refund_key" } });
      }
    }
  });

  it("K2: created and recovered refunds share one classifier — pending is confirmed and recorded as pending; a status we cannot place is ambiguous", async () => {
    state.create = () => ({ id: "re_p", status: "pending", amount: 500, currency: "eur" });
    expect(await send()).toEqual({ kind: "confirmed", externalId: "re_p", evidence: { refund: "re_p", status: "pending", amount: 500, currency: "eur" } });
    for (const status of ["requires_action", null, "something_new"]) {
      state.create = () => ({ id: "re_x", status, amount: 500, currency: "eur" });
      expect(await send()).toMatchObject({ kind: "ambiguous", reason: expect.stringMatching(/re_x/) });
      state.create = raise(new Stripe.errors.StripeIdempotencyError({ message: "same key", statusCode: 400, type: "idempotency_error" }));
      state.list = [{ id: "re_x", status, metadata: { payment_refund_key: KEY1 } }];
      expect(await send()).toMatchObject({ kind: "ambiguous", reason: expect.stringMatching(/re_x/) });
    }
  });

  it("a lookup that fails is ambiguous, never a guess", async () => {
    state.create = raise(
      new Stripe.errors.StripeInvalidRequestError({ message: "already refunded", statusCode: 400, code: "charge_already_refunded", type: "invalid_request_error" })
    );
    state.listThrows = true;
    expect(await send()).toMatchObject({ kind: "ambiguous" });
  });
});
