// W4 (plan 2026-12-15 rev 4.2 Q2 = A, rev 4.3 #2–#7/#10, rev 4.6 S1–S3): an
// operator approves the terms of ONE legacy basket D4 holds, as an accepted
// legacy submission with the STATED terms and its authority in
// legacy_terms_approvals / legacy_terms_funding — never settlement_approvals.
//
// PGlite with the real settlement migrations (0016b included). Shopify is
// mocked at its transport (the same SettlementAdmissionReturn answer serves
// W4's eligibility read and admission's), the variant facts and the Stripe
// listing are the command's deps, Amphora stock at its module boundary.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { sys, vid } from "./support/verified";
import { configureShopify } from "./support/serviceEnv";
import { absent, fact, factsOf } from "./support/facts";
import type { StripeSession, StripeSessions } from "@/lib/settlement/legacyFunding";
import type { TermsApprovalArgs, TermsApprovalDeps } from "@/lib/settlement/legacyTermsApproval";
import { VariantFactsUnreadable, type VariantFacts } from "@/lib/variantFacts";

configureShopify();

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
// `hooks.beforeTransact` runs once, just before the next write transaction:
// the window between the command's last read and its guarded write.
const hooks = vi.hoisted(() => ({ beforeTransact: null as null | (() => Promise<void>) }));
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({
      default: env.db,
      transact: async (s: any) => {
        const h = hooks.beforeTransact;
        hooks.beforeTransact = null;
        if (h) await h();
        return env.transact(s);
      },
      readQuery: (s: any) => env.readQuery(s),
    }))()
  )
);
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
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as any, reads: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;

const ORDER = "100";
const RETURN = "gid://shopify/Return/9";
const V = "gid://shopify/ProductVariant/42";
const RLI = (id: number) => `gid://shopify/ReturnLineItem/${id}`;
const FLI = (id: number) => `gid://shopify/FulfillmentLineItem/${id}`;

type Seed = { action?: string | null; price?: string; quantity?: number; credit?: boolean; newVariant?: string | null; order?: string; ret?: string };

/** A confirmed pre-S1 row of order 100's return R9, held by D4. */
async function seedRow(id: number, o: Seed = {}) {
  const order = o.order ?? ORDER;
  await q(
    `INSERT INTO orders (id, order_number, shipping_name, shipping_address1, shipping_zip, shipping_city, shipping_province,
       shipping_country, shipping_phone, email, return_method)
     VALUES ($1, $2, 'Ana', 'Calle 1', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'c@example.com', 'CORREOS')
     ON CONFLICT DO NOTHING`,
    [order, `#${order}`]
  );
  const action = o.action === undefined ? "DEVOLUCIÓN" : o.action;
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
       quantity, changed, action, confirmed, return_id, return_line_item_id, refunded, credit, transaction_id, new_variant_id)
     VALUES ($1, $2, $3, '1', 't', 'M', '11', $4, $5, false, $6, true, $7, $8, false, $9, 'gid://shopify/OrderTransaction/7', $10)`,
    [
      id,
      order,
      String(700 + id),
      o.price ?? "50.00",
      o.quantity ?? 1,
      action,
      o.ret ?? RETURN,
      RLI(id),
      o.credit ?? false,
      o.newVariant === undefined ? (action === "CAMBIO" ? "42" : null) : o.newVariant,
    ]
  );
}

/** Shopify's return R9: OPEN, unprocessed, one line per row (quantity from the row). */
function shopifyReturn(
  lines: Array<{ id: number; quantity?: number; processed?: number }>,
  over: { exchange?: boolean; order?: string; status?: string } = {}
) {
  answers.SettlementAdmissionReturn = () => ({
    data: {
      return: {
        id: RETURN,
        status: over.status ?? "OPEN",
        exchangeLineItems: { nodes: over.exchange ? [{ id: "gid://shopify/ExchangeLineItem/1" }] : [] },
        returnLineItems: {
          pageInfo: { hasNextPage: false },
          nodes: lines.map((l) => ({
            id: RLI(l.id),
            quantity: l.quantity ?? 1,
            processedQuantity: l.processed ?? 0,
            fulfillmentLineItem: { id: FLI(l.id) },
          })),
        },
        reverseFulfillmentOrders: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              lineItems: {
                pageInfo: { hasNextPage: false },
                nodes: lines.map((l) => ({
                  id: `gid://shopify/ReverseFulfillmentOrderLineItem/${l.id}`,
                  totalQuantity: l.quantity ?? 1,
                  fulfillmentLineItem: { id: FLI(l.id) },
                })),
              },
            },
          ],
        },
        order: { id: `gid://shopify/Order/${over.order ?? ORDER}`, customer: { id: "gid://shopify/Customer/9" }, totalPriceSet: null },
      },
    },
  });
  answers.SettlementAdmissionPayingOrder = (v: any) => ({
    data: {
      order: {
        id: v.id,
        totalPriceSet: null,
        transactions: [
          { id: "gid://shopify/OrderTransaction/7", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: { shopMoney: { amount: "100.00" } } },
        ],
      },
    },
  });
}

const paidSession = (id: string, amount: number, meta: Record<string, string> | null = { id: ORDER }, currency = "eur"): StripeSession => ({
  id,
  payment_status: "paid",
  amount_total: amount,
  currency,
  metadata: meta,
});

const world = vi.hoisted(() => ({
  facts: null as unknown,
  factsThrow: false,
  factReads: 0,
  sessions: { ok: true, sessions: [] } as unknown,
}));

const deps: TermsApprovalDeps = {
  variantFacts: async () => {
    world.factReads += 1;
    if (world.factsThrow) throw new VariantFactsUnreadable("timeout");
    return world.facts as VariantFacts;
  },
  stripeSessions: async () => world.sessions as StripeSessions,
  reference: {
    feeTable: async () => ({ "*": [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }] }) as any,
    variantFacts: async () => factsOf(),
  },
};

const approve = async (args: TermsApprovalArgs, write = false) => {
  const { approveLegacyTerms } = await import("@/lib/settlement/legacyTermsApproval");
  return approveLegacyTerms(sys, args, deps, { write });
};

/** Dry run, then --write with the digest it printed. */
async function approveAndWrite(args: TermsApprovalArgs) {
  const dry = await approve(args);
  if (!dry.ok || dry.kind !== "dry") throw new Error(`dry refused: ${JSON.stringify(dry)}`);
  return approve({ ...args, terms: dry.digest }, true);
}

const base = (pay: string[], over: Partial<TermsApprovalArgs> = {}): TermsApprovalArgs => ({
  order: ORDER,
  return: RETURN,
  pay,
  evidence: "Santi, 17 Dec: customer emailed, goods resaleable",
  by: "santi",
  ...over,
});

