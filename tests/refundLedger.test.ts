import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "./support/settlementDb";
import { settlementDatabase } from "./support/settlementDb";
import { bindPaidSubmission, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { sys } from "./support/verified";
import type { RefundDispatch } from "@/lib/server/refundPayment";
import { cancelRecoveryForTests } from "./support/cancelRecovery";

// Change-method B1, R3-2 (plan rev 3): the refund ledger (drizzle/0024
// `payment_refunds`) is owned by the PAYMENT. Planners insert; the executor
// claims, sends with key `payment-refund:<payment id>` and records under the
// effect engine's fence/unknown rules; `settlement-recovery` runs whatever
// nobody is running — whatever became of the submission that asked.
// Real SQL in PGlite; Stripe is the injected sender.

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

// Production's sender, for the paths that use the default (recoverSettlements): the same fake Stripe.
vi.mock("@/lib/server/refundPayment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/refundPayment")>()),
  sendPaymentRefund: (payment: { id: string; paymentIntent: string }) => send(payment, `payment-refund:${payment.id}`),
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ledger = () => import("@/lib/payments/refundLedger");
const FAR = () => Date.now() + 60_000;

const stripe = { sent: [] as string[], answers: [] as RefundDispatch[] };
const send = async (payment: { id: string; paymentIntent: string }, key: string): Promise<RefundDispatch> => {
  stripe.sent.push(`${key}|${payment.paymentIntent}`);
  return stripe.answers.shift() ?? { kind: "confirmed", externalId: `re_${stripe.sent.length}`, evidence: { status: "succeeded" } };
};

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  stripe.sent.length = 0;
  stripe.answers.length = 0;
});

/** A paid accepted submission of order 100; its payment id. */
async function paid(intent = "pi_1", lineNo = 1) {
  const s = await seedSubmission(env.pg, { lines: [line(lineNo)], parcel: { received: "none" } });
  await bindPaidSubmission(env.pg, s.id, 500, intent);
  const [{ payment_id }] = await q(`SELECT payment_id FROM return_submissions WHERE id = $1`, [s.id]);
  return { sub: s, paymentId: String(payment_id) };
}
const request = async (paymentId: string, reason = "cancellation:x") =>
  (await ledger()).requestRefunds(sys, { orderId: "100", paymentIds: [paymentId], reason, requestedBy: "test" });
const row = async (paymentId: string) =>
  (await q(`SELECT state, external_id, last_error, resolution FROM payment_refunds WHERE payment_id = $1`, [paymentId]))[0];
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((a) => a.dedupe_key);

describe("drizzle/0024: the ledger's own invariants", () => {
  it("one row per payment, a payment of its order only, and every state has its evidence", async () => {
    const { paymentId } = await paid();
    await request(paymentId);
    await request(paymentId, "registration-cancel:y");
    expect(await q(`SELECT reason, state FROM payment_refunds`)).toEqual([{ reason: "cancellation:x", state: "undispatched" }]);
    await expect((await ledger()).requestRefunds(sys, { orderId: "999", paymentIds: [paymentId], reason: "r", requestedBy: "t" })).rejects.toThrow(/refund-obligation-refused/);
    await expect(q(`UPDATE payment_refunds SET state = 'dispatched'`)).rejects.toThrow(/payment_refunds_dispatch_check/);
    await expect(q(`UPDATE payment_refunds SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now()`)).rejects.toThrow(/payment_refunds_outcome_check/);
    await expect(q(`UPDATE payment_refunds SET state = 'resolved', claim_token = gen_random_uuid(), dispatched_at = now(), outcome_at = now()`)).rejects.toThrow(/payment_refunds_resolution_check/);
    await expect(q(`UPDATE payment_refunds SET state = 'sent', claim_token = gen_random_uuid(), dispatched_at = now(), outcome_at = now()`)).rejects.toThrow(/payment_refunds_state_check/);
  });
});

describe("drizzle/0024: applied by hand, after 0023", () => {
  it("is in the chain right after 0023, and applying it again is harmless", async () => {
    const at = MIGRATIONS.indexOf("drizzle/0024_payment_refunds.sql");
    expect(MIGRATIONS.slice(at - 1, at + 1)).toEqual(["drizzle/0023_submission_payments.sql", "drizzle/0024_payment_refunds.sql"]);
    const { paymentId } = await paid();
    await request(paymentId);
    await env.pg.exec(readFileSync("drizzle/0024_payment_refunds.sql", "utf8"));
    expect(await q(`SELECT payment_id, state FROM payment_refunds`)).toEqual([{ payment_id: paymentId, state: "undispatched" }]);
  });
});

