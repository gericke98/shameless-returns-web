import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys, vsub } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { planFor, seedSubmission, admissionIdentity } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { giftCardObject, orderObject, returnObject } from "./support/shopifyEvidence";
import type { SubmissionLineRow } from "@/lib/settlement/ledger";
import { configureShopify } from "./support/serviceEnv";
import { cancelRecoveryForTests } from "./support/cancelRecovery";

// Settlement refuses before the claim without Shopify keys (F2a).
configureShopify();

// FX: Amphora authorizes the replacement (§#4 (d), A1), holds stop a
// submission on the admission fence (§#7), a rejected exchange is held, not
// re-sent (§#4), old shapes are refused (A3), and an operator takes a hold
// before settling it by hand (A2). Real ledger SQL in PGlite; Shopify mocked at
// the transport, Amphora at the stock reader's module boundary.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()));

const answers: Record<string, (variables: any) => any> = {};
const sent: Array<{ name: string; variables: any }> = [];
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string, variables: any) => {
      const name = /(?:query|mutation) (\w+)/.exec(query)![1];
      sent.push({ name, variables });
      const answer = answers[name];
      return answer ? { kind: "answer", body: answer(variables) } : { kind: "no-answer", error: "timeout" };
    },
  };
});
const digest = vi.hoisted(() => [] as Array<{ dedupeKey: string; subject: string; body: string }>);
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlerts: async (alerts: any[]) => {
    digest.push(...alerts);
    return { failed: 0 };
  },
}));
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as import("@/lib/stockCoverage").StockFailure | null, reads: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const ledger = () => import("@/lib/settlement/ledger");
const run = async (id: string) => (await import("@/lib/settlement/run")).run(sys, id);
const admit = async (id: string, lines: number[]) => (await import("@/lib/settlement/admission")).admit(sys, id, lines);
const resolve = async (holdId: string, verb: "take" | "done" | "release", over: { by?: string; evidence?: string } = {}) =>
  (await import("@/lib/settlement/holdResolution")).resolveHold(
    sys,
    holdId,
    { verb, by: over.by ?? "santi", evidence: over.evidence ?? "checked" },
    { write: true }
  );

const V = "gid://shopify/ProductVariant/11";
const exchangeLine = (po = 1, over: Partial<SubmissionLineRow> = {}) =>
  line(po, { action: "CAMBIO", newVariantId: V, payCents: 0, ...over });

/** What Shopify says about the return the seeded rows sit on (OPEN, unprocessed). */
function shopifyReturn(lines: SubmissionLineRow[], orderId = "100") {
  answers.SettlementAdmissionReturn = () => ({
    data: {
      return: {
        id: "gid://shopify/Return/1",
        status: "OPEN",
        exchangeLineItems: { nodes: [] },
        returnLineItems: {
          pageInfo: { hasNextPage: false },
          nodes: lines.map((l) => ({
            id: l.returnLineItemId,
            quantity: l.quantity,
            processedQuantity: 0,
            fulfillmentLineItem: { id: l.fulfillmentLineItemId },
          })),
        },
        reverseFulfillmentOrders: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              lineItems: {
                pageInfo: { hasNextPage: false },
                nodes: lines.map((l) => ({
                  id: `gid://shopify/ReverseFulfillmentOrderLineItem/${l.productsorderId}`,
                  totalQuantity: l.quantity,
                  fulfillmentLineItem: { id: l.fulfillmentLineItemId },
                })),
              },
            },
          ],
        },
        order: { id: `gid://shopify/Order/${orderId}`, customer: { id: "gid://shopify/Customer/9" }, totalPriceSet: null },
      },
    },
  });
}

/** An accepted submission of order `orderId` with an exchange (and a refund sibling), ready to admit. */
async function seeded(opts: { orderId?: string; lines?: SubmissionLineRow[]; tender?: "refund" | "credit" } = {}) {
  const lines = opts.lines ?? [exchangeLine(1), line(2)];
  const s = await seedSubmission(env.pg, { orderId: opts.orderId, lines, tender: opts.tender });
  await q(
    `UPDATE orders SET shipping_name='Ana', shipping_address1='Calle 1', shipping_zip='28001', shipping_city='Madrid',
       shipping_province='Madrid', shipping_country='Spain', shipping_phone='600000000', email='c@example.com'
     WHERE id=$1`,
    [s.orderId]
  );
  shopifyReturn(lines, s.orderId);
  return s;
}