/** Every table W4 (or a mistaken writer) could touch, counted. */
const written = async () => ({
  submissions: Number((await q(`SELECT count(*)::int AS n FROM return_submissions`))[0].n),
  lines: Number((await q(`SELECT count(*)::int AS n FROM submission_lines`))[0].n),
  approvals: Number((await q(`SELECT count(*)::int AS n FROM legacy_terms_approvals`))[0].n),
  funding: Number((await q(`SELECT count(*)::int AS n FROM legacy_terms_funding`))[0].n),
  settlementApprovals: Number((await q(`SELECT count(*)::int AS n FROM settlement_approvals`))[0].n),
  ops: Number((await q(`SELECT count(*)::int AS n FROM settlement_operations`))[0].n),
});

beforeAll(async () => {
  await env.ready;
});

beforeEach(async () => {
  await env.reset();
  for (const k of Object.keys(answers)) delete answers[k];
  world.facts = factsOf(fact(42, 2, { status: "ACTIVE" }));
  world.factsThrow = false;
  world.factReads = 0;
  world.sessions = { ok: true, sessions: [] };
  hooks.beforeTransact = null;
  (await import("./support/amphoraStockMock")).resetStock(stock);
});

describe("refusals: each typed, the whole basket or nothing, zero rows written", () => {
  beforeEach(async () => {
    await seedRow(1);
    await seedRow(2, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
  });

  const refusal = async (args: TermsApprovalArgs, reason: string | RegExp) => {
    const before = await written();
    const out = await approve(args);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    if (typeof reason === "string") expect(out.reason).toBe(reason);
    else expect(out.reason).toMatch(reason);
    // A refused --write writes nothing either.
    const asWrite = await approve({ ...args, terms: "0".repeat(64) }, true);
    expect(asWrite.ok).toBe(false);
    expect(await written()).toEqual(before);
  };

  it.each([
    ["missing --order", base(["1=0", "2=0"], { order: undefined }), "missing --order"],
    ["missing --return", base(["1=0", "2=0"], { return: undefined }), "missing --return"],
    ["missing --evidence", base(["1=0", "2=0"], { evidence: "  " }), "missing --evidence"],
    ["a non-integer cents", base(["1=4.5", "2=0"]), /--pay must be/],
    ["out-of-range cents", base(["1=2147483648", "2=0"]), /--pay must be/],
    ["the same row twice in --pay", base(["1=0", "1=10", "2=0"]), "duplicate-line:1"],
    ["the same row twice in --funded", base(["1=0", "2=0"], { funded: ["2=1", "2=2"], stripeSession: ["cs_a"] }), "duplicate-line:2"],
    ["--funded for a row not in --pay", base(["1=0", "2=0"], { funded: ["3=1"], stripeSession: ["cs_a"] }), "funded-not-in-basket:3"],
    ["a session named twice", base(["1=0", "2=0"], { funded: ["2=1"], stripeSession: ["cs_a", "cs_a"] }), "duplicate-session:cs_a"],
    ["--stripe-session without --funded", base(["1=0", "2=0"], { stripeSession: ["cs_a"] }), "--stripe-session without --funded"],
  ])("arguments: %s", async (_l, args, reason) => {
    await refusal(args, reason);
  });

  it("an id of another order is no-such-line (the order is the credential)", async () => {
    await seedRow(5, { order: "200" });
    await refusal(base(["1=0", "2=0", "5=0"]), "no-such-line:5");
  });

  it("population: the basket D4 holds, exactly", async () => {
    await refusal(base(["1=0"]), "basket-mismatch: missing 2 extra -");
    await refusal(base(["1=0", "2=0"], { return: "gid://shopify/Return/77" }), "return-mismatch: the basket is on gid://shopify/Return/9");
    await q(`UPDATE productsorder SET refunded = true WHERE id = 1`);
    await refusal(base(["1=0", "2=0"]), "already-refunded");
    await q(`UPDATE productsorder SET refunded = false, confirmed = false WHERE id = 1`);
    await refusal(base(["1=0", "2=0"]), "not-confirmed");
  });

  it("population: a row the reconciliation stands on is held reconciliation-*", async () => {
    const [{ id }] = await q(
      `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents,
         outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
         stripe_charge_cents, waived_cents, owed_cents, residual_cents)
       VALUES ('100', 'reconciled', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) RETURNING id`
    );
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
       VALUES (gen_random_uuid(), $1, 'process_refund', $2, '{1}', '{"kind":"reconciliation"}'::jsonb, 'done')`,
      [id, `money:${id}:1`]
    );
    await refusal(base(["1=0", "2=0"]), "reconciliation-done");
  });

  it("structure: legacyEligibility's holds verbatim", async () => {
    await q(`UPDATE productsorder SET credit = true WHERE id = 1`);
    await refusal(base(["1=0", "2=0"]), "legacy-mixed-tender");
    await q(`UPDATE productsorder SET credit = false WHERE id = 1`);
    shopifyReturn([{ id: 1 }]);
    await refusal(base(["1=0", "2=0"]), "return-line-missing:2");
    delete answers.SettlementAdmissionReturn;
    await refusal(base(["1=0", "2=0"]), `shopify-unreadable:${RETURN}`);
  });

  it("amounts: pay above the returned value, an unparseable price, funding on a refund row", async () => {
    await refusal(base(["1=5001", "2=0"]), "pay-exceeds-returned:1");
    await q(`UPDATE productsorder SET price = 'abc' WHERE id = 1`);
    await refusal(base(["1=0", "2=0"]), "invalid-input:1");
    await q(`UPDATE productsorder SET price = '50.00' WHERE id = 1`);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000)] };
    await refusal(base(["1=0", "2=0"], { funded: ["1=100"], stripeSession: ["cs_a"] }), "funded-not-exchange:1");
  });

  it("exchange readiness on the return (rev 4.3 #6)", async () => {
    shopifyReturn([{ id: 1 }, { id: 2 }], { exchange: true });
    await refusal(base(["1=0", "2=0"]), "native-exchange");
    shopifyReturn([{ id: 1 }, { id: 2, quantity: 2 }]);
    await refusal(base(["1=0", "2=0"]), "return-quantity:2");
    shopifyReturn([{ id: 1, processed: 1 }, { id: 2 }]);
    await refusal(base(["1=0", "2=0"]), "return-line-processed:1");
  });

  it("two rows on one return line are refused", async () => {
    await q(`UPDATE productsorder SET return_line_item_id = $1 WHERE id = 2`, [RLI(1)]);
    shopifyReturn([{ id: 1 }]);
    await refusal(base(["1=0", "2=0"]), "duplicate-return-line:2");
  });

  it("replacement facts: absent, unreadable", async () => {
    world.facts = factsOf(absent(42));
    await refusal(base(["1=0", "2=0"]), "replacement-absent:2");
    world.factsThrow = true;
    await refusal(base(["1=0", "2=0"]), "shopify-unreadable:variant-facts");
  });

  it("funding: no paid session → --funded is refused; unattributed → unresolved; listing unreadable → unresolved", async () => {
    world.sessions = { ok: true, sessions: [] };
    await refusal(base(["1=0", "2=0"], { funded: ["2=100"], stripeSession: ["cs_a"] }), "funding-not-paid:2");
    world.sessions = { ok: true, sessions: [paidSession("cs_x", 1000, null)] };
    await refusal(base(["1=0", "2=0"]), /^funding-unresolved: paid Stripe session\(s\) cs_x name no order/);
    world.sessions = { ok: false, error: "timeout" };
    await refusal(base(["1=0", "2=0"]), /^funding-unresolved: Stripe sessions unreadable/);
  });

  it("funding: paid sessions for the order → every exchange row states it, sessions exact, EUR, within budget", async () => {
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000), paidSession("cs_b", 500)] };
    await refusal(base(["1=0", "2=0"]), "funding-missing:2");
    await refusal(base(["1=0", "2=0"], { funded: ["2=100"], stripeSession: ["cs_a"] }), /^funding-sessions-mismatch/);
    await refusal(base(["1=0", "2=0"], { funded: ["2=1501"], stripeSession: ["cs_a", "cs_b"] }), "funding-exceeds-paid:2");
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000, { id: ORDER }, "usd")] };
    await refusal(base(["1=0", "2=0"], { funded: ["2=100"], stripeSession: ["cs_a"] }), "funding-currency:cs_a");
  });

  it("funding: a session a decision binds to a line outside the basket is refused", async () => {
    await seedRow(8, { ret: "gid://shopify/Return/10" });
    await q(
      `INSERT INTO reconciliation_effect_decisions (effect_id, verdict, productsorder_id, decided_by, evidence)
       VALUES ('cs_a', 'binds', 8, 'santi', 'paid the other return')`
    );
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000, null)] };
    await refusal(base(["1=0", "2=0"], { funded: ["2=100"], stripeSession: ["cs_a"] }), "funding-bound-elsewhere:cs_a");
  });

  it("--write needs the digest of the dry run: a different one is terms-changed", async () => {
    const out = await approve({ ...base(["1=0", "2=0"]), terms: "f".repeat(64) }, true);
    expect(out).toMatchObject({ ok: false, reason: "terms-changed: re-run the dry run" });
    expect(await approve(base(["1=0", "2=0"]), true)).toMatchObject({ ok: false, reason: "terms-changed: re-run the dry run" });
    expect((await written()).submissions).toBe(0);
  });
});

describe("the stated terms are what the submission carries", () => {
  it("a refund basket: each row's stated pay, fee 0, owed = Σ pay, residual 0, carried = returned − pay", async () => {
    await seedRow(1);
    await seedRow(2, { price: "30.00" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    const dry = await approve(base(["1=4000", "2=0"]));
    expect(dry).toMatchObject({ ok: true, kind: "dry" });
    expect(await written()).toMatchObject({ submissions: 0, approvals: 0 });

    const out = await approveAndWrite(base(["1=4000", "2=0"]));
    expect(out).toMatchObject({ ok: true, kind: "written" });
    const [s] = await q(`SELECT * FROM return_submissions`);
    expect(s).toMatchObject({
      state: "accepted", provenance: "legacy", tender: "refund", charged_fee_cents: 0, returned_value_cents: 8000,
      replacement_value_cents: 4000, net_cents: 4000, stripe_charge_cents: 0, owed_cents: 4000, residual_cents: 0,
    });
    const lines = await q(`SELECT productsorder_id, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents,
                                  fulfillment_line_item_id FROM submission_lines ORDER BY productsorder_id`);
    expect(lines).toEqual([
      { productsorder_id: 1, returned_cents: 5000, replacement_cents: 1000, pay_cents: 4000, stripe_funded_cents: 0, carried_cents: 1000, fulfillment_line_item_id: FLI(1) },
      { productsorder_id: 2, returned_cents: 3000, replacement_cents: 3000, pay_cents: 0, stripe_funded_cents: 0, carried_cents: 3000, fulfillment_line_item_id: FLI(2) },
    ]);
    const audit = await q(`SELECT productsorder_id, return_id, returned_cents, pay_cents, stripe_funded_cents, stripe_sessions, approved_by, evidence
                             FROM legacy_terms_approvals ORDER BY productsorder_id`);
    expect(audit).toEqual([
      { productsorder_id: 1, return_id: RETURN, returned_cents: 5000, pay_cents: 4000, stripe_funded_cents: 0, stripe_sessions: [], approved_by: "santi", evidence: base([]).evidence },
      { productsorder_id: 2, return_id: RETURN, returned_cents: 3000, pay_cents: 0, stripe_funded_cents: 0, stripe_sessions: [], approved_by: "santi", evidence: base([]).evidence },
    ]);
    // Its own authority: never a settlement_approvals row.
    expect((await written()).settlementApprovals).toBe(0);
  });

  it("a credit basket gets no ×1.15: owed is exactly Σ pay", async () => {
    await seedRow(1, { credit: true });
    shopifyReturn([{ id: 1 }]);
    expect(await approveAndWrite(base(["1=5000"]))).toMatchObject({ ok: true, kind: "written" });
    expect((await q(`SELECT tender, owed_cents, net_cents FROM return_submissions`))[0]).toEqual({ tender: "credit", owed_cents: 5000, net_cents: 5000 });
  });

  it("an exchange basket: replacement = returned − pay, the stored variant unchanged; an even swap (pay 0) is accepted", async () => {
    await seedRow(1, { action: "CAMBIO" });
    await seedRow(2, { action: "CAMBIO", price: "40.00" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    expect(await approveAndWrite(base(["1=0", "2=1000"]))).toMatchObject({ ok: true, kind: "written" });
    const lines = await q(`SELECT productsorder_id, action, new_variant_id, replacement_cents, pay_cents, carried_cents FROM submission_lines ORDER BY productsorder_id`);
    expect(lines).toEqual([
      { productsorder_id: 1, action: "CAMBIO", new_variant_id: "42", replacement_cents: 5000, pay_cents: 0, carried_cents: 5000 },
      { productsorder_id: 2, action: "CAMBIO", new_variant_id: "42", replacement_cents: 3000, pay_cents: 1000, carried_cents: 3000 },
    ]);
    expect((await q(`SELECT new_variant_id, action FROM productsorder ORDER BY id`))).toEqual([
      { new_variant_id: "42", action: "CAMBIO" },
      { new_variant_id: "42", action: "CAMBIO" },
    ]);
  });
});

describe("what the ledger does with it — unchanged code", () => {
  it("D4 no longer holds it; admission plans goods with the OPEN gate and ONE exchange order — not the approval branch", async () => {
    await seedRow(1, { action: "CAMBIO" });
    await seedRow(2);
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 900)] };
    const out = await approveAndWrite(base(["1=0", "2=2500"], { funded: ["1=700"], stripeSession: ["cs_a"] }));
    if (!out.ok || out.kind !== "written") throw new Error(JSON.stringify(out));
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    expect(await submissionForRow(vid(ORDER), 1)).toEqual({ ok: true, submissionId: out.submissionId });
    expect(await submissionForRow(vid(ORDER), 2)).toEqual({ ok: true, submissionId: out.submissionId });

    const ledger = await import("@/lib/settlement/ledger");
    // Never admitted on the recovery run without the goods (that is settlement_approvals' branch).
    expect(await ledger.approvalsAwaitingAdmission()).toEqual([]);
    // Its exchange row is open demand until fulfilled.
    expect((await ledger.openExchangeDemand()).map((d) => [d.submissionId, d.variantGid, d.quantity])).toEqual([
      [out.submissionId, "42", 1],
    ]);

    const { prepareAdmission } = await import("@/lib/settlement/admission");
    const prepared = await prepareAdmission({ kind: "persisted", submissionId: out.submissionId }, [1, 2]);
    if (prepared.kind !== "plan") throw new Error(JSON.stringify(prepared));
    const kinds = prepared.ops.map((o: any) => o.kind).sort();
    expect(kinds.filter((k: string) => k === "exchange_order")).toHaveLength(1);
    expect(kinds).toContain("process_goods");
    const exchange = prepared.ops.find((o: any) => o.kind === "exchange_order") as any;
    expect(exchange.request.check.lines).toEqual([
      { sourceProductsorderId: 1, variantGid: V, quantity: 1, stripeFundedCents: 700 },
    ]);
    const money = prepared.ops.filter((o: any) => o.kind === "process_refund");
    expect(money.map((o: any) => [o.members, o.amount_cents])).toEqual([[[2], 2500]]);
  });

  it("a cheaper exchange (pay > 0) is admitted only on receipt and stays open demand — its authority is not settlement_approvals", async () => {
    await seedRow(1, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }]);
    const out = await approveAndWrite(base(["1=1000"]));
    if (!out.ok || out.kind !== "written") throw new Error(JSON.stringify(out));
    const ledger = await import("@/lib/settlement/ledger");
    expect(await ledger.approvalsAwaitingAdmission()).toEqual([]);
    expect((await ledger.openExchangeDemand()).map((d) => d.submissionId)).toEqual([out.submissionId]);
    const { prepareAdmission } = await import("@/lib/settlement/admission");
    const prepared = await prepareAdmission({ kind: "persisted", submissionId: out.submissionId }, [1]);
    if (prepared.kind !== "plan") throw new Error(JSON.stringify(prepared));
    // One replacement order, and the money behind it (the goods ride on the returnProcess).
    expect(prepared.ops.map((o: any) => o.kind).sort()).toEqual(["exchange_order", "process_refund"]);
    // The OPEN gate applies: a return that is no longer OPEN is held, never paid around it.
    shopifyReturn([{ id: 1 }], { status: "CLOSED" });
    expect(await prepareAdmission({ kind: "persisted", submissionId: out.submissionId }, [1])).toMatchObject({
      kind: "held",
      reason: "return-not-open:CLOSED",
    });
  });

  it("a refund with pay 0 plans the goods and no money", async () => {
    await seedRow(1);
    shopifyReturn([{ id: 1 }]);
    const out = await approveAndWrite(base(["1=0"]));
    if (!out.ok || out.kind !== "written") throw new Error(JSON.stringify(out));
    const { prepareAdmission } = await import("@/lib/settlement/admission");
    const prepared = await prepareAdmission({ kind: "persisted", submissionId: out.submissionId }, [1]);
    if (prepared.kind !== "plan") throw new Error(JSON.stringify(prepared));
    expect(prepared.ops.map((o: any) => o.kind)).toEqual(["process_goods"]);
  });

  it("S1 = A: a later return of a cheaper W4 replacement refunds returned − pay + funded, never the original value again", async () => {
    await seedRow(1, { action: "CAMBIO", price: "55.00" });
    shopifyReturn([{ id: 1 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 300)] };
    const out = await approveAndWrite(base(["1=1000"], { funded: ["1=300"], stripeSession: ["cs_a"] }));
    if (!out.ok || out.kind !== "written") throw new Error(JSON.stringify(out));
    // The exchange order done, recorded as settlement records it (ledger.ts recordDone):
    // one replacement line carrying the persisted line's Stripe funding.
    const opId = "6f1e2d3c-0000-4000-8000-000000000002";
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state, effect_ref)
       VALUES ($1, $2, 'exchange_order', $3, '{1}', '{"kind":"exchange_order"}'::jsonb, 'done', 'gid://shopify/Order/555')`,
      [opId, out.submissionId, `exchange:${out.submissionId}`]
    );
    await q(
      `INSERT INTO replacement_lines (exchange_operation_id, source_submission_id, source_productsorder_id, order_id,
         line_item_id, variant_id, quantity, stripe_funded_cents)
       SELECT $1, submission_id, productsorder_id, '555', 'gid://shopify/LineItem/900', new_variant_id, quantity, stripe_funded_cents
         FROM submission_lines WHERE productsorder_id = 1`,
      [opId]
    );
    const { replacementFundingOf } = await import("@/db/replacementLines");
    const funding = await replacementFundingOf({ id: "555", sourceIdentifier: opId });
    expect(funding).toMatchObject({ kind: "funded" });
    if (funding.kind !== "funded") return;
    // 5500 returned − 1000 paid back + 300 funded = 4800, never 5500 + 300.
    expect(funding.funding.lineByLineItem.get("gid://shopify/LineItem/900")).toEqual({ totalCents: 4800, quantity: 1 });
  });
});