describe("the executor", () => {
  it("sends ONCE, keyed payment-refund:<payment id>, however often it is asked and run", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund } = await ledger();
    await request(paymentId);
    expect(await runPaymentRefund(sys, paymentId, send)).toEqual({ paymentId, state: "confirmed", refunded: true, detail: null });
    await request(paymentId);
    expect((await runPaymentRefund(sys, paymentId, send)).state).toBe("confirmed");
    expect(stripe.sent).toEqual([`payment-refund:${paymentId}|pi_1`]);
    expect((await row(paymentId)).external_id).toBe("re_1");
  });

  it("two runners at once: one claim, one send", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund } = await ledger();
    await request(paymentId);
    const runs = await Promise.all([runPaymentRefund(sys, paymentId, send), runPaymentRefund(sys, paymentId, send)]);
    expect(stripe.sent).toHaveLength(1);
    // The loser answers what it read: in flight, or already confirmed.
    for (const r of runs) expect(["dispatched", "confirmed"]).toContain(r.state);
    expect((await row(paymentId)).state).toBe("confirmed");
  });

  it("an ambiguous answer is unknown with an alert, never re-sent by recovery; a human resolves it", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund, recoverPaymentRefunds, resolvePaymentRefund } = await ledger();
    await request(paymentId);
    stripe.answers.push({ kind: "ambiguous", reason: "socket hang up" });
    expect(await runPaymentRefund(sys, paymentId, send)).toMatchObject({ state: "unknown", refunded: false });
    expect(await alerts()).toEqual([`payment-refund-unknown:${paymentId}`]);
    await recoverPaymentRefunds(sys, { deadline: FAR() }, send);
    expect(stripe.sent).toHaveLength(1);
    expect(await resolvePaymentRefund(sys, { paymentId, verdict: "redispatch", by: "ops", evidence: "x" }, { write: true })).toMatch(/inside its send fence/);
    expect(await resolvePaymentRefund(sys, { paymentId, verdict: "confirmed", externalId: "re_seen", by: "ops", evidence: "Stripe shows it" }, { write: true })).toMatch(/^recorded confirmed/);
    expect(await runPaymentRefund(sys, paymentId, send)).toMatchObject({ state: "resolved", refunded: true });
    expect(stripe.sent).toHaveLength(1);
  });

  it("a throw from the sender is ambiguous too (the request had left)", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund } = await ledger();
    await request(paymentId);
    const r = await runPaymentRefund(sys, paymentId, async () => {
      throw new Error("boom");
    });
    expect(r).toMatchObject({ state: "unknown", detail: expect.stringMatching(/boom/) });
  });

  it("provably not sent goes back to undispatched, and the next recovery sends it", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund, recoverPaymentRefunds } = await ledger();
    await request(paymentId);
    stripe.answers.push({ kind: "not-sent", reason: "rate limited" });
    expect(await runPaymentRefund(sys, paymentId, send)).toMatchObject({ state: "undispatched", detail: "not-sent: rate limited" });
    const recovered = await recoverPaymentRefunds(sys, { deadline: FAR() }, send);
    expect(recovered.runs).toEqual([{ paymentId, state: "confirmed", refunded: true, detail: null }]);
    expect(stripe.sent).toHaveLength(2);
  });

  it("blocked (a key or permission problem): stays undispatched with its error and ONE alert however often it runs; once fixed, sent once", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund, recoverPaymentRefunds } = await ledger();
    await request(paymentId);
    const blocked = { kind: "blocked", reason: "StripeAuthenticationError (401): bad key" } as const;
    stripe.answers.push(blocked, blocked);
    const waiting = { paymentId, state: "undispatched", refunded: false, detail: "blocked: StripeAuthenticationError (401): bad key" };
    expect(await runPaymentRefund(sys, paymentId, send)).toEqual(waiting);
    expect((await recoverPaymentRefunds(sys, { deadline: FAR() }, send)).runs).toEqual([waiting]);
    expect(await alerts()).toEqual([`payment-refund-blocked:${paymentId}`]);
    // The key is fixed: the next sweep sends it, once.
    expect((await recoverPaymentRefunds(sys, { deadline: FAR() }, send)).runs).toEqual([{ paymentId, state: "confirmed", refunded: true, detail: null }]);
    expect((await recoverPaymentRefunds(sys, { deadline: FAR() }, send)).runs).toEqual([]);
    expect(stripe.sent).toHaveLength(3); // two attempts Stripe refused before executing, one refund
    expect(await alerts()).toEqual([`payment-refund-blocked:${paymentId}`]);
  });

  it("Stripe's refusal is rejected with an alert, never re-sent; a refund made by hand is recorded confirmed", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund, recoverPaymentRefunds, resolvePaymentRefund } = await ledger();
    await request(paymentId);
    stripe.answers.push({ kind: "rejected", reason: "charge_already_refunded" });
    expect(await runPaymentRefund(sys, paymentId, send)).toMatchObject({ state: "rejected", refunded: false });
    expect(await alerts()).toEqual([`payment-refund-rejected:${paymentId}`]);
    await recoverPaymentRefunds(sys, { deadline: FAR() }, send);
    expect(stripe.sent).toHaveLength(1);
    expect(await resolvePaymentRefund(sys, { paymentId, verdict: "confirmed", externalId: "re_hand", by: "ops", evidence: "refunded by hand" }, { write: true })).toMatch(/^recorded/);
    expect(await row(paymentId)).toMatchObject({ state: "resolved", resolution: "confirmed", external_id: "re_hand" });
  });

  it("a dispatch with no outcome: left to its sender inside the fence, unknown past it — never sent again", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund, recoverPaymentRefunds } = await ledger();
    await request(paymentId);
    await q(`UPDATE payment_refunds SET state = 'dispatched', claim_token = gen_random_uuid(), dispatched_at = now()`);
    expect((await runPaymentRefund(sys, paymentId, send)).state).toBe("dispatched");
    expect((await recoverPaymentRefunds(sys, { deadline: FAR() }, send)).runs).toEqual([]);
    await q(`UPDATE payment_refunds SET dispatched_at = now() - interval '2 hours'`);
    expect((await recoverPaymentRefunds(sys, { deadline: FAR() }, send)).runs).toEqual([
      { paymentId, state: "unknown", refunded: false, detail: "no outcome recorded before the send fence" },
    ]);
    expect(stripe.sent).toEqual([]);
    expect(await alerts()).toEqual([`payment-refund-unknown:${paymentId}`]);
  });

  it("a late sender's truth clears its own unknown; an operator's decision is never overwritten", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund, resolvePaymentRefund } = await ledger();
    await request(paymentId);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = runPaymentRefund(sys, paymentId, async (p, key) => {
      await gate;
      return send(p, key);
    });
    // While it is in flight, the row is pushed past its fence and marked unknown.
    await new Promise((r) => setTimeout(r, 20));
    await q(`UPDATE payment_refunds SET dispatched_at = now() - interval '2 hours'`);
    expect((await runPaymentRefund(sys, paymentId, send)).state).toBe("unknown");
    release();
    expect((await slow).state).toBe("confirmed");

    const other = await paid("pi_2", 2);
    await q(`DELETE FROM ops_alerts`);
    await request(other.paymentId);
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => (release2 = r));
    const slow2 = runPaymentRefund(sys, other.paymentId, async (p, key) => {
      await gate2;
      return send(p, key);
    });
    await new Promise((r) => setTimeout(r, 20));
    await q(`UPDATE payment_refunds SET state = 'unknown', outcome_at = now() WHERE payment_id = $1`, [other.paymentId]);
    expect(await resolvePaymentRefund(sys, { paymentId: other.paymentId, verdict: "rejected", by: "ops", evidence: "none in Stripe" }, { write: true })).toMatch(/^recorded/);
    release2();
    expect(await slow2).toMatchObject({ state: "resolved", refunded: false });
  });
});