/** Admit directly through the ledger (stock is not consulted): the shape an op had when admitted. */
async function admittedDirectly(s: Awaited<ReturnType<typeof seeded>>, mutate?: (ops: any[]) => void) {
  const plan = planFor(s);
  mutate?.(plan.ops);
  const { insertAdmission } = await ledger();
  await insertAdmission(sys, { ...admissionIdentity(), submissionId: s.id, rows: s.lines.map((l: any) => l.productsorderId), seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment });
  return plan.ops as any[];
}

const holds = (submissionId: string) =>
  q(`SELECT id, cause, exchange_operation_id, detail, taken_by, resolution FROM settlement_holds WHERE submission_id=$1 ORDER BY created_at`, [submissionId]);
const alerts = () => q(`SELECT dedupe_key, subject, body FROM ops_alerts ORDER BY dedupe_key`);
const ops = (submissionId: string) => q(`SELECT id, kind, state, attempt, owner, after FROM settlement_operations WHERE submission_id=$1`, [submissionId]);
const seqOf = async (submissionId: string) => Number((await q(`SELECT admission_seq FROM return_submissions WHERE id=$1`, [submissionId]))[0].admission_seq);
const sends = (name: string) => sent.filter((s) => s.name === name);

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  for (const k of Object.keys(answers)) delete answers[k];
  sent.length = 0;
  digest.length = 0;
  (await import("./support/amphoraStockMock")).resetStock(stock);
});

// F4-4a §4 (Codex: the old parcelReceipt test handed insertAdmission the
// expanded rows itself). Through admit(): asking for the refund row alone
// expands to the exchange it travels with, and that row's missing unit
// refuses the WHOLE unit.
describe("receipt over the expanded admission unit, through admit()", () => {
  it("requested: the refund row (received); expanded: the exchange row (not received) → refused, nothing admitted", async () => {
    const lines = [exchangeLine(1), line(2)];
    const s = await seedSubmission(env.pg, { lines, parcel: { received: { 1: 0, 2: 1 } } });
    await q(
      `UPDATE orders SET shipping_name='Ana', shipping_address1='Calle 1', shipping_zip='28001', shipping_city='Madrid',
         shipping_province='Madrid', shipping_country='Spain', shipping_phone='600000000', email='c@example.com'
       WHERE id=$1`,
      [s.orderId]
    );
    shopifyReturn(lines, s.orderId);
    const out = await admit(s.id, [2]);
    expect(out).toMatchObject({ ok: false, refusal: { kind: "receipt", outcome: "short", registrationId: s.registrationId, sku: "SKU-1", productsorderId: 1 } });
    expect(await ops(s.id)).toEqual([]);
    expect(await q(`SELECT count(*)::int AS n FROM receipt_reservations`)).toEqual([{ n: 0 }]);
  });
});

