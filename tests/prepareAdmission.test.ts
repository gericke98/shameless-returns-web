import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { planFor, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import type { SubmissionLineRow } from "@/lib/settlement/ledger";
import { configureShopify } from "./support/serviceEnv";

// Plan 2026-12-14, D3: admission's read part, extracted. `prepareAdmission`
// runs every check and read `admit` runs and returns what it WOULD write,
// stopping before the writes; `admit` is it plus `insertHold`/`insertAdmission`.
// Real ledger SQL in PGlite; Shopify mocked at the transport, Amphora stock at
// the stock reader's module boundary.

configureShopify();

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()));

const answers: Record<string, (variables: any) => any> = {};
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string, variables: any) => {
      const name = /(?:query|mutation) (\w+)/.exec(query)![1];
      const answer = answers[name];
      return answer ? { kind: "answer", body: answer(variables) } : { kind: "no-answer", error: "timeout" };
    },
  };
});
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlerts: async () => ({ failed: 0 }) }));
// The payment-root resolver reads links with getOrderByIdFresh; a test can make that read fail.
const dbReads = vi.hoisted(() => ({ failOrderLookup: false }));
vi.mock("@/db/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db/queries")>();
  return {
    ...actual,
    getOrderByIdFresh: async (id: string) => {
      if (dbReads.failOrderLookup) throw Object.assign(new Error("Connection terminated"), { code: "ECONNRESET" });
      return actual.getOrderByIdFresh(id);
    },
  };
});
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as import("@/lib/stockCoverage").StockFailure | null, reads: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const admission = () => import("@/lib/settlement/admission");
const admit = async (...args: Parameters<typeof import("@/lib/settlement/admission").admit>) => (await admission()).admit(...args);

const V = "gid://shopify/ProductVariant/11";
const exchangeLine = (po = 1, over: Partial<SubmissionLineRow> = {}) =>
  line(po, { action: "CAMBIO", newVariantId: V, payCents: 0, ...over });

/** What Shopify says about the return the rows sit on (OPEN, unprocessed). */
function shopifyReturn(lines: Array<{ returnLineItemId: string | null; fulfillmentLineItemId: string | null; quantity: number; productsorderId: number }>, orderId = "100") {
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

async function seeded(opts: { orderId?: string; lines?: SubmissionLineRow[]; tender?: "refund" | "credit"; residualCents?: number } = {}) {
  const lines = opts.lines ?? [exchangeLine(1), line(2)];
  const s = await seedSubmission(env.pg, { orderId: opts.orderId, lines, tender: opts.tender, residualCents: opts.residualCents });
  await q(
    `UPDATE orders SET shipping_name='Ana', shipping_address1='Calle 1', shipping_zip='28001', shipping_city='Madrid',
       shipping_province='Madrid', shipping_country='Spain', shipping_phone='600000000', email='c@example.com'
     WHERE id=$1`,
    [s.orderId]
  );
  shopifyReturn(lines, s.orderId);
  return s;
}

const writes = async () => ({
  ops: await q(`SELECT count(*)::int AS n FROM settlement_operations`),
  holds: await q(`SELECT count(*)::int AS n FROM settlement_holds`),
  subs: await q(`SELECT count(*)::int AS n, sum(admission_seq)::int AS seq FROM return_submissions`),
  alerts: await q(`SELECT count(*)::int AS n FROM ops_alerts`),
});

/** The operation as written, with its random op ids replaced by the op's stable scope key. */
const shapeOf = (ops: Array<{ id: string; kind: string; scope_key: string; members: number[]; after: string | null; amount_cents: number; currency: string; request: any }>) => {
  const scopeById = new Map(ops.map((o: any) => [String(o.id), o.scope_key]));
  const unId = (v: unknown) => {
    let text = JSON.stringify(typeof v === "string" ? JSON.parse(v) : v);
    for (const [id, scope] of Array.from(scopeById)) text = text.split(id).join(`<op ${scope}>`);
    return JSON.parse(text);
  };
  return ops
    .map((o) => ({
      kind: o.kind,
      scope_key: o.scope_key,
      members: [...o.members].map(Number).sort(),
      after: o.after ? scopeById.get(String(o.after)) ?? "?" : null,
      amount_cents: Number(o.amount_cents),
      currency: o.currency,
      request: unId(o.request),
    }))
    .sort((a, b) => a.scope_key.localeCompare(b.scope_key));
};

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  dbReads.failOrderLookup = false;
  for (const k of Object.keys(answers)) delete answers[k];
  (await import("./support/amphoraStockMock")).resetStock(stock);
});