describe("dispatchPaymentRefunds", () => {
  it("never throws: a run whose write fails is not-run, described by describeError — never the query's bound params", async () => {
    const { paymentId } = await paid();
    const { dispatchPaymentRefunds } = await ledger();
    await request(paymentId);
    await env.pg.exec(`
      CREATE FUNCTION refund_claim_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'claim refused by test'; END $$;
      CREATE TRIGGER refund_claim_fails BEFORE UPDATE ON payment_refunds FOR EACH ROW EXECUTE FUNCTION refund_claim_fails();`);
    try {
      const [r] = await dispatchPaymentRefunds(sys, [paymentId], send);
      expect(r).toMatchObject({ paymentId, state: "not-run", refunded: false, detail: expect.stringMatching(/^not dispatched: .*claim refused by test/) });
      // drizzle's own message lists every bound value of the failed query; describeError never does.
      expect(r.detail).not.toMatch(/params:/);
      expect(stripe.sent).toEqual([]);
    } finally {
      await env.pg.exec(`DROP TRIGGER refund_claim_fails ON payment_refunds; DROP FUNCTION refund_claim_fails();`);
    }
  });
});

describe("resolve-payment-refund: a human's decision, with evidence", () => {
  it("refuses without who and what was seen, writes nothing on a dry run, and a redispatch past the fence is sent once by recovery", async () => {
    const { paymentId } = await paid();
    const { runPaymentRefund, recoverPaymentRefunds, resolvePaymentRefund } = await ledger();
    await request(paymentId);
    stripe.answers.push({ kind: "ambiguous", reason: "socket hang up" });
    await runPaymentRefund(sys, paymentId, send);
    const decide = (verdict: "confirmed" | "rejected" | "redispatch", by: string, evidence: string, write = true) =>
      resolvePaymentRefund(sys, { paymentId, verdict, externalId: verdict === "confirmed" ? "re_x" : null, by, evidence }, { write });
    expect(await decide("redispatch", "", "proof")).toMatch(/^refused: --by/);
    expect(await decide("redispatch", "ops", " ")).toMatch(/^refused: --evidence/);
    expect(await resolvePaymentRefund(sys, { paymentId, verdict: "confirmed", by: "ops", evidence: "x" }, { write: true })).toMatch(/names the Stripe refund id/);
    await q(`UPDATE payment_refunds SET dispatched_at = now() - interval '2 hours'`);
    expect(await decide("redispatch", "ops", "Stripe dashboard: no request with this key", false)).toMatch(/^would record redispatch/);
    expect((await row(paymentId)).state).toBe("unknown");
    expect(await decide("redispatch", "ops", "Stripe dashboard: no request with this key")).toMatch(/^recorded redispatch/);
    expect((await recoverPaymentRefunds(sys, { deadline: FAR() }, send)).runs).toEqual([{ paymentId, state: "confirmed", refunded: true, detail: null }]);
    expect(stripe.sent).toHaveLength(2);
    const [{ outcome }] = await q(`SELECT outcome FROM payment_refunds WHERE payment_id = $1`, [paymentId]);
    // The operator's decision stays on record beside what Stripe said.
    expect(outcome).toMatchObject({ stripe: { status: "succeeded" }, operator: { verdict: "redispatch", by: "ops" } });
    expect(await decide("rejected", "ops", "late")).toMatch(/^refused: .* is confirmed, not unknown/);
  });
});