describe("admission reads Amphora before planning the replacement (§#4 (d))", () => {
  it("covered → admitted; the exchange obeys policy and gates every other op", async () => {
    const s = await seeded();
    expect(await admit(s.id, [2])).toMatchObject({ ok: true });
    expect(stock.reads).toBe(1);
    const rows = await ops(s.id);
    const exchange = rows.find((o) => o.kind === "exchange_order")!;
    expect(exchange.after).toBeNull();
    expect(rows.filter((o) => o.kind !== "exchange_order").every((o) => o.after === exchange.id)).toBe(true);
    expect(await holds(s.id)).toEqual([]);
  });

  it("short → one hold and one alert row, zero operations, the fence moved", async () => {
    const s = await seeded();
    stock.available[V] = 0;
    const out = await admit(s.id, [1]);
    expect(out).toMatchObject({ ok: false, refusal: { kind: "stock-short" } });
    const [hold] = await holds(s.id);
    expect((out as any).refusal).toEqual({ kind: "stock-short", holdId: hold.id });
    expect(hold).toMatchObject({ cause: "stock-short", detail: { short: [{ sku: V, need: 1, available: 0, earlier: 0 }] } });
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    expect(rows[0].dedupe_key).toBe(`settlement-held:${hold.id}`);
    expect(rows[0].subject).toContain("#100");
    expect(rows[0].body).toContain(`--hold ${hold.id} --release`);
    expect(await ops(s.id)).toEqual([]);
    expect(await seqOf(s.id)).toBe(1);
  });

  it("unreadable → held for this run only: no hold, no alert, no operation", async () => {
    const s = await seeded();
    stock.failure = { kind: "amphora-http", status: 503 };
    expect(await admit(s.id, [1])).toMatchObject({ ok: false, refusal: { kind: "stock-unreadable", failure: { kind: "amphora-http", status: 503 } } });
    expect(await holds(s.id)).toEqual([]);
    expect(await alerts()).toEqual([]);
    expect(await ops(s.id)).toEqual([]);
  });

  it("a blocking hold → held before anything is read", async () => {
    const s = await seeded();
    stock.available[V] = 0;
    await admit(s.id, [1]);
    const [hold] = await holds(s.id);
    stock.available[V] = 5;
    stock.reads = 0;
    expect(await admit(s.id, [1])).toMatchObject({ ok: false, refusal: { kind: "settlement-hold", holdId: hold.id, cause: "stock-short", resolution: null } });
    expect(stock.reads).toBe(0);
    expect(await ops(s.id)).toEqual([]);
  });

  it("D2: an earlier-accepted promise counts against a later one; equal stamps count both ways", async () => {
    const first = await seeded({ orderId: "100", lines: [exchangeLine(1)] });
    const later = await seeded({ orderId: "200", lines: [exchangeLine(2)] });
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T10:00:00Z' WHERE id=$1`, [first.id]);
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T11:00:00Z' WHERE id=$1`, [later.id]);
    stock.available[V] = 1;
    // The later one sees the earlier one's open line; the earlier one does not see the later.
    expect(await admit(later.id, [2])).toMatchObject({ ok: false, refusal: { kind: "stock-short" } });
    expect((await holds(later.id))[0].detail.short).toEqual([{ sku: V, need: 1, available: 1, earlier: 1 }]);
    shopifyReturn([exchangeLine(1)], "100");
    expect(await admit(first.id, [1])).toMatchObject({ ok: true });

    // Same stamp: each counts the other — neither may take the last unit.
    await env.reset();
    const a = await seeded({ orderId: "300", lines: [exchangeLine(3)] });
    const b = await seeded({ orderId: "400", lines: [exchangeLine(4)] });
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T10:00:00Z'`);
    shopifyReturn([exchangeLine(3)], "300");
    expect(await admit(a.id, [3])).toMatchObject({ ok: false, refusal: { kind: "stock-short" } });
    shopifyReturn([exchangeLine(4)], "400");
    expect(await admit(b.id, [4])).toMatchObject({ ok: false, refusal: { kind: "stock-short" } });
  });
});

describe("D2 is decided on the stored microseconds, never a millisecond copy (review #3)", () => {
  // Acceptance stamps with Postgres now(): microseconds. A JS Date keeps
  // milliseconds, so a boundary read out and passed back would drop both
  // neighbours below.
  it("microsecond-equal stamps: each counts the other — neither takes the last unit", async () => {
    const a = await seeded({ orderId: "300", lines: [exchangeLine(3)] });
    const b = await seeded({ orderId: "400", lines: [exchangeLine(4)] });
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T10:00:00.000900Z'`);
    stock.available[V] = 1;
    shopifyReturn([exchangeLine(3)], "300");
    expect(await admit(a.id, [3])).toMatchObject({ ok: false, refusal: { kind: "stock-short" } });
    shopifyReturn([exchangeLine(4)], "400");
    expect(await admit(b.id, [4])).toMatchObject({ ok: false, refusal: { kind: "stock-short" } });
    expect((await holds(b.id))[0].detail.short).toEqual([{ sku: V, need: 1, available: 1, earlier: 1 }]);
  });

  it("microsecond-earlier: the earlier keeps its unit, the later (same millisecond) is held", async () => {
    const first = await seeded({ orderId: "100", lines: [exchangeLine(1)] });
    const later = await seeded({ orderId: "200", lines: [exchangeLine(2)] });
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T10:00:00.000100Z' WHERE id=$1`, [first.id]);
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T10:00:00.000900Z' WHERE id=$1`, [later.id]);
    stock.available[V] = 1;
    expect(await admit(later.id, [2])).toMatchObject({ ok: false, refusal: { kind: "stock-short" } });
    expect((await holds(later.id))[0].detail.short).toEqual([{ sku: V, need: 1, available: 1, earlier: 1 }]);
    shopifyReturn([exchangeLine(1)], "100");
    expect(await admit(first.id, [1])).toMatchObject({ ok: true });
  });

  it("a submission with no accepted_at is never 'earliest': unreadable, not covered", async () => {
    const s = await seeded();
    const { exchangeCoverage } = await import("@/lib/settlement/stockGate");
    const missing = crypto.randomUUID();
    expect(await exchangeCoverage(missing, [{ variantGid: V, quantity: 1, productsorderId: 1 }])).toEqual({
      kind: "unreadable",
      failure: { kind: "no-accepted-at", submissionId: missing },
    });
    expect(await exchangeCoverage(s.id, [{ variantGid: V, quantity: 1, productsorderId: 1 }])).toMatchObject({ kind: "covered" });
  });
});