describe("prepareAdmission — persisted source", () => {
  it("preview vs armed parity: on identical evidence it returns exactly what admit then writes", async () => {
    const s = await seeded();
    const { prepareAdmission, admit } = await admission();
    const before = await writes();
    const prepared = await prepareAdmission({ kind: "persisted", submissionId: s.id }, [2]);
    expect(await writes()).toEqual(before); // stopped before the writes

    expect(prepared).toMatchObject({ kind: "plan", submissionId: s.id, seenSeq: 0, requested: [2], expanded: [1, 2], existing: [] });
    expect(await admit(sys, s.id, [2])).toEqual({ ok: true, admitted: [1, 2] });
    const written = await q(`SELECT * FROM settlement_operations WHERE submission_id=$1`, [s.id]);
    if (prepared.kind !== "plan") throw new Error("not a plan");
    expect(shapeOf(written)).toEqual(shapeOf(prepared.ops as any));
  });

  it("reports an added exchange sibling: requested vs expanded membership", async () => {
    const s = await seeded({ lines: [exchangeLine(1), line(2), line(3)] });
    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "persisted", submissionId: s.id }, [3])).toMatchObject({
      kind: "plan",
      requested: [3],
      expanded: [1, 3],
      basket: [1, 2, 3],
    });
  });

  it("reports an existing operation, and plans nothing for what it already owns", async () => {
    const s = await seeded({ lines: [line(1)] });
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    const plan = planFor(s);
    await insertAdmission(sys, { submissionId: s.id, seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment });
    const { prepareAdmission } = await admission();
    const prepared = await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1]);
    expect(prepared).toMatchObject({ kind: "plan", ops: [], seenSeq: 1 });
    expect(prepared.kind === "plan" && prepared.existing.map((o) => [o.kind, o.members, o.state])).toEqual([
      ["process_refund", [1], "pending"],
    ]);
  });

  it("reports an existing manual hold as resolved-by-hand:<hold>", async () => {
    const s = await seeded({ lines: [line(1)] });
    const holds = await import("@/lib/settlement/holdResolution");
    const opened = await holds.openHold(sys, s.id, { by: "santi", evidence: "paid by hand" }, { write: true });
    if (!opened.ok) throw new Error(opened.reason);
    const [{ id: holdId }] = await q(`SELECT id FROM settlement_holds WHERE submission_id=$1`, [s.id]);
    expect((await holds.resolveHold(sys, holdId, { verb: "take", by: "santi", evidence: "x" }, { write: true })).ok).toBe(true);
    expect((await holds.resolveHold(sys, holdId, { verb: "done", by: "santi", evidence: "refunded in Shopify" }, { write: true })).ok).toBe(true);

    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1])).toEqual({
      kind: "held",
      reason: `resolved-by-hand:${holdId}`,
      submissionId: s.id,
      requested: [1],
      expanded: null,
      basket: [1],
      gaps: [],
      reads: [],
      acceptedDemand: [],
      stockSimulated: false,
      holdId,
    });
  });

  it("reports a standing reconciliation", async () => {
    const s = await seeded({ lines: [line(1)] });
    const [{ id: rec }] = await q(
      `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents,
         outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
         stripe_charge_cents, waived_cents, owed_cents, residual_cents)
       VALUES ($1, 'reconciled', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) RETURNING id`,
      [s.orderId]
    );
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
       VALUES (gen_random_uuid(), $1, 'process_refund', $2, '{1}', '{"kind":"reconciliation"}'::jsonb, 'done')`,
      [rec, `money:${rec}:1`]
    );
    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1])).toMatchObject({
      kind: "held",
      reason: "reconciliation-done:1",
    });
  });

  it("a stock shortfall is reported as the hold that WOULD be proposed — no hold, no alert, no fence move", async () => {
    const s = await seeded();
    stock.available[V] = 0;
    const before = await writes();
    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1])).toEqual({
      kind: "stock-short",
      submissionId: s.id,
      seenSeq: 0,
      short: [{ sku: V, need: 1, available: 0, earlier: 0 }],
      requested: [1],
      expanded: [1],
      basket: [1, 2],
      stockSimulated: false,
      gaps: [],
      reads: [
        { callId: expect.any(String), source: "shopify-return", asked: ["gid://shopify/Return/1"], startedAt: expect.any(String), finishedAt: expect.any(String), outcome: "answered", evidence: "complete" },
        { callId: expect.any(String), source: "amphora-stock", asked: [V], startedAt: expect.any(String), finishedAt: expect.any(String), outcome: "answered", evidence: "complete" },
      ],
      acceptedDemand: [],
    });
    expect(await writes()).toEqual(before);
  });

  it("credit grouping changes with the requested set (the capped forecast's reason to re-ask)", async () => {
    const s = await seeded({ lines: [line(1, { payCents: 1000 }), line(2, { payCents: 2000 })], tender: "credit" });
    const { prepareAdmission } = await admission();
    const all = await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1, 2]);
    const one = await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1]);
    const cards = (p: typeof all) => (p.kind === "plan" ? p.ops.filter((o) => o.kind === "gift_card").map((o) => [o.members, o.amount_cents]) : null);
    expect(cards(all)).toEqual([[[1, 2], 3000]]);
    expect(cards(one)).toEqual([[[1], 1000]]);
  });
});

describe("prepareAdmission — prospective legacy source", () => {
  /** Two confirmed pre-S1 rows on one Shopify return, no submission. */
  async function legacyRows(opts: { credit?: boolean } = {}) {
    await q(`INSERT INTO orders (id, order_number, shipping_name, shipping_address1, shipping_zip, shipping_city, shipping_province,
         shipping_country, shipping_phone, email)
       VALUES ('300', '#300', 'Ana', 'Calle 1', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'c@example.com')`);
    for (const po of [31, 32]) {
      await q(
        `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity,
           changed, action, confirmed, return_id, return_line_item_id, transaction_id, credit)
         VALUES ($1, '300', $2, 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, 'gid://shopify/Return/1',
                 $3, 'gid://shopify/OrderTransaction/7', $4)`,
        [po, String(7000 + po), `gid://shopify/ReturnLineItem/${po}`, opts.credit ?? false]
      );
    }
    shopifyReturn(
      [31, 32].map((po) => ({
        productsorderId: po,
        quantity: 1,
        returnLineItemId: `gid://shopify/ReturnLineItem/${po}`,
        fulfillmentLineItemId: `gid://shopify/FulfillmentLineItem/${po}`,
      })),
      "300"
    );
  }
  const deps = { feeTable: async () => ({}), variantFacts: async () => new Map() };

  it("builds the legacy terms in memory and plans from them, inserting nothing", async () => {
    await legacyRows({ credit: true });
    const before = await writes();
    const { prepareAdmission } = await admission();
    const prepared = await prepareAdmission({ kind: "prospective-legacy", orderId: "300", rowIds: [31] }, [31], deps);
    expect(await writes()).toEqual(before);
    expect(prepared).toMatchObject({ kind: "plan", submissionId: null, requested: [31], expanded: [31], basket: [31, 32], existing: [] });
    expect(prepared.kind === "plan" && prepared.ops.map((o) => [o.kind, o.members])).toEqual([
      ["process_goods", [31]],
      ["gift_card", [31]],
    ]);
  });

  it("refuses with legacy.ts's own reasons", async () => {
    await legacyRows();
    await q(`UPDATE productsorder SET refunded = true WHERE id = 31`);
    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "prospective-legacy", orderId: "300", rowIds: [31] }, [31], deps)).toMatchObject({
      kind: "held",
      reason: "already-refunded",
      submissionId: null,
    });
    expect(await prepareAdmission({ kind: "prospective-legacy", orderId: "999", rowIds: [32] }, [32], deps)).toMatchObject({
      kind: "held",
      reason: "no-such-line",
    });
  });

  it("the stock check of a prospective exchange is a simulation of acceptance now, and writes no hold", async () => {
    await legacyRows();
    await q(`UPDATE productsorder SET action = 'CAMBIO', new_variant_id = $1 WHERE id = 31`, [V]);
    stock.available[V] = 0;
    const before = await writes();
    const { prepareAdmission } = await admission();
    const prepared = await prepareAdmission({ kind: "prospective-legacy", orderId: "300", rowIds: [32] }, [32], deps);
    expect(prepared).toMatchObject({ kind: "stock-short", submissionId: null, stockSimulated: true, expanded: [31, 32] });
    expect(await writes()).toEqual(before);
  });
});

