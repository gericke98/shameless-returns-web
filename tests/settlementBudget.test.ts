import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { planFor, seedSubmission } from "./support/settlementSeed";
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
});

describe("admission under the Budget", () => {
  it("spent before the first Shopify read: held budget-exhausted, nothing read, nothing written", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)] });
    const { admit } = await import("@/lib/settlement/admission");
    const out = await admit(sys, s.id, [1], budget(0));
    expect(out).toEqual({ ok: false, held: "budget-exhausted" });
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
    await insertAdmission(sys, { submissionId: s.id, rows: [1], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment });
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
    await insertAdmission(sys, { submissionId: s.id, rows: [1, 2], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment });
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