describe("a rejected exchange is held, never re-sent every run (§#4)", () => {
  it("userError → hold + alert + seq bump in one statement; claim refuses; --release makes it claimable", async () => {
    const s = await seeded();
    const planned = await admittedDirectly(s);
    const exchange = planned.find((o) => o.kind === "exchange_order");
    const sibling = planned.find((o) => o.kind !== "exchange_order");
    const seq = await seqOf(s.id);
    answers.SettlementOrderCreate = () => ({
      data: { orderCreate: { order: null, userErrors: [{ field: ["x"], message: "Insufficient inventory", code: "INVALID" }] } },
    });
    expect(await run(exchange.id)).toBe("rejected");
    const [hold] = await holds(s.id);
    expect(hold).toMatchObject({ cause: "exchange-rejected", exchange_operation_id: exchange.id });
    expect((await alerts()).map((a) => a.dedupe_key)).toEqual([`settlement-held:${hold.id}`]);
    expect(await seqOf(s.id)).toBe(seq + 1);

    const { claim, recoverableOperations } = await ledger();
    expect(await claim(sys, exchange.id, crypto.randomUUID())).toBeNull();
    expect(await claim(sys, sibling.id, crypto.randomUUID())).toBeNull();
    expect(await recoverableOperations(50)).toEqual([]);
    expect(await run(exchange.id)).toBe("not-claimed");
    expect(sends("SettlementOrderCreate")).toHaveLength(1);

    expect(await resolve(hold.id, "release", { evidence: "restocked" })).toMatchObject({ ok: true, written: true });
    answers.SettlementOrderCreate = () => ({ data: { orderCreate: { order: orderObject(exchange.request.check), userErrors: [] } } });
    expect(await run(exchange.id)).toBe("done");
    expect(sends("SettlementOrderCreate")).toHaveLength(2);
  });
});

describe("A1: Amphora authorizes every fresh orderCreate", () => {
  it("short at send time → not sent, back to pending with the attempt returned, one hold", async () => {
    const s = await seeded();
    const planned = await admittedDirectly(s);
    const exchange = planned.find((o) => o.kind === "exchange_order");
    stock.available[V] = 0; // Shopify would still say yes
    answers.SettlementOrderCreate = () => ({ data: { orderCreate: { order: orderObject(exchange.request.check), userErrors: [] } } });
    expect(await run(exchange.id)).toBe("held");
    expect(sends("SettlementOrderCreate")).toHaveLength(0);
    const row = (await ops(s.id)).find((o) => o.id === exchange.id)!;
    expect(row).toMatchObject({ state: "pending", attempt: 0, owner: null });
    const rows = await holds(s.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cause: "stock-short", detail: { operation: exchange.id } });
    expect(await alerts()).toHaveLength(1);
    expect(await run(exchange.id)).toBe("not-claimed");
  });

  it("a rejected exchange released while Amphora is still at 0 → no orderCreate, one new hold", async () => {
    const s = await seeded();
    const exchange = (await admittedDirectly(s)).find((o) => o.kind === "exchange_order");
    answers.SettlementOrderCreate = () => ({ data: { orderCreate: { order: null, userErrors: [{ field: ["x"], message: "no", code: "INVALID" }] } } });
    expect(await run(exchange.id)).toBe("rejected");
    const [first] = await holds(s.id);
    await resolve(first.id, "release", { evidence: "try again" });
    stock.available[V] = 0;
    answers.SettlementOrderCreate = () => ({ data: { orderCreate: { order: orderObject(exchange.request.check), userErrors: [] } } });
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const report = await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(report.ran).toEqual([{ op: exchange.id, kind: "exchange_order", from: "rejected", result: "held" }]);
    expect(sends("SettlementOrderCreate")).toHaveLength(1);
    const all = await holds(s.id);
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ cause: "stock-short", resolution: null });
  });

  it("unreadable → wait: back to pending, attempt unchanged, nothing recorded; sent once readable", async () => {
    const s = await seeded();
    const exchange = (await admittedDirectly(s)).find((o) => o.kind === "exchange_order");
    stock.failure = { kind: "amphora-transport", class: "ECONNRESET" };
    expect(await run(exchange.id)).toBe("wait");
    expect((await ops(s.id)).find((o) => o.id === exchange.id)).toMatchObject({ state: "pending", attempt: 0, owner: null });
    expect(await holds(s.id)).toEqual([]);
    expect(await alerts()).toEqual([]);
    stock.failure = null;
    answers.SettlementOrderCreate = () => ({ data: { orderCreate: { order: orderObject(exchange.request.check), userErrors: [] } } });
    expect(await run(exchange.id)).toBe("done");
    expect((await ops(s.id)).find((o) => o.id === exchange.id)).toMatchObject({ state: "done", attempt: 1 });
  });
});