describe("prepareAdmission — exact membership on every refusal (review F7)", () => {
  async function reconciledRow(orderId: string, po: number) {
    const [{ id: rec }] = await q(
      `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents,
         outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
         stripe_charge_cents, waived_cents, owed_cents, residual_cents)
       VALUES ($1, 'reconciled', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) RETURNING id`,
      [orderId]
    );
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
       VALUES (gen_random_uuid(), $1, 'process_refund', $2, $3, '{"kind":"reconciliation"}'::jsonb, 'done')`,
      [rec, `money:${rec}:${po}`, `{${po}}`]
    );
  }

  it("a prospective refusal before the basket is known names only the row it was looked up from", async () => {
    // Rows 41 and 42 sit on DIFFERENT Shopify returns of one order; 41 was paid before the ledger.
    await q(`INSERT INTO orders (id, order_number, shipping_country, email) VALUES ('400', '#400', 'Spain', 'c@example.com')`);
    for (const [po, ret] of [[41, 1], [42, 2]] as const) {
      await q(
        `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity,
           changed, action, confirmed, return_id, return_line_item_id, transaction_id)
         VALUES ($1, '400', $2, 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, $3, $4, 'gid://shopify/OrderTransaction/7')`,
        [po, String(7000 + po), `gid://shopify/Return/${ret}`, `gid://shopify/ReturnLineItem/${po}`]
      );
    }
    await reconciledRow("400", 41);
    const { prepareAdmission } = await admission();
    expect(
      await prepareAdmission({ kind: "prospective-legacy", orderId: "400", rowIds: [41, 42] }, [41, 42], {
        feeTable: async () => ({}),
        variantFacts: async () => new Map(),
      })
    ).toEqual({ kind: "held", reason: "reconciliation-done", submissionId: null, requested: [41], expanded: null, basket: [], gaps: [], reads: [], acceptedDemand: [], stockSimulated: false, holdId: null });
  });

  it("a persisted refusal after expansion keeps the expanded membership (the exchange sibling)", async () => {
    const s = await seeded();
    stock.failure = { kind: "amphora-http", status: 503 };
    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "persisted", submissionId: s.id }, [2])).toMatchObject({
      kind: "held",
      reason: "stock-unreadable:amphora-http:503",
      requested: [2],
      expanded: [1, 2],
      basket: [1, 2],
    });
  });

  it("a persisted refusal before expansion says so (expanded null)", async () => {
    const s = await seeded();
    await q(`UPDATE return_submissions SET holder = 'cancellation' WHERE id = $1`, [s.id]);
    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "persisted", submissionId: s.id }, [2])).toMatchObject({
      kind: "held",
      reason: "cancelling",
      requested: [2],
      expanded: null,
    });
  });
});

describe("prepareAdmission — evidence it could not get is typed (review F1)", () => {
  it("a Shopify return that cannot be read is an `unreadable` gap naming the return", async () => {
    const s = await seeded({ lines: [line(1)] });
    delete answers.SettlementAdmissionReturn; // the transport times out
    const { prepareAdmission } = await admission();
    const prepared = await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1]);
    expect(prepared).toMatchObject({ kind: "held", requested: [1] });
    expect(prepared.kind === "held" && prepared.gaps).toEqual([{
      source: "shopify-return",
      id: expect.stringMatching(/^gid:\/\/shopify\/Return\//),
      gap: "unreadable",
    }]);
  });

  it("Amphora stock that cannot be read is an `unreadable` amphora-stock gap", async () => {
    const s = await seeded();
    stock.failure = { kind: "amphora-http", status: 503 };
    const { prepareAdmission } = await admission();
    const prepared = await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1]);
    expect(prepared.kind === "held" && prepared.gaps).toEqual([{
      source: "amphora-stock",
      variants: [V],
      gap: "unreadable",
      failure: { kind: "amphora-http", status: 503 },
    }]);
  });

  it("a decision is not a gap: a cancelled submission refuses with unreadable null", async () => {
    const s = await seeded();
    await q(`UPDATE return_submissions SET holder = 'cancellation' WHERE id = $1`, [s.id]);
    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1])).toMatchObject({ kind: "held", gaps: [] });
  });
});

