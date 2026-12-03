import { beforeEach, describe, expect, it, vi } from "vitest";

// Giving the customer their money back (F4-2 R6/Q1): a refund is of a PAYMENT
// we own as data — never resolved from the order or by scanning Stripe — and
// one refund per payment, ever.

const refunds: Array<{ args: any; options: any }> = [];
let refundThrows = false;
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    refunds: {
      create: async (args: any, options: any) => {
        if (refundThrows) throw new Error("stripe down");
        refunds.push({ args, options });
        return { id: "re_1" };
      },
    },
  }),
}));

beforeEach(() => {
  refunds.length = 0;
  refundThrows = false;
});

const P1 = { id: "11111111-1111-4111-8111-111111111111", paymentIntent: "pi_one" };
const P2 = { id: "22222222-2222-4222-8222-222222222222", paymentIntent: "pi_two" };

describe("refundPayment", () => {
  it("refunds the payment's intent under the key payment-refund:<payment id>", async () => {
    const { refundPayment } = await import("@/lib/server/refundPayment");
    expect(await refundPayment(P1)).toEqual({ refunded: true });
    expect(refunds).toEqual([{ args: { payment_intent: "pi_one" }, options: { idempotencyKey: `payment-refund:${P1.id}` } }]);
  });

  it("a repeat uses the same key (Stripe collapses it); another payment has its own", async () => {
    const { refundPayment } = await import("@/lib/server/refundPayment");
    await refundPayment(P1);
    await refundPayment(P1);
    await refundPayment(P2);
    expect(refunds.map((r) => r.options.idempotencyKey)).toEqual([
      `payment-refund:${P1.id}`,
      `payment-refund:${P1.id}`,
      `payment-refund:${P2.id}`,
    ]);
  });

  it("never throws: a Stripe failure is an error outcome the caller alerts on", async () => {
    refundThrows = true;
    const { refundPayment } = await import("@/lib/server/refundPayment");
    expect(await refundPayment(P1)).toEqual({ refunded: false, reason: "error" });
  });
});
