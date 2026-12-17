import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StockFailure } from "@/lib/stockCoverage";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { planFor, seedSubmission, admissionIdentity } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { configureShopify } from "./support/serviceEnv";
import { Budget, BudgetExhausted } from "@/lib/budget";

// F4-3 R2-9: ONE Budget runs through admission (its Shopify reads and the
// stock read) and every operation dispatch. Each external call asks it first
// — spent: nothing is read, claimed or sent — and gets min(remaining, 10 s)
// as its timeout. Real ledger SQL in PGlite; Shopify mocked at the transport.

configureShopify();
vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    default: env.db,
    transact: (s: any) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

/** A clock the tests move; the transport mock can spend it. */
const clock = vi.hoisted(() => ({ t: 0, spendPerCall: 0 }));
const sent = vi.hoisted(() => [] as Array<{ name: string; timeoutMs: number | undefined }>);
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string, _variables: unknown, timeoutMs?: number) => {
      sent.push({ name: /(?:query|mutation) (\w+)/.exec(query)![1], timeoutMs });
      clock.t += clock.spendPerCall;
      return { kind: "no-answer", error: "timeout" };
    },
  };
});

// The Amphora stock reader (exchange authorization): plenty of everything;
// each read can spend the clock (F6).
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as StockFailure | null, reads: 0 }));
// How much of the clock each stock read spends: the test's own knob, kept off
// the stock world (whose mock refuses unknown fields).
const stockRead = vi.hoisted(() => ({ spend: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => {
  const mod = (await import("./support/amphoraStockMock")).amphoraStockModule(stock);
  return {
    ...mod,
    readAvailable: async (...args: Parameters<typeof mod.readAvailable>) => {
      clock.t += stockRead.spend;
      return mod.readAvailable(...args);
    },
  };
});

const ME = "00000000-0000-4000-8000-0000000000aa";
const budget = (ms: number) => Budget.of(ms, () => clock.t);
const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const count = async (table: string) => Number((await q(`SELECT count(*)::int AS n FROM ${table}`))[0].n);

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  clock.t = 0;
  clock.spendPerCall = 0;
  sent.length = 0;
  stockRead.spend = 0;
  stock.reads = 0;
});

describe("admission under the Budget", () => {
  it("spent before the first Shopify read: held budget-exhausted, nothing read, nothing written", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)] });
    const { admit } = await import("@/lib/settlement/admission");
    const out = await admit(sys, s.id, [1], budget(0));
    expect(out).toMatchObject({ ok: false, refusal: { kind: "budget-exhausted" } });
    expect(sent).toEqual([]);
    expect(await count("settlement_operations")).toBe(0);
    expect(await count("receipt_reservations WHERE source <> 'historical'")).toBe(0);
  });

  it("each admission read gets the budget's share as its timeout", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)] });
    const { admit } = await import("@/lib/settlement/admission");
    await admit(sys, s.id, [1], budget(4_000));
    expect(sent[0]).toEqual({ name: "SettlementAdmissionReturn", timeoutMs: 4_000 });
  });
});

describe("operation dispatch under the Budget", () => {
  async function admitted() {
    const s = await seedSubmission(env.pg, { lines: [line(1)] });
    const plan = planFor(s);
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: s.id, rows: [1], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment });
    return plan.ops[0].id as string;
  }

  it("spent: refused BEFORE the claim — the operation stays pending, nothing sent", async () => {
    const opId = await admitted();
    const { runOutcome } = await import("@/lib/settlement/run");
    await expect(runOutcome(sys, opId, ME, budget(0))).rejects.toBeInstanceOf(BudgetExhausted);
    expect(sent).toEqual([]);
    expect(await q(`SELECT state, attempt FROM settlement_operations WHERE id = $1`, [opId])).toEqual([{ state: "pending", attempt: 0 }]);
  });

  it("the send's timeout is the budget's share (min(remaining, 10 s)); a no-answer leaves the op dispatched for recovery", async () => {
    const opId = await admitted();
    const { runOutcome } = await import("@/lib/settlement/run");
    await runOutcome(sys, opId, ME, budget(3_000));
    expect(sent.map((s) => s.timeoutMs)).toEqual([3_000]);
    expect((await q(`SELECT state FROM settlement_operations WHERE id = $1`, [opId]))[0].state).toBe("dispatched");
  });

  it("one budget across dispatches: once a send spends it, the next operation is never claimed", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1), line(2)] });
    const plan = planFor(s);
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: s.id, rows: [1, 2], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment });
    const runnable = await q(`SELECT count(*)::int AS n FROM settlement_operations WHERE after IS NULL`);
    expect(runnable[0].n).toBeGreaterThan(0);
    // Driven through `runOutcome` the way settleSubmission's loop drives it.
    clock.spendPerCall = 5_000; // the first send spends the whole budget
    const { runOutcome } = await import("@/lib/settlement/run");
    const b = budget(5_000);
    const ids = (await q(`SELECT id FROM settlement_operations WHERE after IS NULL ORDER BY id`)).map((r: any) => r.id);
    await runOutcome(sys, ids[0], ME, b);
    expect(b.exhausted()).toBe(true);
    if (ids[1]) await expect(runOutcome(sys, ids[1], ME, b)).rejects.toBeInstanceOf(BudgetExhausted);
    expect(sent).toHaveLength(1);
  });
});

// Codex whole-branch review (35f2719) finding 6 / fix F6: the exchange's
// stock authorization runs between the claim and the send on the same
// budget; the send's timeout must be computed at the send boundary.
describe("F6 — an exchange send re-asks the budget after its stock authorization", () => {
  async function exchangeAdmitted() {
    const s = await seedSubmission(env.pg, {
      lines: [line(1, { action: "CAMBIO", newVariantId: "gid://shopify/ProductVariant/11", payCents: 0 })],
    });
    const plan = planFor(s);
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: s.id, rows: [1], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment });
    const [op] = await q(`SELECT id FROM settlement_operations WHERE kind = 'exchange_order'`);
    return String(op.id);
  }

  it("Codex repro: 5 000 ms, the covered stock read spends all of it → nothing sent, the claim goes back undispatched", async () => {
    const opId = await exchangeAdmitted();
    stockRead.spend = 5_000;
    const { runOutcome } = await import("@/lib/settlement/run");
    await expect(runOutcome(sys, opId, ME, budget(5_000))).rejects.toBeInstanceOf(BudgetExhausted);
    expect(stock.reads).toBe(1); // authorization ran (and said covered)
    expect(sent).toEqual([]);
    expect(await q(`SELECT state, attempt, owner, dispatched_at FROM settlement_operations WHERE id = $1`, [opId])).toEqual([
      { state: "pending", attempt: 0, owner: null, dispatched_at: null },
    ]);
  });

  it("the stock read spends part of it: the send's timeout is what is left at the send", async () => {
    const opId = await exchangeAdmitted();
    stockRead.spend = 3_000;
    const { runOutcome } = await import("@/lib/settlement/run");
    await runOutcome(sys, opId, ME, budget(5_000));
    expect(sent.map((x) => x.timeoutMs)).toEqual([2_000]);
  });
});