describe("operationsTouchingRows — every operation on the rows, whatever the binding (review F6)", () => {
  const ledger = () => import("@/lib/settlement/ledger");
  async function reconciled(orderId: string, members: number[]) {
    const [{ id }] = await q(
      `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents,
         outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
         stripe_charge_cents, waived_cents, owed_cents, residual_cents)
       VALUES ($1, 'reconciled', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) RETURNING id`,
      [orderId]
    );
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state, amount_cents, currency)
       VALUES (gen_random_uuid(), $1, 'process_refund', $2, $3, '{"kind":"reconciliation"}'::jsonb, 'done', 4500, 'EUR')`,
      [id, `money:${id}:${members.join(",")}`, `{${members.join(",")}}`]
    );
    return String(id);
  }

  it("shows a reconciled submission's operation on a row the accepted submission also holds", async () => {
    const s = await seeded({ lines: [line(1)] });
    const rec = await reconciled(s.orderId, [1]);
    const { operationsTouchingRows } = await ledger();
    const ops = await operationsTouchingRows([1]);
    expect(ops.map((o) => [o.submissionId, o.submissionState, o.members])).toEqual([[rec, "reconciled", [1]]]);
  });

  it("shows a cancelled submission's operations by its line membership, not only by the op's members", async () => {
    const s = await seeded({ lines: [line(1), line(2)] });
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state, amount_cents, currency)
       VALUES (gen_random_uuid(), $1, 'process_refund', $2, '{2}', '{}'::jsonb, 'rejected', 4500, 'EUR')`,
      [s.id, `money:${s.id}:2`]
    );
    await q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [s.id]);
    const { operationsTouchingRows } = await ledger();
    expect((await operationsTouchingRows([1])).map((o) => [o.submissionId, o.submissionState, o.members])).toEqual([
      [s.id, "cancelled", [2]],
    ]);
  });

  it("an unrelated row sees nothing", async () => {
    const s = await seeded({ lines: [line(1)] });
    await reconciled(s.orderId, [1]);
    const { operationsTouchingRows } = await ledger();
    expect(await operationsTouchingRows([99])).toEqual([]);
  });
});