describe("A1 unreadable reaches an operator through the recovery digest (review #6)", () => {
  it("recovery reports the reason and digests it once a day per operation; never a hold", async () => {
    const s = await seeded();
    const exchange = (await admittedDirectly(s)).find((o) => o.kind === "exchange_order");
    stock.failure = { kind: "not-at-amphora", sku: "gid://shopify/ProductVariant/11" };
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const first = await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(first.ran).toEqual([
      { op: exchange.id, kind: "exchange_order", from: "pending", result: "wait", stock: { kind: "not-at-amphora", sku: "gid://shopify/ProductVariant/11" } },
    ]);
    const day = new Date().toISOString().slice(0, 10);
    const keys = () => digest.filter((d) => d.dedupeKey.startsWith("exchange-stock-unreadable:")).map((d) => d.dedupeKey);
    expect(keys()).toEqual([`exchange-stock-unreadable:${exchange.id}:${day}`]);
    expect(digest.find((d) => d.dedupeKey.startsWith("exchange-stock-unreadable:"))!.body).toContain("not-at-amphora");

    // Repeated on the next run: the SAME daily key (the outbox's dedupe sends it once).
    await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(new Set(keys())).toEqual(new Set([`exchange-stock-unreadable:${exchange.id}:${day}`]));
    expect(await holds(s.id)).toEqual([]);
    expect(await alerts()).toEqual([]);
    expect(sends("SettlementOrderCreate")).toHaveLength(0);
  });
});

describe("A3: old shapes are refused and held", () => {
  it("an exchange frozen with DECREMENT_IGNORING_POLICY is never dispatched: one legacy-plan hold", async () => {
    const s = await seeded();
    const exchange = (
      await admittedDirectly(s, (planned) => {
        const x = planned.find((o) => o.kind === "exchange_order");
        x.request.variables.options.inventoryBehaviour = "DECREMENT_IGNORING_POLICY";
      })
    ).find((o) => o.kind === "exchange_order");
    answers.SettlementOrderCreate = () => ({ data: { orderCreate: { order: orderObject(exchange.request.check), userErrors: [] } } });
    expect(await run(exchange.id)).toBe("not-claimed");
    expect(await run(exchange.id)).toBe("not-claimed");
    expect(sends("SettlementOrderCreate")).toHaveLength(0);
    expect(stock.reads).toBe(0);
    const rows = await holds(s.id);
    expect(rows).toEqual([expect.objectContaining({ cause: "legacy-plan", detail: { operations: [exchange.id] } })]);
    expect(await alerts()).toHaveLength(1);
    expect((await alerts())[0].body).toContain(s.id);
    expect((await ops(s.id)).find((o) => o.id === exchange.id)!.state).toBe("pending");
  });

  it("a sibling not gated on the exchange is never claimed: one legacy-plan hold naming every such op", async () => {
    const s = await seeded();
    const planned = await admittedDirectly(s, (p) => {
      for (const o of p) if (o.kind !== "exchange_order") o.after = null;
    });
    const sibling = planned.find((o) => o.kind !== "exchange_order");
    expect(await run(sibling.id)).toBe("not-claimed");
    expect(sent).toEqual([]);
    const [hold] = await holds(s.id);
    expect(hold.cause).toBe("legacy-plan");
    const ungated = planned.filter((o) => o.kind !== "exchange_order").map((o) => o.id);
    expect(ungated).toContain(sibling.id);
    expect([...hold.detail.operations].sort()).toEqual([...ungated].sort());
  });
});

