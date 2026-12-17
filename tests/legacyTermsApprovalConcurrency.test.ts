// W4 races between CONNECTIONS (plan 2026-12-15 rev 4.3 #4/#5/#10), on a real
// local PostgreSQL 16 (PGlite has one connection). Two operators writing the
// same basket, different terms for it, or two baskets drawing on one paid
// Stripe session: the order and session advisory locks serialise them and
// each guarded statement re-checks under its own fresh snapshot, so exactly
// one wins and the other writes nothing.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { pg16Available, startPg16 } from "./support/pg16";
import { configureShopify } from "./support/serviceEnv";
import { fact, factsOf } from "./support/facts";
import type { TermsApprovalArgs, TermsApprovalDeps } from "@/lib/settlement/legacyTermsApproval";

configureShopify();

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
let env: Awaited<ReturnType<typeof startPg16>>;
// A barrier on write transactions: when armed for N parties, each writer's
// transaction waits until all N have finished their reads and reached their
// write — so the writes genuinely overlap after every budget read. Each
// armed transaction is then held open (a sleep after its last statement,
// before COMMIT), so the two guarded statements run while the other's write
// is still uncommitted: only the shared lock can serialise them.
const barrier = vi.hoisted(() => ({ parties: 0, arrived: 0, release: null as null | (() => void), gate: null as null | Promise<void> }));
function armBarrier(parties: number) {
  barrier.parties = parties;
  barrier.arrived = 0;
  barrier.gate = new Promise<void>((r) => (barrier.release = r));
}
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({
      get default() {
        return env.db;
      },
      transact: async (s: any) => {
        if (barrier.parties > 0) {
          barrier.arrived += 1;
          if (barrier.arrived === barrier.parties) {
            barrier.parties = 0;
            barrier.release!();
          }
          await barrier.gate;
          const { sql } = await import("drizzle-orm");
          const out = await env.transact([...s, sql`SELECT pg_sleep(0.3)`]);
          return out.slice(0, -1);
        }
        return env.transact(s);
      },
      readQuery: (s: any) => env.readQuery(s),
    }))()
  )
);
const answers: Record<string, (v: any) => any> = {};
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string, variables: any) => {
      const name = /(?:query|mutation) (\w+)/.exec(query)![1];
      await new Promise((r) => setTimeout(r, 10));
      const answer = answers[name];
      return answer ? { kind: "answer", body: answer(variables) } : { kind: "no-answer", error: "timeout" };
    },
  };
});

const q = async (sql: string, params: any[] = []) => (await env.pool.query(sql, params)).rows;
const ORDER = "100";
const RETURNS = ["gid://shopify/Return/9", "gid://shopify/Return/10"];
const RLI = (id: number) => `gid://shopify/ReturnLineItem/${id}`;
const ROUNDS = 6;

async function seedRow(id: number, ret: string) {
  await q(`INSERT INTO orders (id, order_number, return_method) VALUES ($1, '#100', 'CORREOS') ON CONFLICT DO NOTHING`, [ORDER]);
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
       quantity, changed, action, confirmed, return_id, return_line_item_id, refunded, credit, new_variant_id)
     VALUES ($1, $2, $3, '1', 't', 'M', '11', '50.00', 1, false, 'CAMBIO', true, $4, $5, false, false, '42')`,
    [id, ORDER, String(700 + id), ret, RLI(id)]
  );
}

/** Return R9 holds row 1, R10 row 2. */
function shopifyReturns() {
  answers.SettlementAdmissionReturn = (v: any) => {
    const id = v.id === RETURNS[0] ? 1 : 2;
    return {
      data: {
        return: {
          id: v.id,
          status: "OPEN",
          exchangeLineItems: { nodes: [] },
          returnLineItems: {
            pageInfo: { hasNextPage: false },
            nodes: [{ id: RLI(id), quantity: 1, processedQuantity: 0, fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${id}` } }],
          },
          reverseFulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [] },
          order: { id: `gid://shopify/Order/${ORDER}`, customer: { id: "gid://shopify/Customer/9" }, totalPriceSet: null },
        },
      },
    };
  };
}

const deps: TermsApprovalDeps = {
  variantFacts: async () => factsOf(fact(42, 2)),
  stripeSessions: async () => ({
    ok: true,
    sessions: [{ id: "cs_a", payment_status: "paid", amount_total: 1000, currency: "eur", metadata: { id: ORDER } }],
  }),
  reference: { feeTable: async () => ({}) as any, variantFacts: async () => factsOf() },
};