describe("funding is one shared budget per session (rev 4.3 #5)", () => {
  it("allocates in id order, stores one row per (line, session), and Σ = the row's funding", async () => {
    await seedRow(1, { action: "CAMBIO" });
    await seedRow(2, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_b", 400), paidSession("cs_a", 500)] };
    const out = await approveAndWrite(base(["1=0", "2=0"], { funded: ["1=600", "2=300"], stripeSession: ["cs_b", "cs_a"] }));
    expect(out).toMatchObject({ ok: true, kind: "written" });
    expect(await q(`SELECT productsorder_id, stripe_session_id, session_amount_cents, funded_cents FROM legacy_terms_funding
                     ORDER BY productsorder_id, stripe_session_id`)).toEqual([
      { productsorder_id: 1, stripe_session_id: "cs_a", session_amount_cents: 500, funded_cents: 500 },
      { productsorder_id: 1, stripe_session_id: "cs_b", session_amount_cents: 400, funded_cents: 100 },
      { productsorder_id: 2, stripe_session_id: "cs_b", session_amount_cents: 400, funded_cents: 300 },
    ]);
    expect(await q(`SELECT productsorder_id, stripe_funded_cents FROM submission_lines ORDER BY productsorder_id`)).toEqual([
      { productsorder_id: 1, stripe_funded_cents: 600 },
      { productsorder_id: 2, stripe_funded_cents: 300 },
    ]);
  });

  it("a session funded by another basket's approval has only what is left (sequential overspend refused)", async () => {
    await seedRow(1, { action: "CAMBIO" });
    await seedRow(3, { action: "CAMBIO", ret: "gid://shopify/Return/10" });
    shopifyReturn([{ id: 1 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000)] };
    expect(await approveAndWrite(base(["1=0"], { funded: ["1=700"], stripeSession: ["cs_a"] }))).toMatchObject({ ok: true });
    // The second basket of the same order draws on the same session.
    answers.SettlementAdmissionReturn = (() => {
      const r3 = { id: 3 };
      shopifyReturn([r3]);
      const inner = answers.SettlementAdmissionReturn;
      return (v: any) => {
        const body = inner(v);
        body.data.return.id = "gid://shopify/Return/10";
        return body;
      };
    })();
    const second = base(["3=0"], { return: "gid://shopify/Return/10", funded: ["3=301"], stripeSession: ["cs_a"] });
    expect(await approve(second)).toMatchObject({ ok: false, reason: "funding-exceeds-paid:3" });
    expect(await approveAndWrite({ ...second, funded: ["3=300"] })).toMatchObject({ ok: true, kind: "written" });
  });

  it("the budget is re-checked under the lock: an allocation made between the dry run and the write is counted", async () => {
    await seedRow(1, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000)] };
    const args = base(["1=0"], { funded: ["1=700"], stripeSession: ["cs_a"] });
    const dry = await approve(args);
    if (!dry.ok || dry.kind !== "dry") throw new Error("dry");
    // Meanwhile scripts/fund-replacement-line.ts takes 400 of the same session.
    hooks.beforeTransact = async () => {
      await q(
        `INSERT INTO replacement_funding_decisions (order_id, source_productsorder_id, stripe_session_id, session_amount_cents, funded_cents, decided_by, evidence)
         VALUES ('555', 99, 'cs_a', 1000, 400, 'santi', 'other line')`
      );
    };
    // The digest still matches (the budget read happens before the hook), so only the SQL guard can refuse.
    const out = await approve({ ...args, terms: dry.digest }, true);
    expect(out).toMatchObject({ ok: false, reason: "legacy-not-recorded: rows changed, re-run the dry run" });
    expect(await written()).toMatchObject({ submissions: 0, lines: 0, approvals: 0, funding: 0 });
  });

  it("fundReplacementLine counts W4's allocations in the same budget", async () => {
    await seedRow(1, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000)] };
    expect(await approveAndWrite(base(["1=0"], { funded: ["1=700"], stripeSession: ["cs_a"] }))).toMatchObject({ ok: true });
    // A reconciled exchange record for another line of the same order, as fund-replacement-line needs it.
    await seedRow(5, { action: "CAMBIO", ret: "gid://shopify/Return/11" });
    const [{ id: rec }] = await q(
      `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents,
         outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
         stripe_charge_cents, waived_cents, owed_cents, residual_cents)
       VALUES ('100', 'reconciled', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) RETURNING id`
    );
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state, effect_ref)
       VALUES (gen_random_uuid(), $1, 'exchange_order', $2, '{5}', $3::jsonb, 'done', 'gid://shopify/Order/777')`,
      [rec, `exchange:${rec}`, JSON.stringify({ kind: "reconciliation", check: { lines: [] } })]
    );
    const { fundReplacementLine } = await import("@/lib/settlement/replacementFunding");
    const readSession = async () => ({ ok: true as const, session: { id: "cs_a", payment_status: "paid", amount_total: 1000, metadata: { id: ORDER } } });
    const out = await fundReplacementLine(
      sys,
      { orderId: "777", productsorderId: 5, stripeSessionId: "cs_a", fundedCents: 301, by: "santi", evidence: "x" },
      readSession,
      { write: false }
    );
    expect(out).toEqual({ ok: false, reason: "301 exceeds what session cs_a has left: 300 of 1000" });
  });
});

describe("the reviewed basket is what is written (rev 4.3 #4)", () => {
  beforeEach(async () => {
    await seedRow(1);
    await seedRow(2, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
  });

  it("a row changed after the dry run → the digest refuses terms-changed", async () => {
    const dry = await approve(base(["1=0", "2=0"]));
    if (!dry.ok || dry.kind !== "dry") throw new Error("dry");
    await q(`UPDATE productsorder SET new_variant_id = '43' WHERE id = 2`);
    world.facts = factsOf(fact(42, 2), fact(43, 2));
    expect(await approve({ ...base(["1=0", "2=0"]), terms: dry.digest }, true)).toMatchObject({ ok: false, reason: "terms-changed: re-run the dry run" });
    expect((await written()).submissions).toBe(0);
  });

  it.each([
    ["the replacement variant", `UPDATE productsorder SET new_variant_id = '43' WHERE id = 2`],
    ["refunded", `UPDATE productsorder SET refunded = true WHERE id = 1`],
    ["the price", `UPDATE productsorder SET price = '49.00' WHERE id = 1`],
  ])("a row's %s changed between the last read and the write → the SQL guard writes nothing", async (_l, change) => {
    const dry = await approve(base(["1=0", "2=0"]));
    if (!dry.ok || dry.kind !== "dry") throw new Error("dry");
    hooks.beforeTransact = async () => {
      await q(change);
    };
    expect(await approve({ ...base(["1=0", "2=0"]), terms: dry.digest }, true)).toMatchObject({
      ok: false,
      reason: "legacy-not-recorded: rows changed, re-run the dry run",
    });
    expect(await written()).toMatchObject({ submissions: 0, lines: 0, approvals: 0 });
  });

  it("a sibling row joining the basket between the last read and the write → nothing written", async () => {
    const dry = await approve(base(["1=0", "2=0"]));
    if (!dry.ok || dry.kind !== "dry") throw new Error("dry");
    hooks.beforeTransact = async () => {
      await seedRow(3);
    };
    expect(await approve({ ...base(["1=0", "2=0"]), terms: dry.digest }, true)).toMatchObject({
      ok: false,
      reason: "legacy-not-recorded: rows changed, re-run the dry run",
    });
    expect((await written()).submissions).toBe(0);
  });

  it("a sibling that joined before the dry run is part of the basket: basket-mismatch", async () => {
    await seedRow(3);
    expect(await approve(base(["1=0", "2=0"]))).toMatchObject({ ok: false, reason: "basket-mismatch: missing 3 extra -" });
  });
});

describe("resume (rev 4.3 #3)", () => {
  beforeEach(async () => {
    await seedRow(1);
    await seedRow(2, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
  });

  it("the identical command twice → one submission, one set of audit rows; resumes before eligibility", async () => {
    const first = await approveAndWrite(base(["1=4000", "2=0"]));
    if (!first.ok || first.kind !== "written") throw new Error("first");
    // Resumes even though Shopify is unreadable now: the resume check comes first.
    delete answers.SettlementAdmissionReturn;
    expect(await approve(base(["1=4000", "2=0"]), true)).toEqual({
      ok: true,
      kind: "resumed",
      submissionId: first.submissionId,
      report: [`already approved: submission ${first.submissionId} (identical terms, nothing written)`],
    });
    expect(await written()).toMatchObject({ submissions: 1, lines: 2, approvals: 2 });
  });

  it("after settlement it still resumes, and a different decision is refused", async () => {
    const first = await approveAndWrite(base(["1=4000", "2=0"]));
    if (!first.ok || first.kind !== "written") throw new Error("first");
    await q(`UPDATE submission_lines SET settled_at = now()`);
    expect(await approve(base(["1=4000", "2=0"]))).toMatchObject({ ok: true, kind: "resumed" });
    expect(await approve(base(["1=3999", "2=0"]))).toMatchObject({ ok: false, reason: "approval-differs:1" });
    expect(await approve(base(["1=4000", "2=0"], { by: "someone" }))).toMatchObject({ ok: false, reason: "approval-differs:1" });
    expect(await approve(base(["1=4000", "2=0"], { evidence: "other" }))).toMatchObject({ ok: false, reason: "approval-differs:1" });
    expect(await approve(base(["1=4000"]))).toMatchObject({ ok: false, reason: "approval-partly-recorded:2" });
    expect(await written()).toMatchObject({ submissions: 1, approvals: 2 });
  });

  it("a cancelled W4 submission's approval is history: it neither resumes nor blocks", async () => {
    const first = await approveAndWrite(base(["1=4000", "2=0"]));
    if (!first.ok || first.kind !== "written") throw new Error("first");
    await q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [first.submissionId]);
    const again = await approveAndWrite(base(["1=3000", "2=0"]));
    expect(again).toMatchObject({ ok: true, kind: "written" });
    if (!again.ok || again.kind !== "written") return;
    expect(again.submissionId).not.toBe(first.submissionId);
  });
});

describe("what the customer and the operator see", () => {
  it("display: operator-approved until settled, then operator-settled — never the stated amount as a quote", async () => {
    await seedRow(1);
    shopifyReturn([{ id: 1 }]);
    const out = await approveAndWrite(base(["1=4000"]));
    if (!out.ok || out.kind !== "written") throw new Error("write");
    const { readConfirmedAmounts } = await import("@/lib/server/confirmedAmounts");
    expect(await readConfirmedAmounts(ORDER)).toEqual({ 1: { kind: "operator-approved" } });
    await q(`UPDATE submission_lines SET settled_at = now()`);
    expect(await readConfirmedAmounts(ORDER)).toEqual({ 1: { kind: "operator-settled" } });
  });

  it("the card shows no amount for an operator-approved line, with the existing 'amount unavailable' copy", async () => {
    const { lineAmountView } = await import("@/lib/valuationDisplay");
    const { es } = await import("@/lib/i18n/es");
    const line = { confirmed: true, action: "CAMBIO", price: "50.00", quantity: 1 };
    expect(lineAmountView(es, line, undefined, { kind: "operator-approved" })).toEqual({
      returnedCents: null,
      replacementCents: null,
      provenance: "operator-approved",
      note: es.valuation.amountUnavailable,
    });
    expect(lineAmountView(es, line, undefined, { kind: "operator-settled" })).toMatchObject({
      returnedCents: null,
      note: es.valuation.settledByOperator,
    });
  });

  it("S2 = A: a customer cancelling a W4 basket gets needs-support before any claim", async () => {
    await seedRow(1);
    shopifyReturn([{ id: 1 }]);
    const out = await approveAndWrite(base(["1=4000"]));
    if (!out.ok || out.kind !== "written") throw new Error("write");
    const { claimOrderForCancellation } = await import("@/lib/submissionCancellation");
    const rows = await q(`SELECT id, confirmed, refunded, return_line_item_id FROM productsorder`);
    expect(await claimOrderForCancellation(vid(ORDER), rows as any)).toEqual({
      ok: false,
      reason: "needs-support",
      detail: `submission ${out.submissionId} carries operator-approved terms: an operator cancels it`,
    });
    expect(await q(`SELECT holder FROM return_submissions`)).toEqual([{ holder: null }]);
  });

  it("the D4 alert's dry-run line names the order, the return and every row", async () => {
    const { approveTermsCommand } = await import("@/lib/settlement/approveTermsCommand");
    expect(approveTermsCommand(ORDER, RETURN, [1, 2])).toBe(
      `npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/approve-legacy-terms.ts ` +
        `--order 100 --return ${RETURN} --pay 1=<cents> --pay 2=<cents> --evidence "<why these terms>"`
    );
  });
});

describe("Codex W4 review fixes", () => {
  it("P1-1: allocation is complete — feasibility never depends on how sessions are named", async () => {
    const { allocateFunding } = await import("@/lib/settlement/legacyTermsApproval");
    // Row 1 may draw on its bound session and the shared one; row 2 only on the shared one.
    const named = (shared: string, bound: string) =>
      allocateFunding(
        [{ id: 1, cents: 500 }, { id: 2, cents: 500 }],
        [
          { id: shared, boundTo: null, amountTotal: 500, left: 500 },
          { id: bound, boundTo: 1, amountTotal: 500, left: 500 },
        ]
      );
    for (const [shared, bound] of [["cs_a", "cs_z"], ["cs_z", "cs_a"]]) {
      const out = named(shared, bound);
      expect(out.ok).toBe(true);
      if (!out.ok) continue;
      expect(out.allocations).toEqual([
        { productsorderId: 1, session: bound, sessionAmountCents: 500, fundedCents: 500 },
        { productsorderId: 2, session: shared, sessionAmountCents: 500, fundedCents: 500 },
      ]);
    }
    // Infeasible stays refused: shared capacity is 500 and 600 is left after row 1's own session.
    expect(
      allocateFunding(
        [{ id: 1, cents: 600 }, { id: 2, cents: 500 }],
        [
          { id: "cs_a", boundTo: null, amountTotal: 500, left: 500 },
          { id: "cs_z", boundTo: 1, amountTotal: 500, left: 500 },
        ]
      )
    ).toEqual({ ok: false, reason: "funding-exceeds-paid:1" });
  });

  it("P1-1: end to end, a bound and a shared session fund two exchange rows that greedy-by-id refused", async () => {
    await seedRow(1, { action: "CAMBIO" });
    await seedRow(2, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    await q(
      `INSERT INTO reconciliation_effect_decisions (effect_id, verdict, productsorder_id, decided_by, evidence)
       VALUES ('cs_z', 'binds', 1, 'santi', 'paid row 1')`
    );
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 500), paidSession("cs_z", 500, null)] };
    const out = await approveAndWrite(base(["1=0", "2=0"], { funded: ["1=500", "2=500"], stripeSession: ["cs_a", "cs_z"] }));
    expect(out).toMatchObject({ ok: true, kind: "written" });
    expect(await q(`SELECT productsorder_id, stripe_session_id, funded_cents FROM legacy_terms_funding ORDER BY productsorder_id`)).toEqual([
      { productsorder_id: 1, stripe_session_id: "cs_z", funded_cents: 500 },
      { productsorder_id: 2, stripe_session_id: "cs_a", funded_cents: 500 },
    ]);
  });

  it("P1-2: a decision recorded between the last read and the write → nothing written", async () => {
    await seedRow(1, { action: "CAMBIO" });
    await seedRow(2, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000)] };
    const args = base(["1=0", "2=0"], { funded: ["1=500", "2=500"], stripeSession: ["cs_a"] });
    for (const decision of [
      `INSERT INTO reconciliation_effect_decisions (effect_id, verdict, productsorder_id, decided_by, evidence) VALUES ('cs_a', 'binds', 1, 's', 'x')`,
      `INSERT INTO reconciliation_effect_decisions (effect_id, verdict, productsorder_id, decided_by, evidence) VALUES ('cs_a', 'excludes', NULL, 's', 'x')`,
      `INSERT INTO reconciliation_effect_decisions (effect_id, verdict, productsorder_id, decided_by, evidence) VALUES ('cs_q', 'binds', 2, 's', 'x')`,
    ]) {
      const dry = await approve(args);
      if (!dry.ok || dry.kind !== "dry") throw new Error("dry");
      hooks.beforeTransact = async () => {
        await q(decision);
      };
      expect(await approve({ ...args, terms: dry.digest }, true)).toMatchObject({
        ok: false,
        reason: "legacy-not-recorded: rows changed, re-run the dry run",
      });
      expect((await written()).submissions).toBe(0);
      await q(`DELETE FROM reconciliation_effect_decisions`);
    }
  });

  it("P1-2: once W4 allocated a session, decideEffect refuses to contradict it", async () => {
    await seedRow(1, { action: "CAMBIO" });
    await seedRow(2, { action: "CAMBIO" });
    await seedRow(8, { ret: "gid://shopify/Return/10" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000)] };
    expect(await approveAndWrite(base(["1=0", "2=0"], { funded: ["1=600", "2=0"], stripeSession: ["cs_a"] }))).toMatchObject({ ok: true });
    const { decideEffect } = await import("@/lib/settlement/effectDecisions");
    const contradicts = { ok: false, reason: "contradicts a W4 approval's funding of this session or line: an operator resolves that approval first" };
    expect(await decideEffect(sys, { effectId: "cs_a", verdict: "excludes", productsorderId: null, by: "s", evidence: "x" })).toEqual(contradicts);
    expect(await decideEffect(sys, { effectId: "cs_a", verdict: "binds", productsorderId: 8, by: "s", evidence: "x" })).toEqual(contradicts);
    // A new session bound to an approved line the approval did not name.
    expect(await decideEffect(sys, { effectId: "cs_new", verdict: "binds", productsorderId: 2, by: "s", evidence: "x" })).toEqual(contradicts);
    expect(Number((await q(`SELECT count(*)::int AS n FROM reconciliation_effect_decisions`))[0].n)).toBe(0);
    // Consistent with the allocation: recorded.
    expect(await decideEffect(sys, { effectId: "cs_a", verdict: "binds", productsorderId: 1, by: "s", evidence: "x" })).toEqual({ ok: true });
    // Unrelated to any approval: recorded as before.
    expect(await decideEffect(sys, { effectId: "cs_other", verdict: "excludes", productsorderId: null, by: "s", evidence: "x" })).toEqual({ ok: true });
  });

  it("P1-3: the order's return method changed between the last read and the write → nothing written", async () => {
    await seedRow(1);
    shopifyReturn([{ id: 1 }]);
    const dry = await approve(base(["1=0"]));
    if (!dry.ok || dry.kind !== "dry") throw new Error("dry");
    hooks.beforeTransact = async () => {
      await q(`UPDATE orders SET return_method = 'SELF' WHERE id = $1`, [ORDER]);
    };
    expect(await approve({ ...base(["1=0"]), terms: dry.digest }, true)).toMatchObject({
      ok: false,
      reason: "legacy-not-recorded: rows changed, re-run the dry run",
    });
    expect(await written()).toMatchObject({ submissions: 0, lines: 0, approvals: 0 });
  });

  it("P1-4: unreadable return evidence is never a proven zero", async () => {
    await seedRow(1);
    const refused = async (mutate: (ret: any) => void) => {
      shopifyReturn([{ id: 1 }]);
      const inner = answers.SettlementAdmissionReturn;
      answers.SettlementAdmissionReturn = (v: any) => {
        const body = inner(v);
        mutate(body.data.return);
        return body;
      };
      const out = await approve(base(["1=0"]));
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.reason).toMatch(/^shopify-unreadable/);
      expect((await written()).submissions).toBe(0);
    };
    await refused((r) => delete r.returnLineItems.nodes[0].processedQuantity);
    await refused((r) => (r.returnLineItems.nodes[0].processedQuantity = "1"));
    await refused((r) => (r.returnLineItems.nodes[0].quantity = null));
    await refused((r) => (r.returnLineItems.nodes[0].processedQuantity = 2));
    // The same line answered twice — processed, then unprocessed — is not "unprocessed".
    await refused((r) => r.returnLineItems.nodes.unshift({ ...r.returnLineItems.nodes[0], processedQuantity: 1 }));
    await refused((r) => delete r.exchangeLineItems);
  });

  it("P2-1: resume requires the exact funding membership the write required", async () => {
    await seedRow(1);
    await seedRow(2, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    // No paid session: no row states funding.
    expect(await approveAndWrite(base(["1=4000", "2=0"]))).toMatchObject({ ok: true, kind: "written" });
    expect(await approve(base(["1=4000", "2=0"], { funded: ["1=0"] }))).toMatchObject({ ok: false, reason: "approval-differs:1" });
    expect(await approve(base(["1=4000", "2=0"], { funded: ["2=0"] }))).toMatchObject({ ok: false, reason: "approval-differs:2" });
    expect(await approve(base(["1=4000", "2=0"]))).toMatchObject({ ok: true, kind: "resumed" });
  });

  it("P2-1: with paid sessions every exchange row's funding is part of the identity, and the allocations must add up", async () => {
    await seedRow(1, { action: "CAMBIO" });
    await seedRow(2, { action: "CAMBIO" });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 1000)] };
    const args = base(["1=0", "2=0"], { funded: ["1=600", "2=0"], stripeSession: ["cs_a"] });
    expect(await approveAndWrite(args)).toMatchObject({ ok: true, kind: "written" });
    // The explicit zero omitted is a different approval.
    expect(await approve({ ...args, funded: ["1=600"] })).toMatchObject({ ok: false, reason: "approval-differs:2" });
    expect(await approve(args)).toMatchObject({ ok: true, kind: "resumed" });
    // A recorded allocation that no longer adds up to the row's funding is refused, not resumed.
    await q(`UPDATE legacy_terms_funding SET funded_cents = 599 WHERE productsorder_id = 1`);
    expect(await approve(args)).toMatchObject({ ok: false, reason: "approval-inconsistent:1" });
  });

  it("P2-2: a Stripe client that cannot be built is an unreadable listing, not an escaped exception", async () => {
    const { listCheckoutSessions } = await import("@/lib/settlement/stripeSessions");
    const out = await listCheckoutSessions(() => {
      throw new Error("ServiceNotConfigured: STRIPE_SECRET_KEY");
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatch(/ServiceNotConfigured/);
  });

  it("P2-3: the dry run shows every row's replacement, and refuses an action the write would refuse", async () => {
    await seedRow(1);
    shopifyReturn([{ id: 1 }]);
    const dry = await approve(base(["1=4000"]));
    expect(dry.ok).toBe(true);
    expect(dry.report.join("\n")).toMatch(/row 1 DEVOLUCIÓN .*returned 5000, pay 4000, replacement 1000 \(the goods' value kept, nothing sent\)/);
    await q(`UPDATE productsorder SET action = 'REEMBOLSO' WHERE id = 1`);
    const out = await approve(base(["1=4000"]));
    expect(out).toMatchObject({ ok: false });
    if (!out.ok) expect(out.reason).toBe("unknown-action:1");
    expect((await written()).submissions).toBe(0);
  });
});

describe("the W4 lifecycle through the real ledger (Codex W4 P2-4)", () => {
  /** Run every claimable op to done, as the worker records it (claim → dispatch → recordDone). */
  async function runToDone(submissionId: string, exchangeOrderId = "555") {
    const ledger = await import("@/lib/settlement/ledger");
    const me = "6f1e2d3c-0000-4000-8000-0000000000aa";
    for (let round = 0; round < 6; round += 1) {
      const pending = (await ledger.operationsOf(submissionId)).filter((o) => o.state !== "done");
      if (pending.length === 0) return;
      for (const op of pending) {
        const claimed = await ledger.claim(sys, op.id, me);
        if (!claimed) continue;
        expect(await ledger.dispatch(sys, claimed, me)).not.toBeNull();
        const request: any = claimed.request;
        const extras =
          request.kind === "exchange_order"
            ? {
                replacementLines: {
                  orderId: exchangeOrderId,
                  lines: request.check.lines.map((l: any, i: number) => ({
                    sourceProductsorderId: l.sourceProductsorderId,
                    lineItemId: `gid://shopify/LineItem/${900 + i}`,
                    variantGid: l.variantGid,
                    quantity: l.quantity,
                    stripeFundedCents: l.stripeFundedCents,
                  })),
                },
              }
            : {};
        const effect = request.kind === "exchange_order" ? `gid://shopify/Order/${exchangeOrderId}` : `effect:${op.kind}:${op.id}`;
        const done = await ledger.recordDone(sys, claimed, { state: "dispatched", owner: me, leaseGen: claimed.leaseGen }, effect, {}, extras);
        expect(done.done).toBe(true);
      }
    }
    throw new Error("ops never all done");
  }

  it("mixed basket: admitted for real, recordDone transfers the funding, every line settles, and a later return of the replacement is priced returned − pay + funded", async () => {
    await seedRow(1, { action: "CAMBIO", price: "55.00" });
    await seedRow(2);
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    world.sessions = { ok: true, sessions: [paidSession("cs_a", 300)] };
    const out = await approveAndWrite(base(["1=1000", "2=2500"], { funded: ["1=300"], stripeSession: ["cs_a"] }));
    if (!out.ok || out.kind !== "written") throw new Error(JSON.stringify(out));

    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, out.submissionId, [1, 2])).toMatchObject({ ok: true });
    const ledger = await import("@/lib/settlement/ledger");
    const ops = await ledger.operationsOf(out.submissionId);
    expect(ops.map((o) => [o.kind, [...o.members].sort(), o.amountCents]).sort()).toEqual([
      ["exchange_order", [1], 0],
      ["process_refund", [1], 1000],
      ["process_refund", [2], 2500],
    ].sort());

    await runToDone(out.submissionId);
    expect(await q(`SELECT productsorder_id, settled_at IS NOT NULL AS settled FROM submission_lines ORDER BY productsorder_id`)).toEqual([
      { productsorder_id: 1, settled: true },
      { productsorder_id: 2, settled: true },
    ]);
    // recordDone wrote the replacement line from the frozen exchange check: the W4 funding, not re-derived.
    expect(await q(`SELECT source_productsorder_id, order_id, stripe_funded_cents FROM replacement_lines`)).toEqual([
      { source_productsorder_id: 1, order_id: "555", stripe_funded_cents: 300 },
    ]);
    const exchangeOp = ops.find((o) => o.kind === "exchange_order")!;
    const { planReplacementOrder } = await import("@/lib/server/replacementOrder");
    const plan = await planReplacementOrder({
      id: "555", name: "#R555", source_identifier: exchangeOp.id, line_items: [{ id: 900, quantity: 1 }],
    } as any);
    // 5500 returned − 1000 paid + 300 funded = 4800 → the portal stores 48 for the later return.
    expect(plan).toEqual({ kind: "replacement", exchangeOf: ORDER, priceByLineItem: { "900": "48" } });
  });

  it("credit basket: admission books ONE gift card of exactly Σ stated pay — no ×1.15", async () => {
    await seedRow(1, { credit: true });
    await seedRow(2, { credit: true });
    shopifyReturn([{ id: 1 }, { id: 2 }]);
    const out = await approveAndWrite(base(["1=4000", "2=1500"]));
    if (!out.ok || out.kind !== "written") throw new Error(JSON.stringify(out));
    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, out.submissionId, [1, 2])).toMatchObject({ ok: true });
    const ops = await (await import("@/lib/settlement/ledger")).operationsOf(out.submissionId);
    const cards = ops.filter((o) => o.kind === "gift_card");
    expect(cards.map((o) => o.amountCents)).toEqual([5500]);
    expect(ops.some((o) => o.kind === "process_refund" && o.amountCents > 0)).toBe(false);
    await runToDone(out.submissionId);
    expect(await q(`SELECT count(*)::int AS n FROM submission_lines WHERE settled_at IS NULL`)).toEqual([{ n: 0 }]);
  });
});
