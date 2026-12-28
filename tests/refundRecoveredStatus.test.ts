import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import { settlementDatabase } from "./support/settlementDb";
import { bindPaidSubmission, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { sys } from "./support/verified";

// Codex code review 283822e, finding 2 / K2 (cm-plan, binding): the REAL
// ledger with the REAL classified sender; only Stripe's client is faked.
// Stripe raises an idempotency error, and the refund it lists under our key
// has FAILED. Our key proves it is ours; its status says it did not work:
// the debt stays (rejected) and the rejected-refund alert is raised.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

const fake = { listed: [] as any[], creates: 0 };
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    refunds: {
      create: async () => {
        fake.creates += 1;
        throw new Stripe.errors.StripeIdempotencyError({ message: "Keys for idempotent requests can only be used with the same parameters", statusCode: 400, type: "idempotency_error" });
      },
      list: async () => ({ data: fake.listed, has_more: false }),
    },
  }),
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  fake.listed = [];
  fake.creates = 0;
});

describe("K2: a recovered refund is classified by its status, not by its key alone", () => {
  for (const status of ["failed", "canceled"]) {
    it(`our key's refund is ${status}: the ledger records rejected, raises the rejected-refund alert, and never says refunded`, async () => {
      const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
      await bindPaidSubmission(env.pg, s.id, 500, "pi_k2");
      const [{ payment_id }] = await q(`SELECT payment_id FROM return_submissions WHERE id = $1`, [s.id]);
      const paymentId = String(payment_id);
      fake.listed = [{ id: "re_failed", status, failure_reason: "lost_or_stolen_card", amount: 500, currency: "eur", metadata: { payment_refund_key: `payment-refund:${paymentId}` } }];
      const { requestRefunds, runPaymentRefund, recoverPaymentRefunds } = await import("@/lib/payments/refundLedger");
      await requestRefunds(sys, { orderId: "100", paymentIds: [paymentId], reason: "cancellation:k2", requestedBy: "test" });

      const run = await runPaymentRefund(sys, paymentId);
      expect(run).toMatchObject({ state: "rejected", refunded: false });
      const [r] = await q(`SELECT state, external_id FROM payment_refunds WHERE payment_id = $1`, [paymentId]);
      expect(r.state).toBe("rejected");
      expect(r.state).not.toBe("confirmed");
      expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((a) => a.dedupe_key)).toEqual([`payment-refund-rejected:${paymentId}`]);
      // A rejected refund is never re-sent by recovery.
      await recoverPaymentRefunds(sys, { deadline: Date.now() + 60_000 });
      expect(fake.creates).toBe(1);
    });
  }
});