const args = (row: number, pay: number, funded: number): TermsApprovalArgs => ({
  order: ORDER,
  return: RETURNS[row - 1],
  pay: [`${row}=${pay}`],
  funded: [`${row}=${funded}`],
  stripeSession: ["cs_a"],
  evidence: "stated",
  by: "santi",
});

async function dryDigest(a: TermsApprovalArgs): Promise<string> {
  const { approveLegacyTerms } = await import("@/lib/settlement/legacyTermsApproval");
  const dry = await approveLegacyTerms(sys, a, deps, { write: false });
  if (!dry.ok || dry.kind !== "dry") throw new Error(JSON.stringify(dry));
  return dry.digest;
}
const write = async (a: TermsApprovalArgs, terms: string) =>
  (await import("@/lib/settlement/legacyTermsApproval")).approveLegacyTerms(sys, { ...a, terms }, deps, { write: true });

describe.skipIf(!pg16Available)("W4 races on PostgreSQL 16", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
    shopifyReturns();
    await seedRow(1, RETURNS[0]);
    await seedRow(2, RETURNS[1]);
  });

  it("the identical approval written twice at once → one submission, one set of audit and funding rows", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await env.reset();
      await seedRow(1, RETURNS[0]);
      await seedRow(2, RETURNS[1]);
      const a = args(1, 0, 400);
      const digest = await dryDigest(a);
      const [x, y] = await Promise.all([write(a, digest), write(a, digest)]);
      expect([x, y].filter((o) => o.ok && o.kind === "written")).toHaveLength(1);
      // The loser either saw the winner's approval first (resumed) or lost in the guarded statement.
      for (const o of [x, y]) {
        if (!(o.ok && o.kind === "written")) {
          expect(o.ok ? o.kind : o.reason).toMatch(/^(resumed|legacy-not-recorded)/);
        }
      }
      expect((await q(`SELECT count(*)::int AS n FROM return_submissions`))[0].n).toBe(1);
      expect((await q(`SELECT count(*)::int AS n FROM legacy_terms_approvals`))[0].n).toBe(1);
      expect((await q(`SELECT count(*)::int AS n FROM legacy_terms_funding`))[0].n).toBe(1);
    }
  }, 60_000);

  it("conflicting terms for one basket at once → exactly one is written", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await env.reset();
      await seedRow(1, RETURNS[0]);
      await seedRow(2, RETURNS[1]);
      const a = args(1, 0, 400);
      const b = args(1, 1000, 400);
      const [da, db] = [await dryDigest(a), await dryDigest(b)];
      const outs = await Promise.all([write(a, da), write(b, db)]);
      expect(outs.filter((o) => o.ok)).toHaveLength(1);
      expect((await q(`SELECT count(*)::int AS n FROM return_submissions`))[0].n).toBe(1);
    }
  }, 60_000);

  it("two baskets drawing on one paid session at once, together over its budget → only one is written", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await env.reset();
      await seedRow(1, RETURNS[0]);
      await seedRow(2, RETURNS[1]);
      const a = args(1, 0, 600);
      const b = args(2, 0, 600);
      const [da, db] = [await dryDigest(a), await dryDigest(b)];
      const outs = await Promise.all([write(a, da), write(b, db)]);
      expect(outs.filter((o) => o.ok)).toHaveLength(1);
      expect(outs.filter((o) => !o.ok).map((o) => (o.ok ? "" : o.reason))).toEqual([
        "legacy-not-recorded: rows changed, re-run the dry run",
      ]);
      const [{ used }] = await q(`SELECT COALESCE(sum(funded_cents), 0)::int AS used FROM legacy_terms_funding WHERE stripe_session_id = 'cs_a'`);
      expect(used).toBe(600);
    }
  }, 60_000);
});