describe("operationsTouchingRows — the ledger's execution eligibility, read with claim's own SQL (Codex P1)", () => {
  const ledger = () => import("@/lib/settlement/ledger");
  async function op(submissionId: string, scope: string, kind: string, request: string, after: string | null = null) {
    const [{ id }] = await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state, after, amount_cents, currency)
       VALUES (gen_random_uuid(), $1, $2, $3, '{1}', $4::jsonb, 'pending', $5, 0, 'EUR') RETURNING id`,
      [submissionId, kind, scope, request, after]
    );
    return String(id);
  }

  it("a plain accepted submission is eligible: no blocking hold, no holder, no legacy shape", async () => {
    const s = await seeded({ lines: [line(1)] });
    await op(s.id, "money:a", "process_refund", '{"kind":"process_refund"}');
    const [o] = await (await ledger()).operationsTouchingRows([1]);
    expect(o.eligibility).toEqual({ blockingHolds: [], holder: null, legacyShape: false });
  });

  it("an open hold and a hold resolved by hand block; a released one does not; the holder is read", async () => {
    const s = await seeded({ lines: [line(1)] });
    await op(s.id, "money:a", "process_refund", '{"kind":"process_refund"}');
    const holds = await import("@/lib/settlement/holdResolution");
    const opened = await holds.openHold(sys, s.id, { by: "santi", evidence: "paid by hand" }, { write: true });
    if (!opened.ok) throw new Error(opened.reason);
    const [{ id: holdId }] = await q(`SELECT id FROM settlement_holds WHERE submission_id=$1`, [s.id]);
    const read = async () => (await (await ledger()).operationsTouchingRows([1]))[0].eligibility;
    expect(await read()).toMatchObject({ blockingHolds: [{ id: holdId, cause: "operator", resolution: null }] });
    expect((await holds.resolveHold(sys, holdId, { verb: "take", by: "santi", evidence: "x" }, { write: true })).ok).toBe(true);
    expect(await read()).toMatchObject({ holder: "manual" });
    expect((await holds.resolveHold(sys, holdId, { verb: "done", by: "santi", evidence: "refunded" }, { write: true })).ok).toBe(true);
    expect((await read()).blockingHolds).toEqual([{ id: holdId, cause: "operator", resolution: "manual" }]);
  });

  it("a released hold blocks nothing", async () => {
    const s = await seeded({ lines: [line(1)] });
    await op(s.id, "money:a", "process_refund", '{"kind":"process_refund"}');
    const holds = await import("@/lib/settlement/holdResolution");
    const opened = await holds.openHold(sys, s.id, { by: "santi", evidence: "check" }, { write: true });
    if (!opened.ok) throw new Error(opened.reason);
    const [{ id: holdId }] = await q(`SELECT id FROM settlement_holds WHERE submission_id=$1`, [s.id]);
    expect((await holds.resolveHold(sys, holdId, { verb: "release", by: "santi", evidence: "fine" }, { write: true })).ok).toBe(true);
    expect((await (await ledger()).operationsTouchingRows([1]))[0].eligibility).toEqual({ blockingHolds: [], holder: null, legacyShape: false });
  });

  it("legacy shapes are classified from the frozen request, as claim refuses them", async () => {
    const s = await seeded({ lines: [line(1)] });
    const oldExchange = await op(s.id, "exchange:a", "exchange_order", '{"kind":"exchange_order","variables":{"options":{}}}');
    await op(s.id, "money:a", "process_refund", '{"kind":"process_refund"}'); // not gated on the exchange
    await op(s.id, "money:b", "process_refund", '{"kind":"process_refund"}', oldExchange); // gated on it
    const ops = await (await ledger()).operationsTouchingRows([1]);
    expect(ops.map((o) => [o.scopeKey, o.eligibility.legacyShape])).toEqual([
      ["exchange:a", true], ["money:a", true], ["money:b", false],
    ]);
  });
});

describe("protected submissions — read by their own ids, even when the outstanding query drops them (review F2)", () => {
  const deps = { feeTable: async () => ({}), variantFacts: async () => new Map() };
  async function settledByHand(lines = [line(1)]) {
    const s = await seeded({ lines });
    const holds = await import("@/lib/settlement/holdResolution");
    const opened = await holds.openHold(sys, s.id, { by: "santi", evidence: "paid by hand" }, { write: true });
    if (!opened.ok) throw new Error(opened.reason);
    const [{ id: holdId }] = await q(`SELECT id FROM settlement_holds WHERE submission_id=$1`, [s.id]);
    return { s, holdId: String(holdId), holds };
  }
  const finish = async (holds: any, holdId: string) => {
    expect((await holds.resolveHold(sys, holdId, { verb: "take", by: "santi", evidence: "x" }, { write: true })).ok).toBe(true);
    expect((await holds.resolveHold(sys, holdId, { verb: "done", by: "santi", evidence: "refunded in Shopify" }, { write: true })).ok).toBe(true);
  };
  const judge = async (entry: { submissionId: string; expectedHoldId: string | null }) => {
    const { judgeProtection } = await import("@/lib/server/protectedSubmissions");
    const { readProtectedEvidence } = await import("@/lib/server/protectedSubmissionsRead");
    return judgeProtection(entry, await readProtectedEvidence(entry, deps));
  };

  it("a hand-settled submission whose order the outstanding query no longer returns is shown, and protected", async () => {
    const { s, holdId, holds } = await settledByHand();
    await finish(holds, holdId);

    const { getOrdersWithUnsettledReturns } = await import("@/db/queries");
    expect((await getOrdersWithUnsettledReturns()).map((o) => o.id)).not.toContain(s.orderId);

    const verdict = await judge({ submissionId: s.id, expectedHoldId: holdId });
    expect(verdict.problems).toEqual([]);
    expect(verdict.evidence).toMatchObject({
      submission: { id: s.id, orderId: s.orderId, state: "accepted" },
      hold: { id: holdId, submissionId: s.id, resolution: "manual", resolvedAt: expect.any(String) },
      lines: [{ productsorderId: 1, refunded: true }],
      admission: { kind: "held", holdId },
    });
  });

  it("a hold still open (taken, not done) is not protection", async () => {
    const { s, holdId, holds } = await settledByHand();
    expect((await holds.resolveHold(sys, holdId, { verb: "take", by: "santi", evidence: "x" }, { write: true })).ok).toBe(true);
    expect((await judge({ submissionId: s.id, expectedHoldId: holdId })).problems).toEqual([
      "hold not resolved by hand (resolution none)",
      "lines not marked refunded: 1",
    ]);
  });

  it("a hold id that is not the submission's, a missing hold, or no hold id given is never protection", async () => {
    const a = await settledByHand([line(1)]);
    await finish(a.holds, a.holdId);
    const other = await seeded({ orderId: "200", lines: [line(2)] });
    expect((await judge({ submissionId: other.id, expectedHoldId: a.holdId })).problems).toEqual(
      expect.arrayContaining([`hold belongs to submission ${a.s.id}`])
    );
    expect((await judge({ submissionId: a.s.id, expectedHoldId: "00000000-0000-4000-8000-000000000000" })).problems).toEqual([
      "expected hold not found",
      `admission refuses on hold ${a.holdId}, not the expected one`,
    ]);
    expect((await judge({ submissionId: a.s.id, expectedHoldId: null })).problems).toEqual([
      "expected hold id not given",
      `admission refuses on hold ${a.holdId}, not the expected one`,
    ]);
    expect((await judge({ submissionId: "00000000-0000-4000-8000-000000000001", expectedHoldId: a.holdId })).problems).toEqual(
      expect.arrayContaining(["submission not found", `hold belongs to submission ${a.s.id}`])
    );
  });
});

describe("Codex P0-1 — every required read's missing evidence reaches the reconciliation, which is then not COMPLETE", () => {
  const deps = { feeTable: async () => ({}), variantFacts: async () => new Map() };
  const listed = (orderId: string) => ({
    id: `RET ${orderId}1`, order_id: `SHP ${orderId}`, name: `#${orderId}`, external_id: orderId,
    internal_status: "RECEIVED",
    time: null, time_approved: null, time_received: "2026-08-17T12:56:05", time_processed: null, time_carrier_delivered: null,
    carrier: null, carrier_number: null, carrier_url: null, items: [{ sku: "SKU-V", product_id: null, quantity: "1", quantity_received: "1" }],
  });
  /** The real reconciliation over the real preview (real prepareAdmission on PGlite); only Amphora's listing and Shopify's batch reads are stubbed. */
  async function reconcile(orderId: string, previewDeps: typeof deps = deps) {
    const { runReconciliation } = await import("@/lib/server/amphoraReconciliation");
    const { previewAutoApprove } = await import("@/lib/server/autoApprovePreview");
    const { getOrdersWithUnsettledReturns } = await import("@/db/queries");
    const record = listed(orderId) as any;
    return runReconciliation(
      {
        listing: async () => ({ ok: true, records: [record], pages: 1, rawCount: 1, duplicates: 0, pageOf: new Map([[record.id, 1]]) }),
        outstandingOrders: async () => (await getOrdersWithUnsettledReturns()) as any,
        ordersByIds: async () => new Map(),
        variantSkus: async (ids) => Object.fromEntries(ids.map((id) => [id, "SKU-V"])),
        shopifyReturnStatuses: async (ids) => Object.fromEntries(ids.map((id) => [id, "OPEN"])),
        shortfallRows: async () => [],
        acceptedAlerts: async () => new Map(),
        preview: (input) => previewAutoApprove({ ...input, graceDays: 0, cap: 25, deps: previewDeps }),
        now: () => new Date("2026-12-14T12:00:00Z"),
        config: { cap: 25, graceDays: 0 },
        protectedList: [],
        readProtected: async () => { throw new Error("none"); },
        operatorHoldRoster: async () => [],
      },
      "abc"
    );
  }
  const admissionGaps = (report: Awaited<ReturnType<typeof reconcile>>) => report.incompleteBecause.filter((w) => w.startsWith("admission evidence"));

  it("Codex P2: a preparation that throws after its first read still reports that read, by its call id", async () => {
    await q(`INSERT INTO orders (id, order_number, shipping_country, email) VALUES ('300', '#300', 'Spain', 'c@example.com')`);
    await q(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity,
         changed, action, confirmed, return_id, return_line_item_id, transaction_id, credit)
       VALUES (31, '300', '7031', 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, 'gid://shopify/Return/1',
               'gid://shopify/ReturnLineItem/31', 'gid://shopify/OrderTransaction/7', false)`
    );
    shopifyReturn([{ productsorderId: 31, quantity: 1, returnLineItemId: "gid://shopify/ReturnLineItem/31", fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/31" }], "300");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const failingFees = { ...deps, feeTable: async (): Promise<never> => { throw new Error("fee table unreachable"); } };
    const report = await reconcile("300", failingFees as any);
    err.mockRestore();
    expect(report.status).toBe("INCOMPLETE");
    expect(report.autoApprove!.orders[0].error).not.toBeNull();
    expect(report.autoApprove!.evidenceCalls.map((c) => [c.source, c.asked, c.outcome])).toEqual([
      ["shopify-return", ["gid://shopify/Return/1"], "answered"],
    ]);
    expect(report.sources.find((s) => s.source === "admission:shopify-return")).toMatchObject({ required: true, attempted: true, calls: 1 });
  });

  it("a Shopify return that answered 'none' is a missing gap; the armed run still refuses", async () => {
    const s = await seeded({ lines: [line(1)] });
    answers.SettlementAdmissionReturn = () => ({ data: { return: null } });
    const report = await reconcile(s.orderId);
    expect(report.status).toBe("INCOMPLETE");
    expect(admissionGaps(report)).toEqual(["admission evidence missing: shopify-return gid://shopify/Return/1 (order 100)"]);
    expect(await admit(sys, s.id, [1])).toEqual({ ok: false, held: "shopify-unreadable:gid://shopify/Return/1" });
  });

  it("a paying order Shopify answered 'none' for is a missing gap; the armed run still refuses", async () => {
    const s = await seeded({ lines: [line(1)], residualCents: 500 });
    answers.SettlementAdmissionPayingOrder = () => ({ data: { order: null } });
    const report = await reconcile(s.orderId);
    expect(report.status).toBe("INCOMPLETE");
    expect(admissionGaps(report)).toEqual(["admission evidence missing: shopify-paying-order 100 (order 100)"]);
    expect(await admit(sys, s.id, [1])).toEqual({ ok: false, held: "no-refund-transaction" });
  });

  it("a failed database read of the payment root is an unreadable gap — the armed refusal is unchanged", async () => {
    const s = await seeded({ lines: [line(1)] });
    await q(`INSERT INTO orders (id, order_number) VALUES ('50', '#50')`);
    await q(`UPDATE orders SET exchange_of = '50' WHERE id = $1`, [s.orderId]);
    dbReads.failOrderLookup = true;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const report = await reconcile(s.orderId);
    expect(report.status).toBe("INCOMPLETE");
    expect(admissionGaps(report)).toEqual(["admission evidence unreadable: db-payment-root 100 (order 100)"]);
    // The read ended normally, but obtained no evidence: the source is incomplete (Codex P2).
    expect(report.autoApprove!.evidenceCalls.filter((c) => c.source === "db-payment-root").map((c) => [c.outcome, c.evidence])).toEqual([["answered", "incomplete"]]);
    expect(report.sources.find((x) => x.source === "admission:db-payment-root")).toMatchObject({ required: true, attempted: true, calls: 1, complete: false });
    expect(await admit(sys, s.id, [1])).toEqual({ ok: false, held: "root-unresolvable" });
    err.mockRestore();
  });

  it("a PROVEN invalid payment root (an exchange_of cycle) is a decision: held, and no gap", async () => {
    const s = await seeded({ lines: [line(1)] });
    await q(`INSERT INTO orders (id, order_number, exchange_of) VALUES ('50', '#50', $1)`, [s.orderId]);
    await q(`UPDATE orders SET exchange_of = '50' WHERE id = $1`, [s.orderId]);
    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1], deps)).toMatchObject({
      kind: "held",
      reason: "root-unresolvable",
      gaps: [],
    });
    const report = await reconcile(s.orderId);
    expect(admissionGaps(report)).toEqual([]);
    expect(report.autoApprove!.orders[0].submissions[0]).toMatchObject({ outcome: "held", heldReason: "root-unresolvable", gaps: [] });
    // A proven cycle is complete evidence of a relationship that cannot pay: the source is complete,
    // consistent with the report's verdict (Codex P2).
    expect(report.autoApprove!.evidenceCalls.filter((c) => c.source === "db-payment-root").map((c) => [c.outcome, c.evidence])).toEqual([["answered", "complete"]]);
    expect(report.sources.find((x) => x.source === "admission:db-payment-root")).toMatchObject({ required: true, attempted: true, calls: 1, complete: true });
    expect(report.sources.filter((x) => x.source.startsWith("admission:") && !x.complete)).toEqual([]);
    expect(report.status).toBe("COMPLETE");
    expect(await admit(sys, s.id, [1])).toEqual({ ok: false, held: "root-unresolvable" });
  });
});

describe("Codex P2 — admission reports every evidence read it actually made, each with its own window", () => {
  it("a refund on a replacement order: the return, the payment root, the paying order — in order, windows nested in the call", async () => {
    const s = await seeded({ lines: [line(1)] });
    await q(`INSERT INTO orders (id, order_number) VALUES ('50', '#50')`);
    await q(`UPDATE orders SET exchange_of = '50' WHERE id = $1`, [s.orderId]);
    answers.SettlementAdmissionPayingOrder = () => ({ data: { order: null } });
    const { prepareAdmission } = await admission();
    const t0 = new Date().toISOString();
    const prepared = await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1]);
    const t1 = new Date().toISOString();
    expect(prepared.reads.map((r) => [r.source, r.asked])).toEqual([
      ["shopify-return", ["gid://shopify/Return/1"]],
      ["db-payment-root", [s.orderId]],
      ["shopify-paying-order", ["50"]],
    ]);
    for (const r of prepared.reads) {
      expect(r.startedAt >= t0 && r.finishedAt <= t1 && r.startedAt <= r.finishedAt).toBe(true);
    }
  });

  it("each call has its own id: two reads of the same return in two preparations are two calls", async () => {
    const s = await seeded({ lines: [line(1)] });
    const { prepareAdmission } = await admission();
    const one = await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1]);
    const two = await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1]);
    expect(one.reads[0].callId).not.toBe(two.reads[0].callId);
    expect(one.reads[0].callId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("a refusal before any read reports none", async () => {
    const s = await seeded();
    await q(`UPDATE return_submissions SET holder = 'cancellation' WHERE id = $1`, [s.id]);
    const { prepareAdmission } = await admission();
    expect((await prepareAdmission({ kind: "persisted", submissionId: s.id }, [1])).reads).toEqual([]);
  });
});

describe("readOperatorHoldRoster — the authoritative roster, from settlement_holds alone (Codex P0-2)", () => {
  it("every operator hold opened at or after 2026-11-25T17:39:24Z, by full ids — not other causes, not older ones", async () => {
    const holds = await import("@/lib/settlement/holdResolution");
    const a = await seeded({ orderId: "100", lines: [line(1)] });
    const b = await seeded({ orderId: "200", lines: [line(2)] });
    const c = await seeded({ orderId: "300", lines: [exchangeLine(3)] });
    for (const s of [a, b]) {
      const opened = await holds.openHold(sys, s.id, { by: "santi", evidence: "paid by hand" }, { write: true });
      if (!opened.ok) throw new Error(opened.reason);
    }
    // b's operator hold predates the roster; c's hold is a stock shortfall, not an operator's.
    await q(`UPDATE settlement_holds SET created_at = '2026-11-25T17:39:23Z' WHERE submission_id = $1`, [b.id]);
    stock.available[V] = 0;
    shopifyReturn([{ ...exchangeLine(3), productsorderId: 3 }], "300");
    expect(await admit(sys, c.id, [3])).toMatchObject({ ok: false });
    const [{ id: aHold }] = await q(`SELECT id FROM settlement_holds WHERE submission_id = $1`, [a.id]);
    expect((await q(`SELECT cause FROM settlement_holds WHERE submission_id = $1`, [c.id])).map((r) => r.cause)).toEqual(["stock-short"]);

    const { readOperatorHoldRoster } = await import("@/lib/server/protectedSubmissionsRead");
    expect(await readOperatorHoldRoster()).toEqual([
      { holdId: String(aHold), submissionId: a.id, createdAt: expect.any(String), resolution: null, resolvedAt: null },
    ]);
  });
});

describe("Codex P1 — a prospective exchange's stock check sees the demand the simulated run already accepted", () => {
  const deps = { feeTable: async () => ({}), variantFacts: async () => new Map() };
  /** One confirmed pre-S1 exchange row (CAMBIO for V) per order, each on its own Shopify return, no submission. */
  async function legacyExchange(orderId: string, po: number) {
    await q(`INSERT INTO orders (id, order_number, shipping_name, shipping_address1, shipping_zip, shipping_city, shipping_province,
         shipping_country, shipping_phone, email)
       VALUES ($1, $2, 'Ana', 'Calle 1', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'c@example.com')`, [orderId, `#${orderId}`]);
    await q(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity,
         changed, action, new_variant_id, confirmed, return_id, return_line_item_id, transaction_id, credit)
       VALUES ($1, $2, $3, 'p', 't', 'M', 'v', '50.00', 1, false, 'CAMBIO', $4, true, $5, $6, 'gid://shopify/OrderTransaction/7', false)`,
      [po, orderId, String(7000 + po), V, `gid://shopify/Return/${orderId}`, `gid://shopify/ReturnLineItem/${po}`]
    );
  }
  const rowOf: Record<string, { orderId: string; po: number }> = {};
  function shopifyReturns() {
    answers.SettlementAdmissionReturn = (variables: { id: string }) => {
      const { orderId, po } = rowOf[variables.id];
      return {
        data: {
          return: {
            id: variables.id,
            status: "OPEN",
            exchangeLineItems: { nodes: [] },
            returnLineItems: {
              pageInfo: { hasNextPage: false },
              nodes: [{ id: `gid://shopify/ReturnLineItem/${po}`, quantity: 1, processedQuantity: 0, fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${po}` } }],
            },
            reverseFulfillmentOrders: {
              pageInfo: { hasNextPage: false },
              nodes: [{ lineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: `gid://shopify/ReverseFulfillmentOrderLineItem/${po}`, totalQuantity: 1, fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${po}` } }] } }],
            },
            order: { id: `gid://shopify/Order/${orderId}`, customer: { id: "gid://shopify/Customer/9" }, totalPriceSet: null },
          },
        },
      };
    };
  }
  const received = (orderId: string) => ({
    amphoraReturnId: `RET ${orderId}`, orderId, viaExternalId: true,
    ret: {
      id: `RET ${orderId}`, order_id: `SHP ${orderId}`, name: `#${orderId}`, external_id: orderId, internal_status: "RECEIVED",
      time: null, time_approved: null, time_received: "2026-08-17T12:56:05", time_processed: null, time_carrier_delivered: null,
      carrier: null, carrier_number: null, carrier_url: null, items: [{ sku: "SKU-V", product_id: null, quantity: "1", quantity_received: "1" }],
    } as any,
  });
  async function preview(cap: number) {
    const { previewAutoApprove } = await import("@/lib/server/autoApprovePreview");
    const orders = [
      { id: "300", orderNumber: "#300", products: [{ id: 31, variant_id: "v", quantity: 1, return_id: "gid://shopify/Return/300", refunded: false, confirmed: true }] },
      { id: "400", orderNumber: "#400", products: [{ id: 41, variant_id: "v", quantity: 1, return_id: "gid://shopify/Return/400", refunded: false, confirmed: true }] },
    ];
    return previewAutoApprove({
      orders,
      amphoraByOrderId: new Map([["300", received("300")], ["400", received("400")]]),
      shopifyReturnStatus: { "gid://shopify/Return/300": "OPEN", "gid://shopify/Return/400": "OPEN" },
      skusById: { v: "SKU-V" },
      now: new Date("2026-12-14T12:00:00Z"),
      graceDays: 0,
      cap,
      deps,
    });
  }
  beforeEach(async () => {
    await legacyExchange("300", 31);
    await legacyExchange("400", 41);
    rowOf["gid://shopify/Return/300"] = { orderId: "300", po: 31 };
    rowOf["gid://shopify/Return/400"] = { orderId: "400", po: 41 };
    shopifyReturns();
    stock.available[V] = 1;
  });

  it("uncapped: the second exchange for the last unit is short, because the first one's recorded submission promised it", async () => {
    const report = await preview(25);
    const [first, second] = report.orders.map((o) => o.submissions[0]);
    expect(first).toMatchObject({ outcome: "plan", simulatedEarlier: [], acceptedDemand: [{ variantGid: V, quantity: 1 }] });
    expect(second).toMatchObject({ outcome: "stock-short", stockSimulated: true, simulatedEarlier: ["prospective:300:31"] });
    expect(second.stockShort).toEqual([expect.objectContaining({ need: 1, available: 1, earlier: 1 })]);
    // Each alone would plan: only the simulated acceptance order makes the second short.
    const { prepareAdmission } = await admission();
    expect(await prepareAdmission({ kind: "prospective-legacy", orderId: "400", rowIds: [41] }, [41], deps)).toMatchObject({ kind: "plan" });
  });

  it("capped: the forecast simulates its own acceptance order — with cap 1 only the first is admitted, and it alone holds the unit", async () => {
    const report = await preview(1);
    expect(report.forecast.admissions.map((a) => [a.orderId, a.submission.outcome, a.submission.simulatedEarlier])).toEqual([
      ["300", "plan", []],
    ]);
    // The uncapped walk's demand does not leak into the capped one, nor the reverse.
    expect(report.orders[1].submissions[0]).toMatchObject({ outcome: "stock-short", simulatedEarlier: ["prospective:300:31"] });
  });

  it("a failed prospective stock read is held, and still says its coverage was simulated", async () => {
    stock.failure = { kind: "amphora-http", status: 503 };
    const report = await preview(25);
    expect(report.orders[0].submissions[0]).toMatchObject({
      source: "prospective-legacy", outcome: "held", heldReason: "stock-unreadable:amphora-http:503", stockSimulated: true,
    });
  });

  it("capped: the row past the cap is listed as not reached, with no outcome predicted for it", async () => {
    const report = await preview(1);
    expect(report.forecast.notReached).toEqual([{ order: "#400", orderId: "400", rows: [41] }]);
    expect(report.forecast).not.toHaveProperty("contingent");
  });
});
