import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { pg16Available, startPg16 } from "./support/pg16";

// The stray command raced between CONNECTIONS on a real PostgreSQL 16 (the
// pattern of tests/settlementHoldsConcurrency.test.ts). Inside the write
// barrier no customer or cron writer runs, but two operators, or an operator
// and an operator hold (resolve-hold --open, the same admission fence), can.
// The losers write nothing, and the batch never lands half.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
let env: Awaited<ReturnType<typeof startPg16>>;
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({
      get default() {
        return env.db;
      },
      transact: (s: any) => env.transact(s),
      readQuery: (s: any) => env.readQuery(s),
    }))()
  )
);

const q = async (sql: string, params: any[] = []) => (await env.pool.query(sql, params)).rows;
const ORDER = "13586298732870";
const ROUNDS = 15;
const DECISION = { by: "santi", evidence: "stray", barrier: "paused and drained" };
const providers = {
  orderReturns: async () => ({ ok: true as const, orderCreatedAt: new Date("2026-11-20T09:00:00Z"), returns: [] }),
  amphoraReturnsSince: async () => ({ ok: true as const, records: [], pages: 1, createdAfter: "2026-11-19T09:00:00" }),
};
const cancel = async () => (await import("@/lib/operator/strayCancellation")).cancelStrays(sys, ORDER, DECISION, { write: true }, providers);

async function seed(strays: number) {
  await q(`INSERT INTO orders (id, order_number) VALUES ($1, '#1')`, [ORDER]);
  const ids: string[] = [];
  for (let po = 1; po <= strays; po += 1) {
    await q(`INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed)
             VALUES ($1, $2, 'li', 'p', 't', 'M', 'v', '50.00', 1, true)`, [po, ORDER]);
    const id = randomUUID();
    await q(
      `INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, accepted_at)
       VALUES ($1, $2, 'accepted', 'refund', 'SELF', 0, 0, 0, 5000, 0, 5000, 0, 0, 5000, 0, now())`,
      [id, ORDER]
    );
    await q(
      `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action, returned_cents,
         replacement_cents, pay_cents, stripe_funded_cents, fulfillment_line_item_id, carried_cents)
       VALUES ($1, $2, 'gid://shopify/LineItem/1', 1, 'DEVOLUCIÓN', 5000, 0, 5000, 0, $3, 5000)`,
      [id, po, `gid://shopify/FulfillmentLineItem/${po}`]
    );
    ids.push(id);
  }
  return ids;
}

describe.skipIf(!pg16Available)("cancel-stray races on PostgreSQL 16", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
  });

  it("two operators cancel the same order's strays at once: one batch lands, whole; the other writes nothing", async () => {
    for (let i = 0; i < ROUNDS; i += 1) {
      await env.reset();
      const ids = await seed(3);
      const outcomes = await Promise.all([cancel(), cancel()]);
      expect(outcomes.filter((o) => o.kind === "cancelled")).toHaveLength(1);
      for (const o of outcomes) expect(["cancelled", "changed-meanwhile", "already-cancelled"]).toContain(o.kind);
      const subs = await q(`SELECT state, admission_seq FROM return_submissions WHERE id = ANY($1::uuid[])`, [ids]);
      expect(subs.map((s) => [s.state, s.admission_seq])).toEqual(ids.map(() => ["cancelled", 1]));
      expect(await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).toEqual(ids.map((id) => ({ dedupe_key: `stray-cancelled:${id}` })).sort((a, b) => a.dedupe_key.localeCompare(b.dedupe_key)));
    }
  }, 60_000);

  it("an operator hold and the cancel race on the admission fence: exactly one wins, never both", async () => {
    const { openHold } = await import("@/lib/settlement/holdResolution");
    const tally = { cancelled: 0, held: 0 };
    for (let i = 0; i < ROUNDS; i += 1) {
      await env.reset();
      const [id] = await seed(1);
      // The hold starts a little later each round, so it lands before the
      // cancel's read, between its read and its write, or after its commit.
      const hold = async () => {
        await new Promise((resolve) => setTimeout(resolve, i % 5));
        return openHold(sys, id, { by: "ops", evidence: "paid by hand" }, { write: true });
      };
      const [c, h] = await Promise.all([cancel(), hold()]);
      const [sub] = await q(`SELECT state FROM return_submissions WHERE id = $1`, [id]);
      const holds = await q(`SELECT id FROM settlement_holds WHERE submission_id = $1`, [id]);
      if (c.kind === "cancelled") {
        tally.cancelled += 1;
        expect(h.ok).toBe(false);
        expect(sub.state).toBe("cancelled");
        expect(holds).toEqual([]);
      } else {
        tally.held += 1;
        expect(["changed-meanwhile", "refused"]).toContain(c.kind);
        expect(h.ok).toBe(true);
        expect(sub.state).toBe("accepted");
        expect(holds).toHaveLength(1);
        expect(await q(`SELECT 1 FROM ops_alerts WHERE dedupe_key LIKE 'stray-cancelled:%'`)).toEqual([]);
      }
    }
    expect(tally.cancelled + tally.held).toBe(ROUNDS);
  }, 60_000);
});