describe("recovery never replays what claim would refuse (review #1)", () => {
  /** An op some earlier code sent and nobody heard back from: dispatched, aged past the lease. */
  async function sentLongAgo(opId: string) {
    await q(
      `UPDATE settlement_operations SET state='dispatched', owner=gen_random_uuid(), lease_gen=1, attempt=1,
         dispatched_at = now() - interval '2 hours', updated_at = now() - interval '1 hour' WHERE id=$1`,
      [opId]
    );
  }
  const recover = async (opId: string) => {
    const { getOperation } = await ledger();
    return (await import("@/lib/settlement/run")).recoverDispatched(sys, (await getOperation(opId))!, crypto.randomUUID());
  };
  const stateOf = async (opId: string) => (await q(`SELECT state FROM settlement_operations WHERE id=$1`, [opId]))[0].state;

  it("Codex's walk: legacy sibling dispatched + evidence absent → unresolved + alert, never re-sent; resolve-operation --done, then --take/--done succeed", async () => {
    const s = await seeded();
    const planned = await admittedDirectly(s, (p) => {
      for (const o of p) if (o.kind !== "exchange_order") o.after = null;
    });
    const refund = planned.find((o) => o.kind === "process_refund");
    const exchange = planned.find((o) => o.kind === "exchange_order");
    await sentLongAgo(refund.id);
    answers.SettlementReturnEvidence = () => ({ data: { return: returnObject(refund.request.check, { processed: 0, refunds: [] }) } });
    answers.SettlementReturnProcess = () => ({ data: { returnProcess: { return: returnObject(refund.request.check), userErrors: [] } } });

    // (1) absent → the legacy-plan hold AND the op leaves `dispatched` for `unresolved` (absence is not done).
    expect(await recover(refund.id)).toBe("unresolved");
    expect(sends("SettlementReturnProcess")).toHaveLength(0);
    expect(await stateOf(refund.id)).toBe("unresolved");
    expect(await stateOf(exchange.id)).toBe("pending");
    const [hold] = await holds(s.id);
    expect(hold.cause).toBe("legacy-plan");
    expect(hold.detail.operations).toContain(refund.id);
    const keys = (await alerts()).map((a) => a.dedupe_key);
    expect(keys.sort()).toEqual([`settlement-held:${hold.id}`, `settlement-unresolved:${refund.id}`].sort());
    expect((await alerts()).find((a) => a.dedupe_key.startsWith("settlement-unresolved:"))!.body).toContain("resolve-operation");
    // Nothing touches an unresolved op: no re-send on a later run either.
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(sends("SettlementReturnProcess")).toHaveLength(0);

    // (2)–(3) the trap is gone: --take refuses only while the op is in flight; resolve-operation now takes it.
    expect(await resolve(hold.id, "take")).toMatchObject({ ok: false, reason: expect.stringMatching(/in flight/) });
    const { getOperation } = await ledger();
    const { resolveOperation } = await import("@/lib/settlement/operator");
    expect(
      await resolveOperation(sys, (await getOperation(refund.id))!, { verdict: "done", evidence: "refunded by hand in Shopify", by: "santi" }, { write: true })
    ).toMatchObject({ ok: true, written: true });
    expect(await stateOf(refund.id)).toBe("done");

    // (4) the hold resolves.
    expect(await resolve(hold.id, "take", { by: "santi" })).toMatchObject({ ok: true, written: true });
    expect(await resolve(hold.id, "done", { evidence: "replacement sent by hand" })).toMatchObject({ ok: true, written: true });
    expect((await holds(s.id))[0]).toMatchObject({ resolution: "manual" });
    expect(sends("SettlementReturnProcess")).toHaveLength(0);
  });

  it("the same legacy sibling with positive evidence → done from evidence, never re-sent, never unresolved", async () => {
    const s = await seeded();
    const planned = await admittedDirectly(s, (p) => {
      for (const o of p) if (o.kind !== "exchange_order") o.after = null;
    });
    const refund = planned.find((o) => o.kind === "process_refund");
    await sentLongAgo(refund.id);
    answers.SettlementReturnEvidence = () => ({ data: { return: returnObject(refund.request.check) } });
    expect(await recover(refund.id)).toBe("done");
    expect(sends("SettlementReturnProcess")).toHaveLength(0);
    expect((await alerts()).filter((a) => a.dedupe_key.startsWith("settlement-unresolved:"))).toEqual([]);
  });

  it("a legacy gift card dispatched → not re-sent (its re-send is no probe here): observed, and a search that cannot prove it is a human's", async () => {
    const s = await seeded({ tender: "credit" });
    const planned = await admittedDirectly(s, (p) => {
      for (const o of p) if (o.kind !== "exchange_order") o.after = null;
    });
    const card = planned.find((o) => o.kind === "gift_card");
    await sentLongAgo(card.id);
    answers.SettlementGiftCardEvidence = () => ({ data: { giftCards: { nodes: [] } } });
    answers.SettlementGiftCardCreate = () => ({ data: { giftCardCreate: { giftCard: giftCardObject(card.request.check), userErrors: [] } } });
    // A search finding no card proves nothing (judgeGiftCardSearch): unresolved, the existing human path.
    expect(await recover(card.id)).toBe("unresolved");
    expect(sends("SettlementGiftCardEvidence")).toHaveLength(1);
    expect(sends("SettlementGiftCardCreate")).toHaveLength(0);
    expect(await stateOf(card.id)).toBe("unresolved");
    expect((await holds(s.id))[0].cause).toBe("legacy-plan");
  });

  it("a legacy gift card dispatched whose card exists → done from evidence, never re-sent", async () => {
    const s = await seeded({ tender: "credit" });
    const planned = await admittedDirectly(s, (p) => {
      for (const o of p) if (o.kind !== "exchange_order") o.after = null;
    });
    const card = planned.find((o) => o.kind === "gift_card");
    await sentLongAgo(card.id);
    answers.SettlementGiftCardEvidence = () => ({ data: { giftCards: { nodes: [giftCardObject(card.request.check)] } } });
    answers.SettlementGiftCardCreate = () => ({ data: { giftCardCreate: { giftCard: giftCardObject(card.request.check), userErrors: [] } } });
    expect(await recover(card.id)).toBe("done");
    expect(sends("SettlementGiftCardCreate")).toHaveLength(0);
  });

  it("a gated sibling whose exchange is not done, evidence absent → unresolved (no hold: its shape is current), never re-sent", async () => {
    const s = await seeded();
    const planned = await admittedDirectly(s);
    const refund = planned.find((o) => o.kind === "process_refund");
    await sentLongAgo(refund.id);
    answers.SettlementReturnEvidence = () => ({ data: { return: returnObject(refund.request.check, { processed: 0, refunds: [] }) } });
    answers.SettlementReturnProcess = () => ({ data: { returnProcess: { return: returnObject(refund.request.check), userErrors: [] } } });
    expect(await recover(refund.id)).toBe("unresolved");
    expect(sends("SettlementReturnProcess")).toHaveLength(0);
    expect(await stateOf(refund.id)).toBe("unresolved");
    expect(await holds(s.id)).toEqual([]);
  });

  it("a gated sibling under a blocking hold, evidence absent → unresolved, never re-sent; the hold stays", async () => {
    const s = await seeded();
    const planned = await admittedDirectly(s);
    const refund = planned.find((o) => o.kind === "process_refund");
    const exchange = planned.find((o) => o.kind === "exchange_order");
    await q(`UPDATE settlement_operations SET state='done' WHERE id=$1`, [exchange.id]);
    await sentLongAgo(refund.id);
    const { insertHold } = await ledger();
    const { holdId } = await insertHold(sys, { submissionId: s.id, seenSeq: await seqOf(s.id), short: [{ sku: V, need: 1, available: 0, earlier: 0 }] });
    answers.SettlementReturnEvidence = () => ({ data: { return: returnObject(refund.request.check, { processed: 0, refunds: [] }) } });
    answers.SettlementReturnProcess = () => ({ data: { returnProcess: { return: returnObject(refund.request.check), userErrors: [] } } });
    expect(await recover(refund.id)).toBe("unresolved");
    expect(sends("SettlementReturnProcess")).toHaveLength(0);
    expect(await stateOf(refund.id)).toBe("unresolved");
    expect((await holds(s.id)).map((h) => h.id)).toEqual([holdId]);
  });

  it("a takeover lost to another worker is not turned into unresolved", async () => {
    const s = await seeded();
    const planned = await admittedDirectly(s, (p) => {
      for (const o of p) if (o.kind !== "exchange_order") o.after = null;
    });
    const refund = planned.find((o) => o.kind === "process_refund");
    await sentLongAgo(refund.id);
    const { getOperation } = await ledger();
    const stale = (await getOperation(refund.id))!;
    await q(`UPDATE settlement_operations SET lease_gen = lease_gen + 1 WHERE id=$1`, [refund.id]);
    answers.SettlementReturnEvidence = () => ({ data: { return: returnObject(refund.request.check, { processed: 0, refunds: [] }) } });
    const { recoverDispatched } = await import("@/lib/settlement/run");
    expect(await recoverDispatched(sys, stale, crypto.randomUUID())).toBe("not-claimed");
    expect(await stateOf(refund.id)).toBe("dispatched");
  });
});