describe.skipIf(!pg16Available)("W4 against the other writer of the same session budget (Codex W4 P1-5)", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });

  /** Line 5 of order 100 was replaced by order 777 (a done reconciled exchange record), as fund-replacement-line needs it. */
  async function seedReplacement(): Promise<void> {
    await q(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
         quantity, changed, action, confirmed, return_id, return_line_item_id, refunded, credit, new_variant_id)
       VALUES (5, $1, '705', '1', 't', 'M', '11', '50.00', 1, false, 'CAMBIO', true, 'gid://shopify/Return/11', $2, true, false, '42')`,
      [ORDER, RLI(5)]
    );
    const [{ id: rec }] = await q(
      `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents,
         outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
         stripe_charge_cents, waived_cents, owed_cents, residual_cents)
       VALUES ($1, 'reconciled', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) RETURNING id`,
      [ORDER]
    );
    const check = { orderNumber: "#100", customerGid: "gid://shopify/Customer/9", newVariantGid: "gid://shopify/ProductVariant/42", quantity: 1 };
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state, effect_ref)
       VALUES (gen_random_uuid(), $1, 'exchange_order', $2, '{5}', $3::jsonb, 'done', 'gid://shopify/Order/777')`,
      [rec, `exchange:${rec}`, JSON.stringify({ kind: "reconciliation", check })]
    );
    answers.ReconcileOrderById = () => ({
      data: {
        order: {
          id: "gid://shopify/Order/777",
          name: "#777",
          tags: ["Change", "Order #100"],
          customer: { id: "gid://shopify/Customer/9" },
          lineItems: {
            pageInfo: { hasNextPage: false },
            nodes: [
              { id: "gid://shopify/LineItem/77", quantity: 1, variant: { id: "gid://shopify/ProductVariant/42" }, originalUnitPriceSet: { shopMoney: { amount: "50.00", currencyCode: "EUR" } } },
            ],
          },
        },
      },
    });
  }

  const fund = async (cents: number) => {
    const { fundReplacementLine } = await import("@/lib/settlement/replacementFunding");
    return fundReplacementLine(
      sys,
      { orderId: "777", productsorderId: 5, stripeSessionId: "cs_a", fundedCents: cents, by: "santi", evidence: "x" },
      async () => ({ ok: true as const, session: { id: "cs_a", payment_status: "paid", amount_total: 1000, metadata: { id: ORDER } } }),
      { write: true }
    );
  };

  it("approveLegacyTerms and fundReplacementLine at once, both after their budget reads, together over it → one wins, never > amount_total", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await env.reset();
      await q(`DELETE FROM legacy_replacement_orders`);
      shopifyReturns();
      await seedRow(1, RETURNS[0]);
      await seedReplacement();
      const a = args(1, 0, 600);
      const digest = await dryDigest(a);
      armBarrier(2);
      const [w4, other] = await Promise.all([write(a, digest), fund(600)]);
      expect([w4.ok, other.ok].filter(Boolean)).toHaveLength(1);
      const [{ used }] = await q(
        `SELECT ((SELECT COALESCE(sum(funded_cents), 0) FROM legacy_terms_funding WHERE stripe_session_id = 'cs_a')
               + (SELECT COALESCE(sum(funded_cents), 0) FROM replacement_funding_decisions WHERE stripe_session_id = 'cs_a'))::int AS used`
      );
      expect(used).toBe(600);
      if (!w4.ok) expect(w4.reason).toBe("legacy-not-recorded: rows changed, re-run the dry run");
      if (!other.ok) expect(other.reason).toBe("not written: the line was funded, or the session's budget used, meanwhile");
    }
  }, 60_000);

  it("within the budget together, both are written", async () => {
    await env.reset();
    await q(`DELETE FROM legacy_replacement_orders`);
    shopifyReturns();
    await seedRow(1, RETURNS[0]);
    await seedReplacement();
    const a = args(1, 0, 600);
    const digest = await dryDigest(a);
    armBarrier(2);
    const [w4, other] = await Promise.all([write(a, digest), fund(400)]);
    expect(w4).toMatchObject({ ok: true, kind: "written" });
    expect(other).toMatchObject({ ok: true, written: true });
  }, 60_000);

  it("the same basket, different terms, both past every read at once → exactly one submission", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await env.reset();
      shopifyReturns();
      await seedRow(1, RETURNS[0]);
      const a = args(1, 0, 400);
      const b = args(1, 1000, 300);
      const [da, db] = [await dryDigest(a), await dryDigest(b)];
      armBarrier(2);
      const outs = await Promise.all([write(a, da), write(b, db)]);
      expect(outs.filter((o) => o.ok)).toHaveLength(1);
      expect(outs.filter((o) => !o.ok).map((o) => (o.ok ? "" : o.reason))).toEqual(["legacy-not-recorded: rows changed, re-run the dry run"]);
      expect((await q(`SELECT count(*)::int AS n FROM return_submissions`))[0].n).toBe(1);
      expect((await q(`SELECT count(*)::int AS n FROM legacy_terms_approvals`))[0].n).toBe(1);
    }
  }, 60_000);
});