describe("R3-2: owned by the payment, recovered whatever became of the submission", () => {
  it("the submission was cancelled before the top-up's refund was sent; a crash before dispatch → recovery refunds once", async () => {
    const { sub, paymentId: original } = await paid();
    // The cancellation finished (its own refund done) …
    await request(original, `cancellation:${sub.id}`);
    await (await ledger()).runPaymentRefund(sys, original, send);
    await q(`UPDATE return_submissions SET state = 'cancelled', holder = NULL WHERE id = $1`, [sub.id]);
    // … then a top-up payment arrived and its refund was owed (B2's paid-but-refused path; a test-only write here),
    // and the process died before sending it.
    const [{ id: topUp }] = await q(`INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ('100', 'pi_topup', 'portal_checkout') RETURNING id`);
    await request(String(topUp), "method-change:test");
    const { recoverPaymentRefunds } = await ledger();
    expect((await recoverPaymentRefunds(sys, { deadline: FAR() }, send)).runs).toEqual([
      { paymentId: String(topUp), state: "confirmed", refunded: true, detail: null },
    ]);
    expect((await recoverPaymentRefunds(sys, { deadline: FAR() }, send)).runs).toEqual([]);
    expect(stripe.sent).toEqual([`payment-refund:${original}|pi_1`, `payment-refund:${topUp}|pi_topup`]);
  });

  it("the settlement-recovery cron's sweep (recoverSettlements) runs every open obligation, once", async () => {
    const { paymentId } = await paid();
    await request(paymentId);
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const report = await recoverSettlements(sys, { deadline: FAR(), cancellation: cancelRecoveryForTests() });
    expect(report.paymentRefunds).toEqual([{ paymentId, state: "confirmed", refunded: true, detail: null }]);
    expect((await recoverSettlements(sys, { deadline: FAR(), cancellation: cancelRecoveryForTests() })).paymentRefunds).toEqual([]);
    expect(stripe.sent).toEqual([`payment-refund:${paymentId}|pi_1`]);
  });

  it("recovery stops starting new sends at its deadline", async () => {
    const { paymentId } = await paid();
    await request(paymentId);
    expect(await (await ledger()).recoverPaymentRefunds(sys, { deadline: Date.now() - 1 }, send)).toEqual({ runs: [], budgetExhausted: true });
    expect(stripe.sent).toEqual([]);
  });
});