describe("A2: take first, then act", () => {
  async function heldShort() {
    const s = await seeded();
    stock.available[V] = 0;
    await admit(s.id, [1]);
    const [hold] = await holds(s.id);
    return { s, hold };
  }

  it("--take: holder manual, not-done ops void; --done: rows refunded, the submission is never admitted again", async () => {
    const s = await seeded();
    const planned = await admittedDirectly(s);
    const exchange = planned.find((o) => o.kind === "exchange_order");
    stock.available[V] = 0;
    expect(await run(exchange.id)).toBe("held");
    const [hold] = await holds(s.id);

    expect(await resolve(hold.id, "done")).toMatchObject({ ok: false, reason: expect.stringMatching(/never taken/) });
    expect(await resolve(hold.id, "take", { by: "santi" })).toMatchObject({ ok: true, written: true });
    expect((await q(`SELECT holder FROM return_submissions WHERE id=$1`, [s.id]))[0].holder).toBe("manual");
    expect((await ops(s.id)).every((o) => o.state === "void")).toBe(true);
    expect(await resolve(hold.id, "release")).toMatchObject({ ok: false, reason: expect.stringMatching(/--done/) });

    expect(await resolve(hold.id, "done", { by: "", evidence: "orderCreate by hand #40000, refund in Stripe" })).toMatchObject({ ok: true });
    const [closed] = await holds(s.id);
    expect(closed).toMatchObject({ resolution: "manual", taken_by: "santi" });
    expect((await q(`SELECT resolved_by FROM settlement_holds WHERE id=$1`, [hold.id]))[0].resolved_by).toBe("santi");
    expect((await q(`SELECT refunded FROM productsorder ORDER BY id`)).map((r) => r.refunded)).toEqual([true, true]);
    expect(await admit(s.id, [1, 2])).toMatchObject({ ok: false, refusal: { kind: "settlement-hold", holdId: hold.id, resolution: "manual" } });
    expect((await q(`SELECT holder FROM return_submissions WHERE id=$1`, [s.id]))[0].holder).toBe("manual");
  });

  it("--take is refused while an operation is in flight", async () => {
    const { s, hold } = await heldShort();
    await q(`UPDATE return_submissions SET holder='settlement' WHERE id=$1`, [s.id]);
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, request, state, attempt, dispatched_at)
       VALUES (gen_random_uuid(), $1, 'process_refund', 'money:x', '{}'::jsonb, 'dispatched', 1, now())`,
      [s.id]
    );
    expect(await resolve(hold.id, "take")).toMatchObject({ ok: false, reason: expect.stringMatching(/in flight/) });
  });

  it("a taken submission cannot be cancelled by the customer", async () => {
    const { s, hold } = await heldShort();
    await resolve(hold.id, "take");
    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    expect(await claimForCancellation(vsub(s.orderId, s.id))).toBe("held");
    expect((await q(`SELECT holder FROM return_submissions WHERE id=$1`, [s.id]))[0].holder).toBe("manual");
  });

  it("a hold taken over 24 h ago and not done is in the recovery digest, once a day", async () => {
    const { hold } = await heldShort();
    await resolve(hold.id, "take", { by: "santi" });
    await q(`UPDATE settlement_holds SET taken_at = now() - interval '25 hours'`);
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const report = await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(report.takenHoldsNotDone).toBe(1);
    const day = new Date().toISOString().slice(0, 10);
    expect(digest.map((d) => d.dedupeKey)).toContain(`hold-taken-not-done:${hold.id}:${day}`);
  });

  it("dry run writes nothing", async () => {
    const { s, hold } = await heldShort();
    const { resolveHold } = await import("@/lib/settlement/holdResolution");
    const out = await resolveHold(sys, hold.id, { verb: "take", by: "santi", evidence: "" }, { write: false });
    expect(out).toMatchObject({ ok: true, written: false });
    expect((await q(`SELECT holder FROM return_submissions WHERE id=$1`, [s.id]))[0].holder).toBeNull();
  });
});
