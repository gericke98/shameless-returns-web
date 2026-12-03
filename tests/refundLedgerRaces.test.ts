import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { transactionsOver, type Statement } from "@/db/transactions";
import type { RefundDispatch } from "@/lib/server/refundPayment";

// cm B1 R3-2: the refund ledger's claim (lib/payments/refundLedger.ts) under
// two real PostgreSQL 16 connections. Two runners — the planner's post-commit
// dispatch and the settlement-recovery sweep, say — BOTH read the obligation
// `undispatched` (a barrier holds each after its read until the other has
// read too), then both try to claim it. The claim is one guarded UPDATE: the
// second waits on the row lock, re-reads it dispatched and matches nothing.
// Exactly one Stripe send per obligation, every round.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/server/opsAlertOutbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/opsAlertOutbox")>()),
  enqueueOpsAlert: async () => true,
  enqueueOpsAlerts: async () => ({ failed: 0 }),
}));

const target: { db: any; transact: (s: any) => Promise<any>; readQuery: (s: any) => Promise<any> } = {
  db: null,
  transact: async () => [],
  readQuery: async () => ({ rows: [] }),
};
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({
  get default() {
    return target.db;
  },
  transact: (s: any) => target.transact(s),
  readQuery: (s: any) => target.readQuery(s),
}))()));

/** The executor's read of one obligation (refundLedger.ts `load`). */
const LOAD = (s: Statement) => s.sql.includes("FROM payment_refunds r") && s.sql.includes("JOIN order_payments p");

/** Hold the first `n` matching reads until all `n` have happened. */
const barrier = { armed: 0, arrived: 0, open: () => {}, opened: Promise.resolve() };
function arm(n: number) {
  barrier.armed = n;
  barrier.arrived = 0;
  barrier.opened = new Promise<void>((r) => (barrier.open = r));
}

describe.skipIf(!pg16Available)("the refund ledger's claim under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

  beforeAll(async () => {
    env = await startPg16();
    const over = transactionsOver(async (statements, mode) => {
      const client = await env.pool.connect();
      try {
        await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED${mode.readOnly ? " READ ONLY" : ""}`);
        const out: any[][] = [];
        for (const s of statements) {
          out.push((await client.query(s.sql, s.params as any[])).rows);
          if (LOAD(s) && barrier.armed > 0) {
            barrier.armed -= 1;
            barrier.arrived += 1;
            if (barrier.armed === 0) barrier.open();
            await barrier.opened;
          }
        }
        await client.query("COMMIT");
        return out;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    });
    target.transact = over.transact;
    target.readQuery = over.readQuery;
    target.db = new Proxy(env.db, {
      get: (db, key) =>
        key === "execute" ? async (statement: any) => ({ rows: (await target.transact([statement]))[0] ?? [] }) : Reflect.get(db, key),
    });
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
  });

  it("two runners that both read it undispatched: one claim, ONE Stripe send per obligation — every round", async () => {
    const { requestRefunds, runPaymentRefund } = await import("@/lib/payments/refundLedger");
    const { systemTarget } = await import("@/lib/server/identity");
    const sys = systemTarget("refund-race-test");
    const sent: string[] = [];
    const send = async (payment: { id: string }, key: string): Promise<RefundDispatch> => {
      sent.push(key);
      await new Promise((r) => setTimeout(r, 20)); // Stripe takes a moment: the loser is mid-claim meanwhile
      return { kind: "confirmed", externalId: `re_${payment.id}`, evidence: {} };
    };
    const ROUNDS = 8;
    for (let round = 0; round < ROUNDS; round += 1) {
      const [{ id }] = await q(
        `INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ('500', $1, 'portal_checkout') RETURNING id`,
        [`pi_race_${round}`]
      );
      const paymentId = String(id);
      await requestRefunds(sys, { orderId: "500", paymentIds: [paymentId], reason: `race:${round}`, requestedBy: "test" });
      arm(2);
      const runs = await Promise.all([runPaymentRefund(sys, paymentId, send), runPaymentRefund(sys, paymentId, send)]);
      expect(barrier.arrived).toBe(2); // both read it undispatched before either claimed
      expect(sent.filter((k) => k === `payment-refund:${paymentId}`)).toHaveLength(1);
      // The winner answers confirmed; the loser answers what it read after losing: in flight, or confirmed.
      expect(runs.map((r) => r.state).sort()[0]).toBe("confirmed");
      for (const r of runs) expect(["dispatched", "confirmed"]).toContain(r.state);
      expect(await q(`SELECT state, external_id FROM payment_refunds WHERE payment_id = $1`, [paymentId])).toEqual([
        { state: "confirmed", external_id: `re_${paymentId}` },
      ]);
    }
    expect(sent).toHaveLength(ROUNDS);
  }, 60_000);
});
