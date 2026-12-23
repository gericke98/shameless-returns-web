import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { vid, sys } from "./support/verified";
import { configureShopify } from "./support/serviceEnv";
import { cancelRecoveryForTests } from "./support/cancelRecovery";

// Settlement refuses before the claim without Shopify keys (F2a).
configureShopify();

// S3 R1 `--write`, D1/D2 approval and D3 on PGlite with the real migrations
// (0004, 0006–0009): paid → done operation + refunded, idempotent; ambiguous →
// unresolved + alert; unpaid → nothing; a reconciliation record is never
// claimable, holds admission and the legacy recorder, and an operator's
// "no payment" releases the line to an approved payment. Shopify is mocked at
// the transport.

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
      return answer ? { kind: "answer", body: await answer(variables) } : { kind: "no-answer", error: "timeout" };
    },
  };
});
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlerts: async () => ({ failed: 0 }), enqueueOpsAlert: async () => true }));
// Exchange reservation plan R2-1: the replacement's SKU, on the lifecycle's own read.
vi.mock("@/lib/lifecycle/variantSkus", () => {
  const variantSkus = async (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id.split("/").pop()!, `SKU-R${id.split("/").pop()}`]));
  // Rev 5 R5-2a: replacementsOf reads the typed form; a throw of the fake is the read failure.
  const readVariantSkus = async (ids: readonly string[]) => {
    try {
      return { ok: true as const, skus: await (variantSkus as any)(ids) };
    } catch (error: any) {
      return { ok: false as const, error: String(error?.message ?? error) };
    }
  };
  return { variantSkus, readVariantSkus };
});

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const CUSTOMER = "gid://shopify/Customer/1";
const RETURN = "gid://shopify/Return/9";

async function seedRow(id: number, over: { action?: string | null; refunded?: boolean; credit?: boolean; newVariant?: string } = {}) {
  await q(`INSERT INTO orders (id, order_number) VALUES ('100', '#100') ON CONFLICT DO NOTHING`);
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
       quantity, changed, action, confirmed, return_id, return_line_item_id, transaction_id, refunded, credit,
       new_variant_id)
     VALUES ($1, '100', $2, 'p', 't', 'M', 'v', '50.00', 1, false, $3, true, $4, $5,
             'gid://shopify/OrderTransaction/7', $6, $7, $8)`,
    [
      id,
      String(700 + id),
      over.action === undefined ? "DEVOLUCIÓN" : over.action,
      RETURN,
      `gid://shopify/ReturnLineItem/${id}`,
      over.refunded ?? true,
      over.credit ?? false,
      over.newVariant ?? null,
    ]
  );
  await inParcel(id);
}

/**
 * F4-4a: every row here travels in ONE decided legacy parcel of order 100 (the
 * census decision), unowned, and its goods came back in the past — a
 * `historical` reservation. Approvals are money on returns the warehouse
 * already received; the receipt decision then covers them.
 */
const PARCEL = "22222222-2222-4222-8222-000000000100";
async function inParcel(id: number, opts: { reserved?: boolean } = {}) {
  await q(`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
           VALUES ($1, '100', '{"returns": [], "method": "AMPHORA"}'::jsonb, 'santi', '{}'::jsonb) ON CONFLICT DO NOTHING`, [PARCEL]);
  await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin, decision_id, amphora_return_id, status)
           VALUES ('es', 'order-record', $1, '100', 'legacy', $1, 'RET 100', 'FINISHED') ON CONFLICT DO NOTHING`, [PARCEL]);
  await q(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
             shopify_return_line_item_id, sku, quantity, source)
           SELECT $1, 'live', '100', p.id, NULL, p.return_line_item_id, 'SKU-' || p.id, p.quantity, 'shopify_return_manifest'
             FROM productsorder p WHERE p.id = $2 AND p.return_line_item_id IS NOT NULL`, [PARCEL, id]);
  if (opts.reserved ?? true) {
    await q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
             SELECT l.productsorder_id, $1, '100', l.sku, l.quantity, 'historical', 'santi'
               FROM parcel_lines l WHERE l.registration_id = $1 AND l.productsorder_id = $2`, [PARCEL, id]);
  }
}

const lineFacts = (id: number, over: any = {}) => ({
  productsorderId: id,
  orderId: "100",
  orderNumber: "#100",
  returnId: RETURN,
  returnLineItemId: `gid://shopify/ReturnLineItem/${id}`,
  lineItemId: String(700 + id),
  action: "DEVOLUCIÓN",
  newVariantId: null,
  credit: false,
  refunded: true,
  settled: true,
  price: "50.00",
  quantity: 1,
  giftCardId: null,
  isReplacement: false,
  ...over,
});

/** An approval Santi states: the amount is his, never computed. */
const approval = (
  id: number,
  over: Partial<{ amountCents: number; basis: "unpaid" | "swap"; capCents: number; approvedBy: string }> = {}
) => ({ productsorderId: id, basis: "unpaid" as const, amountCents: 4000, capCents: 5000, approvedBy: "santi", ...over });

/** Terms satisfying 0006's CHECKs: returned − replacement − fee = net. */
function terms(ids: number[], action = "DEVOLUCIÓN") {
  return {
    basis: "recorded" as const,
    tender: "refund" as const,
    agreement: {
      tender: "refund",
      returnLegCents: 500,
      outboundLegCents: 0,
      chargedFeeCents: 500,
      returnedValueCents: 5000 * ids.length,
      replacementValueCents: 0,
      netCents: 5000 * ids.length - 500,
      stripeChargeCents: 0,
      waivedCents: 0,
      owedCents: 5000 * ids.length - 500,
      residualCents: 0,
      lines: [],
    } as any,
    lines: ids.map((id) => ({
      productsorder_id: id,
      shopify_line_item_id: String(700 + id),
      fulfillment_line_item_id: `gid://shopify/FulfillmentLineItem/${id}`,
      return_line_item_id: `gid://shopify/ReturnLineItem/${id}`,
      quantity: 1,
      action,
      new_variant_id: action === "CAMBIO" ? "gid://shopify/ProductVariant/42" : null,
      reason: null,
      notes: null,
      returned_cents: 5000,
      replacement_cents: 0,
      pay_cents: 4500,
      stripe_funded_cents: action === "CAMBIO" ? 300 : 0,
      carried_cents: 5000,
    })),
  };
}

const paid = (id: number) => ({
  productsorderId: id,
  lane: "refund" as const,
  cls: "paid" as const,
  reason: "refund R1",
  returnStatus: "CLOSED",
  evidence: { lane: "refund" as const, refundId: `gid://shopify/Refund/${id}`, amountCents: 4500, currency: "EUR" },
});
const ambiguous = (id: number) => ({
  productsorderId: id,
  lane: "refund" as const,
  cls: "ambiguous" as const,
  reason: "2 refunds paid this line",
  returnStatus: "CLOSED",
});
const unpaid = (id: number) => ({ ...ambiguous(id), cls: "unpaid" as const, reason: "none" });

async function write(lines: Array<{ id: number; c: any; over?: any }>, action?: string, funding: Map<number, any> = new Map()) {
  const { reconciliationRecord, recordReconciliation } = await import("@/lib/settlement/reconcileLedger");
  const t = terms(lines.map((l) => l.id), action);
  const record = reconciliationRecord(
    t,
    lines.map((l) => ({ line: lineFacts(l.id, l.over), classification: l.c, customerGid: CUSTOMER })),
    "test",
    undefined,
    funding
  );
  const [order] = await q(`SELECT * FROM orders WHERE id='100'`);
  return recordReconciliation(sys, { ...order, orderNumber: order.order_number, frozenReturnMethod: null } as any, t, record);
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  for (const k of Object.keys(answers)) delete answers[k];
});

describe("R1 --write", () => {
  it("paid → a done operation with its Shopify id, the line settled and refunded; re-running is a no-op", async () => {
    await seedRow(1, { refunded: false });
    const first = await write([{ id: 1, c: paid(1) }]);
    expect(first).toEqual({ recorded: true, settled: [1] });
    const ops = await q(`SELECT kind, state, effect_ref, amount_cents, resolved_by FROM settlement_operations`);
    expect(ops).toEqual([
      { kind: "process_refund", state: "done", effect_ref: "gid://shopify/Refund/1", amount_cents: 4500, resolved_by: "reconcile-legacy" },
    ]);
    expect((await q(`SELECT state, provenance FROM return_submissions`))[0]).toEqual({ state: "reconciled", provenance: "legacy" });
    expect((await q(`SELECT refunded FROM productsorder WHERE id=1`))[0].refunded).toBe(true);

    const again = await write([{ id: 1, c: paid(1) }]);
    expect(again.recorded).toBe(false);
    expect((await q(`SELECT count(*)::int AS n FROM settlement_operations`))[0].n).toBe(1);
  });

  it("ambiguous → an unresolved operation and its alert, in one statement; the line is not settled", async () => {
    await seedRow(2);
    await write([{ id: 2, c: ambiguous(2) }]);
    const [op] = await q(`SELECT id, state, error FROM settlement_operations`);
    expect(op.state).toBe("unresolved");
    const alerts = await q(`SELECT dedupe_key FROM ops_alerts`);
    expect(alerts).toEqual([{ dedupe_key: `settlement-unresolved:${op.id}` }]);
    expect((await q(`SELECT settled_at FROM submission_lines`))[0].settled_at).toBeNull();
  });

  it("unpaid → nothing is written", async () => {
    await seedRow(3);
    const r = await write([{ id: 3, c: unpaid(3) }]);
    expect(r.recorded).toBe(false);
    expect((await q(`SELECT count(*)::int AS n FROM return_submissions`))[0].n).toBe(0);
  });

  const exchangePaid = (id: number) => ({
      productsorderId: id,
      lane: "exchange",
      cls: "paid",
      reason: "exchange order #500",
      returnStatus: "CLOSED",
      evidence: {
        lane: "exchange",
        orderGid: "gid://shopify/Order/500",
        orderName: "#500",
        lineItemId: "gid://shopify/LineItem/9",
        variantGid: "gid://shopify/ProductVariant/42",
        quantity: 1,
        unitCents: 6200,
        currency: "EUR",
      },
    });

  it("an exchange whose funding Stripe cannot allocate is a replacement BY ID with no funding: it refuses valuation (Codex #3/#5)", async () => {
    await seedRow(4, { action: "CAMBIO", newVariant: "42" });
    // The terms fixture carries stripe_funded 300 — it must never become funding.
    await write([{ id: 4, c: exchangePaid(4), over: { action: "CAMBIO", newVariantId: "42" } }], "CAMBIO", new Map([[4, { ok: false, reason: "paid Stripe session cs_1 for order 100 carry no split" }]]));
    expect(await q(`SELECT * FROM replacement_lines`)).toEqual([]);
    expect(await q(`SELECT order_id, source_order_id, found_by FROM legacy_replacement_orders`)).toEqual([
      { order_id: "500", source_order_id: "100", found_by: "reconciliation" },
    ]);
    expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((r: any) => r.dedupe_key)).toContain("replacement-unfunded:500");
    const { replacementFundingOf } = await import("@/db/replacementLines");
    expect(await replacementFundingOf({ id: "500", sourceIdentifier: null })).toEqual({
      kind: "unfunded",
      sourceOrderId: "100",
      reason: "replacement-without-funding",
      sourceLines: [4],
    });
    // Not even a census makes a known replacement ordinary.
    await q(`INSERT INTO legacy_replacement_census (orders_found, run_by) VALUES (1, 'test')`);
    expect((await replacementFundingOf({ id: "500", sourceIdentifier: null })).kind).toBe("unfunded");
  });

  it("a paid exchange records its replacement line, which values the order from then on (R4)", async () => {
    await seedRow(4, { action: "CAMBIO", newVariant: "42" });
    const c = {
      productsorderId: 4,
      lane: "exchange",
      cls: "paid",
      reason: "exchange order #500",
      returnStatus: "CLOSED",
      evidence: {
        lane: "exchange",
        orderGid: "gid://shopify/Order/500",
        orderName: "#500",
        lineItemId: "gid://shopify/LineItem/9",
        variantGid: "gid://shopify/ProductVariant/42",
        quantity: 1,
        unitCents: 6200,
        currency: "EUR",
      },
    };
    // Funding read from Stripe: no paid legacy session for the order → 0.
    await write([{ id: 4, c, over: { action: "CAMBIO", newVariantId: "42" } }], "CAMBIO", new Map([[4, { ok: true, stripeFundedCents: 0, source: "stripe" }]]));
    const rl = await q(`SELECT order_id, line_item_id, source_productsorder_id, stripe_funded_cents FROM replacement_lines`);
    expect(rl).toEqual([{ order_id: "500", line_item_id: "gid://shopify/LineItem/9", source_productsorder_id: 4, stripe_funded_cents: 0 }]);
    const { replacementFundingOf } = await import("@/db/replacementLines");
    const funding = await replacementFundingOf({ id: "500", sourceIdentifier: null });
    expect(funding).toMatchObject({ kind: "funded", funding: { sourceOrderId: "100" } });
    expect((funding as any).funding.lineByLineItem.get("gid://shopify/LineItem/9")).toEqual({ totalCents: 5000, quantity: 1 });
  });

  it("two lines swapped into ONE exchange order: one replacement order, two replacement lines (#311524, 30 Oct)", async () => {
    await seedRow(4, { action: "CAMBIO", newVariant: "42" });
    await seedRow(5, { action: "CAMBIO", newVariant: "42" });
    const second = exchangePaid(5);
    second.evidence.lineItemId = "gid://shopify/LineItem/10";
    const over = { action: "CAMBIO", newVariantId: "42" };
    const funded = { ok: true, stripeFundedCents: 0, source: "stripe" };
    const done = await write(
      [{ id: 4, c: exchangePaid(4), over }, { id: 5, c: second, over }],
      "CAMBIO",
      new Map([[4, funded], [5, funded]])
    );
    expect(done).toMatchObject({ recorded: true });
    expect(await q(`SELECT order_id, source_order_id FROM legacy_replacement_orders`)).toEqual([
      { order_id: "500", source_order_id: "100" },
    ]);
    expect((await q(`SELECT source_productsorder_id FROM replacement_lines ORDER BY 1`)).map((r: any) => r.source_productsorder_id)).toEqual([4, 5]);
  });
});

describe("a reconciliation record is never sent", () => {
  it("claim refuses it even after an operator rejects it; recovery never lists it", async () => {
    await seedRow(5);
    await write([{ id: 5, c: ambiguous(5) }]);
    const [op] = await q(`SELECT * FROM settlement_operations`);
    const ledger = await import("@/lib/settlement/ledger");
    expect(await ledger.recordReconciliationRejected(sys, op.id, "no refund in Shopify", "santi")).toBe(true);
    expect((await q(`SELECT state FROM settlement_operations`))[0].state).toBe("rejected");
    expect(await ledger.claim(sys, op.id, "00000000-0000-0000-0000-000000000001")).toBeNull();
    expect(await ledger.recoverableOperations(50)).toEqual([]);
  });
});

describe("standing records hold every payer (D1/D2 = A)", () => {
  const facts = () => {
    answers.SettlementAdmissionReturn = () => ({
      data: {
        return: {
          id: RETURN,
          status: "CLOSED",
          exchangeLineItems: { nodes: [] },
          returnLineItems: {
            pageInfo: { hasNextPage: false },
            nodes: [6, 7].map((id) => ({
              id: `gid://shopify/ReturnLineItem/${id}`,
              quantity: 1,
              processedQuantity: 1,
              fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${id}` },
            })),
          },
          reverseFulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [] },
          order: { id: "gid://shopify/Order/100", customer: { id: CUSTOMER }, totalPriceSet: null },
        },
      },
    });
  };

  it("an unresolved record refuses the approved payment; the operator's rejection then lets it through", async () => {
    facts();
    await seedRow(6);
    await write([{ id: 6, c: ambiguous(6) }]);
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const held = await recordApprovedLegacySubmission(sys, [approval(6)]);
    expect(held).toMatchObject({ ok: false });
    expect((held as any).held).toMatch(/^reconciliation-unresolved:6/);

    const [op] = await q(`SELECT id FROM settlement_operations`);
    const { recordReconciliationRejected } = await import("@/lib/settlement/ledger");
    await recordReconciliationRejected(sys, op.id, "no refund", "santi");
    const approved = await recordApprovedLegacySubmission(sys, [approval(6)]);
    expect(approved.ok).toBe(true);
    const subs = await q(`SELECT state, provenance FROM return_submissions ORDER BY state`);
    expect(subs).toEqual([
      { state: "accepted", provenance: "legacy" },
      { state: "reconciled", provenance: "legacy" },
    ]);
  });

  it("R3-1: an approved (money-only) exchange line gets no Amphora hold — its line is ended by the approval", async () => {
    facts();
    // Rev 7 B1 (D1 = B): a money approval is for a SETTLED line (the reconciliation found it refunded).
    await seedRow(7, { action: "CAMBIO", newVariant: "gid://shopify/ProductVariant/42", refunded: true });
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    expect(await recordApprovedLegacySubmission(sys, [approval(7)])).toMatchObject({ ok: true });
    expect(await q(`SELECT action FROM submission_lines`)).toEqual([{ action: "CAMBIO" }]);
    expect(await q(`SELECT count(*)::int AS n FROM amphora_stock_holds`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE stock_hold_id IS NOT NULL`)).toEqual([{ n: 0 }]);
  });

  it("an approved line may be already marked refunded: that flag was never evidence", async () => {
    facts();
    await seedRow(7, { refunded: true });
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const r = await recordApprovedLegacySubmission(sys, [approval(7)]);
    expect(r.ok).toBe(true);
  });

  it("admission holds a line the reconciliation found paid", async () => {
    await seedRow(8, { refunded: false });
    // A legacy submission recorded before the reconciliation ran.
    await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
       outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
       stripe_charge_cents, waived_cents, owed_cents, residual_cents, provenance, accepted_at)
       VALUES ('es', 'request', '11111111-1111-1111-1111-111111111111', '100', 'accepted', 'refund', 'CORREOS', 0, 0, 0, 5000, 0, 5000, 0, 0, 5000, 0, 'legacy', now())`);
    await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
       returned_cents, replacement_cents, pay_cents, stripe_funded_cents, return_line_item_id, carried_cents)
       VALUES ('11111111-1111-1111-1111-111111111111', 'accepted', 8, '708', 1, 'DEVOLUCIÓN', 5000, 0, 5000, 0, 'gid://shopify/ReturnLineItem/8', 5000)`);
    await write([{ id: 8, c: paid(8) }]);
    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, "11111111-1111-1111-1111-111111111111", [8])).toMatchObject({ ok: false, refusal: { kind: "reconciliation", state: "done", productsorderId: 8 } });
  });
});

describe("the operator resolves a reconciliation record", () => {
  it("--done records the evidence and settles the line; the runner's alert text is never used", async () => {
    await seedRow(9, { refunded: false });
    await write([{ id: 9, c: ambiguous(9) }]);
    const { getOperation } = await import("@/lib/settlement/ledger");
    const { resolveOperation } = await import("@/lib/settlement/operator");
    const [row] = await q(`SELECT id FROM settlement_operations`);
    const op = (await getOperation(row.id))!;
    const out = await resolveOperation(sys, op, { verdict: "done", evidence: "gid://shopify/Refund/77", by: "santi" }, { write: true });
    expect(out).toMatchObject({ ok: true, written: true });
    expect((await q(`SELECT state, effect_ref FROM settlement_operations`))[0]).toEqual({ state: "done", effect_ref: "gid://shopify/Refund/77" });
    expect((await q(`SELECT refunded FROM productsorder WHERE id=9`))[0].refunded).toBe(true);
  });

  it("--rejected on a reconciliation record writes no 'refused by Shopify' alert", async () => {
    await seedRow(10);
    await write([{ id: 10, c: ambiguous(10) }]);
    const { getOperation } = await import("@/lib/settlement/ledger");
    const { resolveOperation } = await import("@/lib/settlement/operator");
    const [row] = await q(`SELECT id FROM settlement_operations`);
    await resolveOperation(sys, (await getOperation(row.id))!, { verdict: "rejected", evidence: "nothing in Shopify", by: "santi" }, { write: true });
    const keys = (await q(`SELECT dedupe_key FROM ops_alerts`)).map((r) => r.dedupe_key);
    expect(keys.some((k: string) => k.startsWith("settlement-rejected:"))).toBe(false);
  });
});

// Santi, 30 Oct: "You set each amount", and an approved payment is admissible
// on a return that is no longer OPEN — only on the authority of its 0010 row.
describe("an approved payment is the amount Santi stated (D1/D2, 30 Oct)", () => {
  const shopify = (status: string, processedQuantity: number, ids: number[] = [20]) => {
    answers.SettlementAdmissionReturn = () => ({
      data: {
        return: {
          id: RETURN,
          status,
          exchangeLineItems: { nodes: [] },
          returnLineItems: {
            pageInfo: { hasNextPage: false },
            nodes: ids.map((id) => ({
              id: `gid://shopify/ReturnLineItem/${id}`,
              quantity: 1,
              processedQuantity,
              fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${id}` },
            })),
          },
          reverseFulfillmentOrders: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                lineItems: {
                  pageInfo: { hasNextPage: false },
                  nodes: ids.map((id) => ({
                    id: `gid://shopify/ReverseFulfillmentOrderLineItem/${id}`,
                    totalQuantity: 1,
                    fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${id}` },
                  })),
                },
              },
            ],
          },
          order: { id: "gid://shopify/Order/100", customer: { id: CUSTOMER }, totalPriceSet: null },
        },
      },
    });
    answers.SettlementAdmissionPayingOrder = () => ({
      data: {
        order: {
          id: "gid://shopify/Order/100",
          totalPriceSet: null,
          transactions: [
            { id: "gid://shopify/OrderTransaction/7", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: { shopMoney: { amount: "50.00" } } },
          ],
        },
      },
    });
  };
  const approve = async (id: number, over: Parameters<typeof approval>[1] = {}) => {
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    return recordApprovedLegacySubmission(sys, [approval(id, over)]);
  };

  // Rev 7.1 change 6 / Q9: a re-run resumes persisted approval GROUPS by their submission, before fresh eligibility.
  describe("residual approvals resume by persisted group (Q9)", () => {
    const file = (ids: number[], amountCents = 2000) => ids.map((productsorderId) => ({ productsorderId, amountCents, approvedBy: "santi" }));
    const deps = (admitted: Array<[string, number[]]>, population: number[]) => ({
      fresh: async (r: { productsorderId: number }) =>
        population.includes(r.productsorderId)
          ? { ok: true as const, basis: "unpaid" as const, capCents: 5000, group: "100|ret", censusRunId: null }
          : { ok: false as const, reason: "not in this run's population" },
      admit: async (submissionId: string, ids: number[]) => {
        admitted.push([submissionId, ids]);
        return { ok: true as const, admitted: ids };
      },
    });

    /**
     * Review 2826ba8 P2: the census identity is REAL — a full run recorded and
     * published by the real writer (each row's facts as the script states them,
     * its persisted facts as the census insert computes them) — and so is the
     * admission (lib/settlement/admission `admit`).
     */
    async function publishedCensus(ids: number[]): Promise<string> {
      const { recordResidualCensusRun, publishResidualCensus } = await import("@/lib/parcels/cutover");
      const { censusFactsOf } = await import("./support/decisions");
      const rows = [];
      for (const po of ids) {
        rows.push({ productsorderId: po, orderId: "100", admits: true, basis: "unpaid" as const, capCents: 5000, cls: "unpaid", reason: null, facts: await censusFactsOf(q, po) });
      }
      const run = await recordResidualCensusRun(sys as any, { operator: "santi", orderId: null }, rows);
      expect(await publishResidualCensus(sys as any, run)).toEqual({ ok: true });
      return run;
    }
    const realAdmit = async (submissionId: string, ids: number[]) => {
      const { admit, renderRefusal } = await import("@/lib/settlement/admission");
      const admitted = await admit(sys, submissionId, ids);
      return admitted.ok ? { ok: true as const, admitted: admitted.admitted } : { ok: false as const, held: renderRefusal(admitted.refusal) };
    };

    it("crash after the acceptance commits, before admit: the re-run resumes the WHOLE two-line group on its census run and the real admission admits it; nothing is recorded twice", async () => {
      shopify("CLOSED", 1, [20, 21]);
      await seedRow(20);
      await seedRow(21);
      const run = await publishedCensus([20, 21]);
      const onRun = (ids: number[]) => file(ids).map((r) => ({ ...r, censusRunId: run }));
      const freshOnRun = (population: number[]) => async (r: { productsorderId: number }) =>
        population.includes(r.productsorderId)
          ? { ok: true as const, basis: "unpaid" as const, capCents: 5000, group: "100|ret", censusRunId: run }
          : { ok: false as const, reason: "not in this run's population" };
      const { runResidualApprovals } = await import("@/lib/settlement/residualApprovals");
      // The first run: the acceptance commits, then the process dies before admit.
      const dying = await runResidualApprovals(sys, onRun([20, 21]), {
        fresh: freshOnRun([20, 21]),
        admit: async () => {
          throw new Error("killed");
        },
      }, { write: true }).catch((e) => e);
      expect(String(dying)).toMatch(/killed/);
      const [{ id: submission }] = await q(`SELECT id::text AS id FROM return_submissions WHERE provenance = 'legacy' AND state = 'accepted'`);
      expect(await q(`SELECT productsorder_id, census_run_id::text AS run FROM settlement_approvals ORDER BY productsorder_id`)).toEqual([
        { productsorder_id: 20, run }, { productsorder_id: 21, run },
      ]);
      expect(await q(`SELECT count(*)::int AS n FROM settlement_admissions`)).toEqual([{ n: 0 }]);
      // A re-run naming another census run than the one approved is refused whole (P1-3): never substituted.
      const other = "00000000-0000-4000-8000-0000000000ff";
      const wrongRun = await runResidualApprovals(sys, file([20, 21]).map((r) => ({ ...r, censusRunId: other })), { fresh: freshOnRun([]), admit: realAdmit }, { write: true });
      expect(wrongRun).toEqual({ ok: false, refused: [expect.stringMatching(/were approved on census run .*not the run the file names/)] });
      // The re-run: the rows are now owned, so this run's population no longer has them — the persisted group resumes.
      const run2 = await runResidualApprovals(sys, onRun([20, 21]), { fresh: freshOnRun([]), admit: realAdmit }, { write: true });
      expect(run2).toMatchObject({ ok: true, groups: [{ source: "persisted", rows: [20, 21], submissionId: submission, refused: [] }] });
      expect((run2 as any).groups[0].result).toMatch(/admitted 20,21$/);
      expect(await q(`SELECT submission_id::text AS s FROM settlement_admissions`)).toEqual([{ s: submission }]);
      expect(await q(`SELECT count(*)::int AS n FROM return_submissions WHERE provenance = 'legacy'`)).toEqual([{ n: 1 }]);
      expect(await q(`SELECT count(*)::int AS n FROM settlement_approvals`)).toEqual([{ n: 2 }]);
      expect(await q(`SELECT count(*)::int AS n FROM parcel_decisions WHERE payload ->> 'kind' = 'approval'`)).toEqual([{ n: 1 }]);
    });

    it("a file naming PART of a persisted group is refused whole, nothing written; a mixed file resumes the persisted group and records the fresh one", async () => {
      shopify("CLOSED", 1, [20, 21, 22]);
      await seedRow(20);
      await seedRow(21);
      await seedRow(22);
      const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
      const first = await recordApprovedLegacySubmission(sys, [20, 21].map((id) => approval(id, { amountCents: 2000 })));
      expect(first.ok).toBe(true);
      const { runResidualApprovals } = await import("@/lib/settlement/residualApprovals");
      const partial = await runResidualApprovals(sys, file([20]), deps([], []), { write: true });
      expect(partial).toEqual({ ok: false, refused: [expect.stringMatching(/rows 20,21: the file lacks 21$/)] });
      // A changed amount on a persisted row is the resume's refusal (exit 1), never a second approval.
      const changed = await runResidualApprovals(sys, [...file([20]), { productsorderId: 21, amountCents: 2100, approvedBy: "santi" }], deps([], []), { write: true });
      expect(changed).toMatchObject({ ok: true, groups: [{ source: "persisted", refused: ["approval-differs:21"] }] });
      const admitted: Array<[string, number[]]> = [];
      const mixed = await runResidualApprovals(sys, file([20, 21, 22]), deps(admitted, [22]), { write: true });
      expect(mixed).toMatchObject({
        ok: true,
        groups: [
          { source: "persisted", rows: [20, 21], submissionId: (first as any).submissionId, refused: [] },
          { source: "fresh", rows: [22], refused: [] },
        ],
      });
      expect(admitted.map(([, ids]) => ids)).toEqual([[20, 21], [22]]);
      expect(await q(`SELECT count(*)::int AS n FROM settlement_approvals`)).toEqual([{ n: 3 }]);
    });
  });

  it("records the approval with its submission; that line pays exactly the stated amount", async () => {
    shopify("CLOSED", 1);
    await seedRow(20);
    const sub = await approve(20, { amountCents: 3100, approvedBy: "santi" });
    expect(sub.ok).toBe(true);
    const id = (sub as any).submissionId;
    expect(await q(`SELECT productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by FROM settlement_approvals`)).toEqual([
      { productsorder_id: 20, submission_id: id, basis: "unpaid", amount_cents: 3100, cap_cents: 5000, approved_by: "santi" },
    ]);
    expect(await q(`SELECT pay_cents, returned_cents, replacement_cents FROM submission_lines`)).toEqual([
      { pay_cents: 3100, returned_cents: 5000, replacement_cents: 1900 },
    ]);
    expect(await q(`SELECT state, provenance, net_cents, owed_cents, charged_fee_cents FROM return_submissions`)).toEqual([
      { state: "accepted", provenance: "legacy", net_cents: 3100, owed_cents: 3100, charged_fee_cents: 0 },
    ]);
  });

  it("T9.2 (e) / Rev 7.1 change 7: a line a live (processing) submission OWNS is refused — a held refusal, nothing recorded", async () => {
    shopify("CLOSED", 1);
    await seedRow(20);
    // A portal submission in processing holds row 20 (drizzle/0017 one holder).
    await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
       outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
       stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at)
       VALUES ('es', 'request', '44444444-4444-4444-8444-444444444444', '100', 'processing', 'refund', 'CORREOS', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now())`);
    await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
       returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
       VALUES ('44444444-4444-4444-8444-444444444444', 'processing', 20, '720', 1, 'DEVOLUCIÓN', 0, 0, 0, 0, 0)`);
    // Ownership (R2 OWN: processing / accepted / failed), not settlement eligibility, decides it.
    expect(await approve(20)).toEqual({ ok: false, held: "already-in-submission:20" });
    expect(await q(`SELECT state FROM return_submissions`)).toEqual([{ state: "processing" }]);
    expect(await q(`SELECT * FROM settlement_approvals`)).toEqual([]);
  });

  it("refuses a line whose return Shopify says is another order's (stamped by variant): nothing recorded", async () => {
    shopify("CLOSED", 1);
    const own = answers.SettlementAdmissionReturn;
    answers.SettlementAdmissionReturn = (v: any) => {
      const body = own(v);
      body.data.return.order = { ...body.data.return.order, id: "gid://shopify/Order/11700404060486" };
      return body;
    };
    await seedRow(20);
    expect(await approve(20)).toEqual({ ok: false, held: "return-of-other-order:gid://shopify/Order/11700404060486" });
    expect(await q(`SELECT * FROM return_submissions`)).toEqual([]);
    expect(await q(`SELECT * FROM settlement_approvals`)).toEqual([]);
    // The S2 legacy recorder's terms refuse it the same way, before valuing anything.
    const { legacyTerms } = await import("@/lib/settlement/legacyTerms");
    const { default: db } = await import("@/db/drizzle");
    const { productsOrder, orders } = await import("@/db/schema");
    const rows = await db.select().from(productsOrder);
    const [order] = await db.select().from(orders);
    const never = async () => { throw new Error("valued a foreign return"); };
    expect(await legacyTerms({ ...order, frozenReturnMethod: null }, rows, { feeTable: never as any, variantFacts: never as any })).toEqual({
      ok: false,
      held: "return-of-other-order:gid://shopify/Order/11700404060486",
    });
  });

  it("refuses an amount over the cap, zero, or with no approver — and 0010 refuses it again", async () => {
    shopify("CLOSED", 1, [21]);
    await seedRow(21);
    expect(await approve(21, { amountCents: 5001 })).toMatchObject({ ok: false });
    expect(await approve(21, { amountCents: 0 })).toMatchObject({ ok: false });
    expect(await approve(21, { amountCents: 10.5 })).toMatchObject({ ok: false });
    expect(await approve(21, { approvedBy: "  " })).toMatchObject({ ok: false });
    expect(await q(`SELECT * FROM return_submissions`)).toEqual([]);
    // The violation is caught in the database: an error crossing PGlite's
    // protocol corrupts its later queries. Accepted → the block raises.

    // 0010 holds the same rule. (A violating insert is not run here: an
    // error inside PGlite corrupts its later queries.)
    const checks = await q(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'settlement_approvals'::regclass AND contype = 'c' ORDER BY conname`);
    expect(checks.map((c: any) => c.def).join(" | ")).toMatch(/amount_cents <= cap_cents/);
    expect(checks.map((c: any) => c.def).join(" | ")).toMatch(/amount_cents > 0/);
    expect(await q(`SELECT * FROM settlement_approvals`)).toEqual([]);
  });

  it("admits it on a CLOSED, processed return: money only, no goods operation", async () => {
    shopify("CLOSED", 1, [22]);
    await seedRow(22);
    const sub = await approve(22, { amountCents: 3100 });
    expect(sub.ok).toBe(true);
    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, (sub as any).submissionId, [22])).toMatchObject({ ok: true, admitted: [22] });
    expect(await q(`SELECT kind, amount_cents, state FROM settlement_operations`)).toEqual([
      { kind: "root_refund", amount_cents: 3100, state: "pending" },
    ]);
  });

  it("admits it on an OPEN return whose line is unprocessed: goods, and the money outside them", async () => {
    shopify("OPEN", 0, [23]);
    await seedRow(23);
    const sub = await approve(23, { amountCents: 2000 });
    expect(sub.ok).toBe(true);
    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, (sub as any).submissionId, [23])).toMatchObject({ ok: true });
    const ops = await q(`SELECT kind, amount_cents FROM settlement_operations ORDER BY kind`);
    expect(ops).toEqual([
      { kind: "process_goods", amount_cents: 0 },
      { kind: "root_refund", amount_cents: 2000 },
    ]);
  });

  it("an unapproved line on a CLOSED return is still held by the OPEN gate", async () => {
    shopify("CLOSED", 1, [24]);
    await seedRow(24, { refunded: false });
    await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
       outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
       stripe_charge_cents, waived_cents, owed_cents, residual_cents, provenance, accepted_at)
       VALUES ('es', 'request', '33333333-3333-3333-3333-333333333333', '100', 'accepted', 'refund', 'CORREOS', 0, 0, 0, 5000, 0, 5000, 0, 0, 5000, 0, 'legacy', now())`);
    await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
       returned_cents, replacement_cents, pay_cents, stripe_funded_cents, fulfillment_line_item_id, return_line_item_id, carried_cents)
       VALUES ('33333333-3333-3333-3333-333333333333', 'accepted', 24, '724', 1, 'DEVOLUCIÓN', 5000, 0, 5000, 0,
               'gid://shopify/FulfillmentLineItem/24', 'gid://shopify/ReturnLineItem/24', 5000)`);
    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, "33333333-3333-3333-3333-333333333333", [24])).toMatchObject({ ok: false, refusal: { kind: "plan", refusal: { kind: "return-not-open", status: "CLOSED" } } });
    expect(await q(`SELECT * FROM settlement_operations`)).toEqual([]);
  });

  it("a swap approval pays the owed part of a recorded exchange; no second replacement order", async () => {
    shopify("CLOSED", 1, [25]);
    await seedRow(25, { action: "CAMBIO", newVariant: "42" });
    const c = {
      productsorderId: 25,
      lane: "exchange",
      cls: "paid",
      reason: "exchange order #500",
      returnStatus: "CLOSED",
      evidence: {
        lane: "exchange",
        orderGid: "gid://shopify/Order/500",
        orderName: "#500",
        lineItemId: "gid://shopify/LineItem/9",
        variantGid: "gid://shopify/ProductVariant/42",
        quantity: 1,
        unitCents: 3000,
        currency: "EUR",
      },
    };
    await write([{ id: 25, c, over: { action: "CAMBIO", newVariantId: "42" } }], "CAMBIO");
    // The same line approved as `unpaid` is refused: it WAS paid.
    expect(await approve(25, { amountCents: 2000 })).toMatchObject({ ok: false, held: "reconciliation-done:25" });
    const sub = await approve(25, { basis: "swap", amountCents: 2000, capCents: 2000 });
    expect(sub.ok).toBe(true);
    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, (sub as any).submissionId, [25])).toMatchObject({ ok: true });
    const ops = await q(`SELECT o.kind, o.amount_cents FROM settlement_operations o
       JOIN return_submissions s ON s.id = o.submission_id WHERE s.state = 'accepted'`);
    expect(ops).toEqual([{ kind: "root_refund", amount_cents: 2000 }]);
  });

  // F-B8R3-4: the residual census (the list a person approves payments from)
  // admits exactly the rows the approval writer accepts — the row's settled
  // fact read with the ONE definition (lib/settlement/settled.ts) the writer uses.
  it("F-B8R3-4: the census admits exactly the rows the approval writer accepts (settled and unsettled, unpaid and swap)", async () => {
    shopify("CLOSED", 1, [30, 31, 32, 33]);
    const exchangePaid = (id: number) => ({
      productsorderId: id, lane: "exchange" as const, cls: "paid" as const, reason: "exchange order #500", returnStatus: "CLOSED",
      evidence: {
        lane: "exchange" as const, orderGid: "gid://shopify/Order/500", orderName: "#500", lineItemId: "gid://shopify/LineItem/9",
        variantGid: "gid://shopify/ProductVariant/42", quantity: 1, unitCents: 3000, currency: "EUR",
      },
    });
    await seedRow(30); // settled (refunded), unpaid
    await seedRow(31, { refunded: false }); // unsettled, unpaid
    await seedRow(32, { action: "CAMBIO", newVariant: "42", refunded: false }); // unsettled, a cheaper exchange
    await seedRow(33, { action: "CAMBIO", newVariant: "42", refunded: false }); // settled by its done exchange operation
    await write([{ id: 33, c: exchangePaid(33), over: { action: "CAMBIO", newVariantId: "42", refunded: false } }], "CAMBIO");
    const classified = new Map<number, any>([[30, unpaid(30)], [31, unpaid(31)], [32, exchangePaid(32)], [33, exchangePaid(33)]]);
    const { settledRows } = await import("@/lib/settlement/settled");
    const { residualCensusRecord } = await import("@/lib/settlement/reconcile");
    const settled = await settledRows([30, 31, 32, 33]);
    expect(Array.from(settled).sort()).toEqual([30, 33]);
    const refunded = new Set((await q(`SELECT id FROM productsorder WHERE refunded IS TRUE`)).map((r: any) => Number(r.id)));
    const records = [30, 31, 32, 33].map((id) =>
      residualCensusRecord(lineFacts(id, { refunded: refunded.has(id), settled: settled.has(id) }), classified.get(id))
    );
    expect(records.map((r) => [r.productsorderId, r.admits, r.basis, r.reason])).toEqual([
      [30, true, "unpaid", null],
      [31, false, null, "unsettled: dispose it (D1 = B)"],
      [32, false, null, "unsettled: dispose it (D1 = B)"],
      [33, true, "swap", null],
    ]);
    // The writer on every census row: every admitted row is accepted; every
    // refused one is refused by the writer's own `unsettled-row` — never an
    // admitted row refused for being unsettled.
    for (const r of records) {
      // A refused row is tried with the basis its class would claim.
      const basis = r.basis ?? (classified.get(r.productsorderId).cls === "unpaid" ? "unpaid" : "swap");
      const cap = r.capCents ?? 2000;
      const result = await approve(r.productsorderId, { basis, amountCents: cap, capCents: cap });
      if (r.admits) expect(result).toMatchObject({ ok: true });
      else expect(result).toEqual({ ok: false, held: `unsettled-row:${r.productsorderId}` });
    }
  });
});

// Concern 6: a confirmed line with no Shopify return is listed as needs-human
// and no write path takes it.
describe("a line with no Shopify return: needs-human, and nothing writes it", () => {
  it("R1 records nothing, an approval is refused, D3 is refused, the legacy recorder is refused", async () => {
    await seedRow(30, { action: null });
    await q(`UPDATE productsorder SET return_id = NULL, return_line_item_id = NULL WHERE id = 30`);
    const c = { productsorderId: 30, lane: null, cls: "needs-human", reason: "no Shopify return on the line", returnStatus: null };
    const { reconciliationRecord } = await import("@/lib/settlement/reconcileLedger");
    const record = reconciliationRecord(
      terms([30]),
      [{ line: lineFacts(30, { returnId: null, returnLineItemId: null, action: null }), classification: c as any, customerGid: CUSTOMER }],
      "test"
    );
    expect(record.ops).toEqual([]);

    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    expect(await recordApprovedLegacySubmission(sys, [approval(30)])).toEqual({ ok: false, held: "not-confirmed" });
    const { decideLineAction } = await import("@/lib/settlement/lineAction");
    expect((await decideLineAction(sys, { productsorderId: 30, action: "DEVOLUCIÓN", newVariantId: null, by: "santi", evidence: "x" })).ok).toBe(false);

    expect(await q(`SELECT action, refunded FROM productsorder WHERE id = 30`)).toEqual([{ action: null, refunded: true }]);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM line_action_decisions`)).toEqual([{ n: 0 }]);
  });
});

// ── Codex S3 review (30 Oct) ────────────────────────────────────────────────
describe("approvals are resumable (Codex #6)", () => {
  const shopifyClosed = (id: number) => {
    answers.SettlementAdmissionReturn = () => ({
      data: {
        return: {
          id: RETURN,
          status: "CLOSED",
          exchangeLineItems: { nodes: [] },
          returnLineItems: {
            pageInfo: { hasNextPage: false },
            nodes: [{ id: `gid://shopify/ReturnLineItem/${id}`, quantity: 1, processedQuantity: 1, fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${id}` } }],
          },
          reverseFulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [] },
          order: { id: "gid://shopify/Order/100", customer: { id: CUSTOMER }, totalPriceSet: null },
        },
      },
    });
    answers.SettlementAdmissionPayingOrder = () => ({
      data: {
        order: {
          id: "gid://shopify/Order/100",
          totalPriceSet: null,
          transactions: [{ id: "gid://shopify/OrderTransaction/7", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: { shopMoney: { amount: "50.00" } } }],
        },
      },
    });
  };

  it("crash between the approval commit and admission: an identical rerun resumes the same obligation, never a second", async () => {
    shopifyClosed(40);
    await seedRow(40);
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const first = await recordApprovedLegacySubmission(sys, [approval(40, { amountCents: 3000 })]);
    expect(first.ok).toBe(true);
    // ...the process stopped here: no admission ran.
    const again = await recordApprovedLegacySubmission(sys, [approval(40, { amountCents: 3000 })]);
    expect(again).toEqual(first);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_approvals`)).toEqual([{ n: 1 }]);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 1 }]);
    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, (again as any).submissionId, [40])).toMatchObject({ ok: true });
    expect(await admit(sys, (again as any).submissionId, [40])).toMatchObject({ ok: true });
    expect(await q(`SELECT kind, amount_cents FROM settlement_operations`)).toEqual([{ kind: "root_refund", amount_cents: 3000 }]);
  });

  it("a different approval of the same line is refused, not recorded twice", async () => {
    shopifyClosed(41);
    await seedRow(41);
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    expect((await recordApprovedLegacySubmission(sys, [approval(41, { amountCents: 3000 })])).ok).toBe(true);
    expect(await recordApprovedLegacySubmission(sys, [approval(41, { amountCents: 3100 })])).toEqual({ ok: false, held: "approval-differs:41" });
    expect(await q(`SELECT count(*)::int AS n FROM settlement_approvals`)).toEqual([{ n: 1 }]);
  });

  it("recovery admits an approval that was never admitted, once", async () => {
    shopifyClosed(42);
    await seedRow(42);
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const sub = await recordApprovedLegacySubmission(sys, [approval(42, { amountCents: 2500 })]);
    const { approvalsAwaitingAdmission } = await import("@/lib/settlement/ledger");
    expect(await approvalsAwaitingAdmission()).toEqual([{ submissionId: (sub as any).submissionId, lines: [42] }]);
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    // limit 0: admit only — running the admitted refund is the ledger's usual path.
    const report = await recoverSettlements(sys, { deadline: Date.now() + 60_000, limit: 0, cancellation: cancelRecoveryForTests() });
    expect(report.admittedApprovals).toEqual([{ submission: (sub as any).submissionId, lines: [42], outcome: "admitted" }]);
    expect(await approvalsAwaitingAdmission()).toEqual([]);
    await recoverSettlements(sys, { deadline: Date.now() + 60_000, limit: 0, cancellation: cancelRecoveryForTests() });
    expect(await q(`SELECT kind, amount_cents FROM settlement_operations`)).toEqual([{ kind: "root_refund", amount_cents: 2500 }]);
  });

  it("a held admission stays awaiting and alerts once per reason", async () => {
    await seedRow(43);
    shopifyClosed(43);
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const sub = await recordApprovedLegacySubmission(sys, [approval(43, { amountCents: 2500 })]);
    delete answers.SettlementAdmissionReturn; // Shopify stops answering
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const report = await recoverSettlements(sys, { deadline: Date.now() + 60_000, limit: 0, cancellation: cancelRecoveryForTests() });
    expect(report.admittedApprovals[0]).toMatchObject({ submission: (sub as any).submissionId, outcome: expect.stringMatching(/^held:/) });
    const { approvalsAwaitingAdmission } = await import("@/lib/settlement/ledger");
    expect(await approvalsAwaitingAdmission()).toHaveLength(1);
  });

  it("R1-A10: the deadline passes during admission's reads: budget-exhausted, the approval still awaiting, no held-admission alert", async () => {
    await seedRow(44);
    shopifyClosed(44);
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const sub = await recordApprovedLegacySubmission(sys, [approval(44, { amountCents: 2500 })]);
    expect((sub as any).ok).toBe(true);
    const deadline = Date.now() + 60_000;
    const answer = answers.SettlementAdmissionReturn;
    let clock: { mockRestore(): void } | null = null;
    answers.SettlementAdmissionReturn = (...args: any[]) => {
      // Shopify answers after the run's deadline: admission's next budgeted call is refused.
      const later = deadline + 1;
      clock = vi.spyOn(Date, "now").mockImplementation(() => later);
      return (answer as any)(...args);
    };
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    let report;
    try {
      report = await recoverSettlements(sys, { deadline, limit: 0, cancellation: cancelRecoveryForTests() });
    } finally {
      (clock as { mockRestore(): void } | null)?.mockRestore();
    }
    expect(report.budgetExhausted).toBe(true);
    expect(report.admittedApprovals).toEqual([]);
    const { approvalsAwaitingAdmission } = await import("@/lib/settlement/ledger");
    expect(await approvalsAwaitingAdmission()).toEqual([{ submissionId: (sub as any).submissionId, lines: [44] }]);
    expect(await q(`SELECT dedupe_key FROM ops_alerts WHERE dedupe_key LIKE 'approval-not-admitted:%'`)).toEqual([]);
  });
});

describe("line totals round once on the approval path (Codex #7)", () => {
  it("€31.01 over two units (stored 15.505): cap and returned_cents are 3101, and 3102 is refused", async () => {
    answers.SettlementAdmissionReturn = () => ({
      data: {
        return: {
          id: RETURN,
          status: "CLOSED",
          exchangeLineItems: { nodes: [] },
          returnLineItems: {
            pageInfo: { hasNextPage: false },
            nodes: [{ id: "gid://shopify/ReturnLineItem/44", quantity: 2, processedQuantity: 2, fulfillmentLineItem: { id: "gid://shopify/FulfillmentLineItem/44" } }],
          },
          reverseFulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [] },
          order: { id: "gid://shopify/Order/100", customer: { id: CUSTOMER }, totalPriceSet: null },
        },
      },
    });
    await seedRow(44);
    await q(`UPDATE productsorder SET price = '15.505', quantity = 2 WHERE id = 44`);
    const { approvalBasisOf } = await import("@/lib/settlement/reconcile");
    const basis = approvalBasisOf({ price: "15.505", quantity: 2, settled: true }, { productsorderId: 44, lane: "refund", cls: "unpaid", reason: "", returnStatus: "CLOSED" });
    expect(basis).toEqual({ ok: true, basis: "unpaid", capCents: 3101 });
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    expect(await recordApprovedLegacySubmission(sys, [approval(44, { amountCents: 3102, capCents: 3101 })])).toMatchObject({ ok: false });
    expect((await recordApprovedLegacySubmission(sys, [approval(44, { amountCents: 3101, capCents: 3101 })])).ok).toBe(true);
    expect(await q(`SELECT returned_cents, pay_cents, replacement_cents FROM submission_lines`)).toEqual([
      { returned_cents: 3101, pay_cents: 3101, replacement_cents: 0 },
    ]);
  });
});

describe("effect decisions (Codex #1/#5)", () => {
  it("one decision per effect, with who and why; binds needs a confirmed line", async () => {
    await seedRow(45);
    const { decideEffect, effectDecisions } = await import("@/lib/settlement/effectDecisions");
    expect(await decideEffect(sys, { effectId: "gid://shopify/Refund/9", verdict: "binds", productsorderId: 999, by: "santi", evidence: "x" }))
      .toMatchObject({ ok: false });
    expect(await decideEffect(sys, { effectId: "gid://shopify/Refund/9", verdict: "binds", productsorderId: 45, by: "santi", evidence: "admin refund for line 45" }))
      .toEqual({ ok: true });
    expect(await decideEffect(sys, { effectId: "gid://shopify/Refund/9", verdict: "excludes", productsorderId: null, by: "santi", evidence: "changed my mind" }))
      .toMatchObject({ ok: false });
    expect(await decideEffect(sys, { effectId: "cs_1", verdict: "excludes", productsorderId: null, by: "", evidence: "x" })).toMatchObject({ ok: false });
    expect(await effectDecisions()).toEqual(new Map([["gid://shopify/Refund/9", { verdict: "binds", productsorderId: 45 }]]));
  });

  it("the ledger's done effects are identity: recordedEffects lists them by line", async () => {
    await seedRow(46, { refunded: false });
    await write([{ id: 46, c: paid(46) }]);
    const { recordedEffects } = await import("@/lib/settlement/effectDecisions");
    expect((await recordedEffects()).get("gid://shopify/Refund/46")).toEqual([46]);
  });
});

describe("the census: every pre-S2 exchange order, by id (Codex #3)", () => {
  it("records every Change-tagged order with its exact source, then the census; ordinary only after it", async () => {
    await q(`INSERT INTO orders (id, order_number) VALUES ('100', '#100'), ('101', '#101') ON CONFLICT DO NOTHING`);
    const pages = [
      { nodes: [{ id: "gid://shopify/Order/500", tags: ["Change", "Order #100"] }], pageInfo: { hasNextPage: true, endCursor: "c1" } },
      { nodes: [{ id: "gid://shopify/Order/501", tags: ["Change", "Order #999"] }], pageInfo: { hasNextPage: false, endCursor: null } },
    ];
    answers.ReconcileChangeOrders = (v: any) => ({ data: { orders: v.after ? pages[1] : pages[0] } });
    const census = await import("@/lib/settlement/replacementCensus");
    const found = await census.readChangeOrders();
    expect(found).toMatchObject({ ok: true });
    const rows = census.censusRows((found as any).value, await census.ourOrderTags());
    expect(rows).toEqual([
      { order_id: "500", source_order_id: "100" },
      { order_id: "501", source_order_id: null },
    ]);
    const { replacementFundingOf } = await import("@/db/replacementLines");
    expect((await replacementFundingOf({ id: "777", sourceIdentifier: null })).kind).toBe("unprovable");
    await census.recordCensus(sys, rows, "santi");
    expect(await census.censusComplete()).toBe(true);
    expect(await replacementFundingOf({ id: "501", sourceIdentifier: null })).toEqual({
      kind: "unfunded",
      sourceOrderId: null,
      reason: "replacement-without-funding",
      sourceLines: [],
    });
    expect(await replacementFundingOf({ id: "777", sourceIdentifier: null })).toEqual({ kind: "not-settlement" });
  });

  it("an unreadable page means no census at all", async () => {
    answers.ReconcileChangeOrders = (v: any) =>
      v.after ? undefined : { data: { orders: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "c1" } } } };
    const census = await import("@/lib/settlement/replacementCensus");
    expect((await census.readChangeOrders()).ok).toBe(false);
  });

  it("an order already stored with exchange_of is a replacement: unfunded, never ordinary", async () => {
    await q(`INSERT INTO orders (id, order_number, exchange_of) VALUES ('600', '#600', '100')`);
    await q(`INSERT INTO legacy_replacement_census (orders_found, run_by) VALUES (0, 'test')`);
    const { replacementFundingOf } = await import("@/db/replacementLines");
    expect(await replacementFundingOf({ id: "600", sourceIdentifier: null })).toMatchObject({ kind: "unfunded", sourceOrderId: "100" });
  });

  it("an operator's done on a legacy exchange records the order as a replacement, with no invented funding", async () => {
    await seedRow(47, { action: "CAMBIO", newVariant: "42", refunded: false });
    await write([{ id: 47, c: { productsorderId: 47, lane: "exchange", cls: "ambiguous", reason: "x", returnStatus: "CLOSED" }, over: { action: "CAMBIO", newVariantId: "42" } }], "CAMBIO");
    answers.ReconcileOrderById = () => ({
      data: {
        order: {
          id: "gid://shopify/Order/510",
          name: "#510",
          tags: ["Change", "Order #100"],
          customer: { id: CUSTOMER },
          lineItems: { nodes: [{ id: "gid://shopify/LineItem/91", quantity: 1, variant: { id: "gid://shopify/ProductVariant/42" }, originalUnitPriceSet: { shopMoney: { amount: "30.00", currencyCode: "EUR" } } }] },
        },
      },
    });
    const [row] = await q(`SELECT id FROM settlement_operations`);
    const { getOperation } = await import("@/lib/settlement/ledger");
    const { resolveOperation } = await import("@/lib/settlement/operator");
    const out = await resolveOperation(sys, (await getOperation(row.id))!, { verdict: "done", evidence: "found it", by: "santi", orderGid: "gid://shopify/Order/510" }, { write: true });
    expect(out).toMatchObject({ ok: true, written: true });
    expect(await q(`SELECT * FROM replacement_lines`)).toEqual([]);
    expect(await q(`SELECT order_id, source_order_id, found_by FROM legacy_replacement_orders`)).toEqual([
      { order_id: "510", source_order_id: "100", found_by: "operator" },
    ]);
  });
});

describe("no historical figure is rebuilt (Codex #5)", () => {
  it("a reconciled submission's terms carry the exact returned total and nothing else", async () => {
    answers.SettlementAdmissionReturn = () => ({
      data: {
        return: {
          id: RETURN,
          status: "CLOSED",
          exchangeLineItems: { nodes: [] },
          returnLineItems: {
            pageInfo: { hasNextPage: false },
            nodes: [{ id: "gid://shopify/ReturnLineItem/48", quantity: 2, processedQuantity: 2, fulfillmentLineItem: { id: "gid://shopify/FulfillmentLineItem/48" } }],
          },
          reverseFulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [] },
          order: { id: "gid://shopify/Order/100", customer: { id: CUSTOMER }, totalPriceSet: null },
        },
      },
    });
    await seedRow(48, { action: "CAMBIO", newVariant: "gid://shopify/ProductVariant/42" });
    await q(`UPDATE productsorder SET price = '15.505', quantity = 2 WHERE id = 48`);
    const { db } = env;
    const { productsOrder } = await import("@/db/schema");
    const rows = await db.select().from(productsOrder);
    const { recordedTerms } = await import("@/lib/settlement/legacyTerms");
    const t = await recordedTerms(rows as any);
    expect(t.ok).toBe(true);
    const { agreement, lines } = (t as any).terms;
    expect(lines.map((l: any) => [l.returned_cents, l.replacement_cents, l.pay_cents, l.stripe_funded_cents])).toEqual([[3101, 0, 0, 0]]);
    expect([agreement.chargedFeeCents, agreement.netCents, agreement.owedCents, agreement.stripeChargeCents]).toEqual([0, 3101, 0, 0]);
  });

  it("explicit terms keep valid stated amounts exactly; the invalid-input guard refuses only an invalid row", async () => {
    answers.SettlementAdmissionReturn = () => ({
      data: {
        return: {
          id: RETURN,
          status: "CLOSED",
          exchangeLineItems: { nodes: [] },
          returnLineItems: {
            pageInfo: { hasNextPage: false },
            nodes: [{ id: "gid://shopify/ReturnLineItem/50", quantity: 2, processedQuantity: 2, fulfillmentLineItem: { id: "gid://shopify/FulfillmentLineItem/50" } }],
          },
          reverseFulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [] },
          order: { id: "gid://shopify/Order/100", customer: { id: CUSTOMER }, totalPriceSet: null },
        },
      },
    });
    await seedRow(50);
    await q(`UPDATE productsorder SET price = '15.505', quantity = 2 WHERE id = 50`);
    const { db } = env;
    const { productsOrder } = await import("@/db/schema");
    const { approvedTerms, recordedTerms } = await import("@/lib/settlement/legacyTerms");
    const rows = await db.select().from(productsOrder);

    const approved = await approvedTerms(rows as any, [{ productsorderId: 50, amountCents: 1200 }]);
    expect(approved.ok).toBe(true);
    const a = (approved as any).terms;
    expect(a.lines.map((l: any) => [l.returned_cents, l.replacement_cents, l.pay_cents])).toEqual([[3101, 1901, 1200]]);
    expect([a.agreement.returnedValueCents, a.agreement.netCents, a.agreement.owedCents]).toEqual([3101, 1200, 1200]);
    const recorded = await recordedTerms(rows as any);
    expect((recorded as any).terms.lines.map((l: any) => l.returned_cents)).toEqual([3101]);

    await q(`UPDATE productsorder SET price = 'n/a' WHERE id = 50`);
    const invalid = await db.select().from(productsOrder);
    expect(await approvedTerms(invalid as any, [{ productsorderId: 50, amountCents: 1200 }])).toEqual({ ok: false, held: "invalid-input:50" });
    expect(await recordedTerms(invalid as any)).toEqual({ ok: false, held: "invalid-input:50" });
  });

  it("an exchange recorded with no funding read writes no replacement line (never the terms' figure)", async () => {
    await seedRow(49, { action: "CAMBIO", newVariant: "42" });
    const c = {
      productsorderId: 49,
      lane: "exchange",
      cls: "paid",
      reason: "exchange order #520",
      returnStatus: "CLOSED",
      evidence: {
        lane: "exchange",
        orderGid: "gid://shopify/Order/520",
        orderName: "#520",
        lineItemId: "gid://shopify/LineItem/92",
        variantGid: "gid://shopify/ProductVariant/42",
        quantity: 1,
        unitCents: 6200,
        currency: "EUR",
      },
    };
    await write([{ id: 49, c, over: { action: "CAMBIO", newVariantId: "42" } }], "CAMBIO");
    expect(await q(`SELECT * FROM replacement_lines`)).toEqual([]);
    expect(await q(`SELECT order_id FROM legacy_replacement_orders`)).toEqual([{ order_id: "520" }]);
  });
});

describe("census sources are exact", () => {
  it("a tag that matches two of our orders, or two tags naming different orders, give no source", async () => {
    const { censusRows } = await import("@/lib/settlement/replacementCensus");
    const ours = new Map([
      ["Order #100", ["100"]],
      ["Order #101", ["101"]],
      ["Order #200", ["200", "201"]],
    ]);
    expect(
      censusRows(
        [
          { id: "gid://shopify/Order/1", tags: ["Change", "Order #200"] },
          { id: "gid://shopify/Order/2", tags: ["Change", "Order #100", "Order #101"] },
          { id: "gid://shopify/Order/3", tags: ["Change", "Order #1000"] },
        ],
        ours
      )
    ).toEqual([
      { order_id: "1", source_order_id: null },
      { order_id: "2", source_order_id: null },
      { order_id: "3", source_order_id: null },
    ]);
  });
});

describe("an operator funds one legacy exchange line from its pre-S1 session (Santi 30 Oct, A)", () => {
  const exchangeTo = (id: number, order: string) => ({
    productsorderId: id,
    lane: "exchange",
    cls: "paid",
    reason: `exchange order #${order}`,
    returnStatus: "CLOSED",
    evidence: {
      lane: "exchange",
      orderGid: `gid://shopify/Order/${order}`,
      orderName: `#${order}`,
      lineItemId: `gid://shopify/LineItem/${order}9`,
      variantGid: "gid://shopify/ProductVariant/42",
      quantity: 1,
      unitCents: 6200,
      currency: "EUR",
    },
  });
  const shopifyOrder = (gid: string) => ({
    data: {
      order: {
        id: gid,
        name: `#${gid.split("/").pop()}`,
        tags: ["Change", "Order #100"],
        customer: { id: CUSTOMER },
        lineItems: {
          nodes: [{ id: `${gid.replace("Order", "LineItem")}9`, quantity: 1, variant: { id: "gid://shopify/ProductVariant/42" }, originalUnitPriceSet: { shopMoney: { amount: "62.00", currencyCode: "EUR" } } }],
        },
      },
    },
  });
  const session = (over: any = {}) => async (id: string) => ({
    ok: true as const,
    session: { id, payment_status: "paid", amount_total: 1000, metadata: { id: "100" }, ...over },
  });
  const input = (over: any = {}) => ({ orderId: "500", productsorderId: 4, stripeSessionId: "cs_old", fundedCents: 600, by: "santi", evidence: "email 12 Jul", ...over });

  /** Lines 4 → order 500 and 5 → order 501: done reconciled exchanges Stripe could not allocate. */
  async function unfundedExchanges() {
    await seedRow(4, { action: "CAMBIO", newVariant: "42" });
    await seedRow(5, { action: "CAMBIO", newVariant: "42" });
    const noSplit = { ok: false, reason: "paid Stripe session cs_old for order 100 carries no split" };
    await write(
      [
        { id: 4, c: exchangeTo(4, "500"), over: { action: "CAMBIO", newVariantId: "42" } },
        { id: 5, c: exchangeTo(5, "501"), over: { action: "CAMBIO", newVariantId: "42" } },
      ],
      "CAMBIO",
      new Map([[4, noSplit], [5, noSplit]])
    );
    answers.ReconcileOrderById = (v: any) => shopifyOrder(v.id);
  }

  it("the refusal names the script with this order and its line", async () => {
    await unfundedExchanges();
    const { replacementFundingOf } = await import("@/db/replacementLines");
    expect(await replacementFundingOf({ id: "500", sourceIdentifier: null })).toEqual({
      kind: "unfunded",
      sourceOrderId: "100",
      reason: "replacement-without-funding",
      sourceLines: [4],
    });
    const [alert] = await q(`SELECT body FROM ops_alerts WHERE dedupe_key = 'replacement-unfunded:500'`);
    expect(alert.body).toContain("scripts/fund-replacement-line.ts --order 500 --line 4 ");
  });

  it("--write records who and why with the line in one statement; the order is valued from then on", async () => {
    await unfundedExchanges();
    const { fundReplacementLine } = await import("@/lib/settlement/replacementFunding");
    const out = await fundReplacementLine(sys, input(), session(), { write: true });
    expect(out).toMatchObject({ ok: true, written: true });
    expect(await q(`SELECT order_id, source_productsorder_id, stripe_session_id, session_amount_cents, funded_cents, decided_by, evidence FROM replacement_funding_decisions`)).toEqual([
      { order_id: "500", source_productsorder_id: 4, stripe_session_id: "cs_old", session_amount_cents: 1000, funded_cents: 600, decided_by: "santi", evidence: "email 12 Jul" },
    ]);
    expect(await q(`SELECT order_id, line_item_id, variant_id, source_productsorder_id, stripe_funded_cents FROM replacement_lines`)).toEqual([
      { order_id: "500", line_item_id: "gid://shopify/LineItem/5009", variant_id: "gid://shopify/ProductVariant/42", source_productsorder_id: 4, stripe_funded_cents: 600 },
    ]);
    const { replacementFundingOf } = await import("@/db/replacementLines");
    const funding = await replacementFundingOf({ id: "500", sourceIdentifier: null });
    expect(funding).toMatchObject({ kind: "funded", funding: { sourceOrderId: "100" } });
    expect((funding as any).funding.lineByLineItem.get("gid://shopify/LineItem/5009")).toEqual({ totalCents: 5600, quantity: 1 });
    // A second time: already funded.
    expect(await fundReplacementLine(sys, input({ fundedCents: 1 }), session(), { write: true })).toMatchObject({ ok: false, reason: expect.stringContaining("already funded") });
  });

  it("dry-run writes nothing", async () => {
    await unfundedExchanges();
    const { fundReplacementLine } = await import("@/lib/settlement/replacementFunding");
    expect(await fundReplacementLine(sys, input(), session(), { write: false })).toMatchObject({ ok: true, written: false });
    expect(await q(`SELECT * FROM replacement_funding_decisions`)).toEqual([]);
    expect(await q(`SELECT * FROM replacement_lines`)).toEqual([]);
  });

  it("a session's amount is spent once across lines", async () => {
    await unfundedExchanges();
    const { fundReplacementLine } = await import("@/lib/settlement/replacementFunding");
    expect(await fundReplacementLine(sys, input(), session(), { write: true })).toMatchObject({ ok: true, written: true });
    expect(await fundReplacementLine(sys, input({ orderId: "501", productsorderId: 5, fundedCents: 401 }), session(), { write: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("has left: 400 of 1000"),
    });
    expect(await fundReplacementLine(sys, input({ orderId: "501", productsorderId: 5, fundedCents: 400 }), session(), { write: true })).toMatchObject({ ok: true, written: true });
    expect((await q(`SELECT count(*)::int AS n FROM replacement_lines`))[0].n).toBe(2);
  });

  it("the statement re-checks the budget: a decision written after the read wins", async () => {
    await unfundedExchanges();
    const { fundReplacementLine } = await import("@/lib/settlement/replacementFunding");
    // Another operator spends the whole session after this run read its budget
    // (the Shopify read comes after it), before this run's statement.
    answers.ReconcileOrderById = async (v: any) => {
      await q(
        `INSERT INTO replacement_funding_decisions (order_id, source_productsorder_id, stripe_session_id, session_amount_cents, funded_cents, decided_by, evidence)
         VALUES ('999', 99, 'cs_old', 1000, 1000, 'other', 'x')`
      );
      return shopifyOrder(v.id);
    };
    const out = await fundReplacementLine(sys, input(), session(), { write: true });
    expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("meanwhile") });
    expect(await q(`SELECT * FROM replacement_lines`)).toEqual([]);
    expect((await q(`SELECT count(*)::int AS n FROM replacement_funding_decisions`))[0].n).toBe(1);
  });

  it("W4's approved funding shares the session's budget: read before, and re-checked in the statement (rev 4.3 #5)", async () => {
    await unfundedExchanges();
    const { fundReplacementLine } = await import("@/lib/settlement/replacementFunding");
    // W4 approved 500 of cs_old for another basket's exchange line.
    const w4 = async (cents: number, po: number) => {
      const [{ id }] = await q(
        `INSERT INTO return_submissions (email_locale, email_locale_basis, order_id, state, provenance, tender, return_method, return_leg_cents,
           outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
           stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
         VALUES ('es', 'request', '100', 'accepted', 'legacy', 'refund', 'CORREOS', 0, 0, 0, 5000, 5000, 0, 0, 0, 0, 0, now()) RETURNING id`
      );
      await q(
        `INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action, new_variant_id,
           returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
         VALUES ($1, 'accepted', $2, $3, 1, 'CAMBIO', '42', 5000, 5000, 0, $4, 5000)`,
        [id, po, String(700 + po), cents]
      );
      await q(
        `INSERT INTO legacy_terms_approvals (submission_id, productsorder_id, return_id, returned_cents, pay_cents,
           stripe_funded_cents, stripe_sessions, approved_by, evidence)
         VALUES ($1, $2, $3, 5000, 0, $4, '{cs_old}', 'santi', 'W4')`,
        [id, po, RETURN, cents]
      );
      await q(
        `INSERT INTO legacy_terms_funding (submission_id, productsorder_id, stripe_session_id, session_amount_cents,
           funded_cents, approved_by, evidence)
         VALUES ($1, $2, 'cs_old', 1000, $3, 'santi', 'W4')`,
        [id, po, cents]
      );
    };
    await w4(500, 60);
    expect(await fundReplacementLine(sys, input(), session(), { write: false })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("has left: 500 of 1000"),
    });
    // W4 takes 100 more after this run read its budget: the statement counts it.
    answers.ReconcileOrderById = async (v: any) => {
      await w4(100, 61);
      return shopifyOrder(v.id);
    };
    expect(await fundReplacementLine(sys, input({ fundedCents: 500 }), session(), { write: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("meanwhile"),
    });
    expect(await q(`SELECT * FROM replacement_lines`)).toEqual([]);
  });

  it("refuses an unpaid session, another order's, an S1 session, and missing or wrong input", async () => {
    await unfundedExchanges();
    const { fundReplacementLine } = await import("@/lib/settlement/replacementFunding");
    const refused = async (d: any, s: any, text: string) =>
      expect(await fundReplacementLine(sys, input(d), s, { write: true })).toMatchObject({ ok: false, reason: expect.stringContaining(text) });
    await refused({}, session({ payment_status: "unpaid" }), "is not paid");
    await refused({}, session({ metadata: { id: "101" } }), "names order 101, not the source order 100");
    await refused({}, session({ metadata: { id: "100", submission_id: "7" } }), "not a pre-S1 payment");
    await refused({}, async () => ({ ok: true as const, session: null }), "no Stripe session");
    await refused({ fundedCents: 1001 }, session(), "has left: 1000 of 1000");
    await refused({ fundedCents: 0 }, session(), "--cents must be an integer > 0");
    await refused({ evidence: " " }, session(), "--evidence");
    await refused({ by: "" }, session(), "--by");
    await refused({ orderId: "777" }, session(), "0 done reconciled exchange records name order 777");
    await refused({ productsorderId: 5 }, session(), "0 done reconciled exchange records name order 500 for line 5");
    answers.ReconcileOrderById = () => ({ data: { order: { ...shopifyOrder("gid://shopify/Order/500").data.order, tags: ["Change", "Order #101"] } } });
    await refused({}, session(), "is not this line's exchange");
    // Only a DONE record identifies the order: one that is not done names nothing yet.
    await q(`UPDATE settlement_operations SET state = 'unresolved' WHERE kind = 'exchange_order' AND 5 = ANY (members)`);
    answers.ReconcileOrderById = (v: any) => shopifyOrder(v.id);
    await refused({ orderId: "501", productsorderId: 5, fundedCents: 1 }, session(), "0 done reconciled exchange records name order 501");
    // An S2 submission's exchange is funded at submission, never by this path.
    await q(`UPDATE settlement_operations SET state = 'done' WHERE kind = 'exchange_order' AND 5 = ANY (members)`);
    await q(`UPDATE return_submissions SET state = 'accepted', accepted_at = COALESCE(accepted_at, now())`);
    await refused({ orderId: "501", productsorderId: 5, fundedCents: 1 }, session(), "0 done reconciled exchange records name order 501");
    expect(await q(`SELECT * FROM replacement_funding_decisions`)).toEqual([]);
    expect(await q(`SELECT * FROM replacement_lines`)).toEqual([]);
  });
});

describe("0011 holds a funding decision to its session", () => {
  it("funded ≤ the session total, > 0, with who and why; one decision per line", async () => {
    const defs = (await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'replacement_funding_decisions'::regclass AND contype = 'c'`)).map((r: any) => r.def);
    expect(defs).toEqual(expect.arrayContaining([
      "CHECK ((funded_cents <= session_amount_cents))",
      "CHECK ((funded_cents > 0))",
      "CHECK ((session_amount_cents > 0))",
      "CHECK ((length(TRIM(BOTH FROM decided_by)) > 0))",
      "CHECK ((length(TRIM(BOTH FROM evidence)) > 0))",
    ]));
    const [idx] = await q(`SELECT indexdef FROM pg_indexes WHERE indexname = 'replacement_funding_decisions_line_idx'`);
    expect(idx.indexdef).toContain("UNIQUE INDEX");
    expect(idx.indexdef).toContain("(order_id, source_productsorder_id)");
  });
});

// Production, 30 Oct: R1 recorded #34911's return (Return/37215633734) as a
// reconciled submission of #34700 for row 181, because the pre-S1 confirm write
// stamped that return_id on rows of three orders sharing variant 46943269945670.
describe("voiding a reconciled record built on another order's return", () => {
  const RET = "gid://shopify/Return/37215633734";
  const OWNER = "gid://shopify/Order/11700404060486";
  const ORDERS = [
    { id: "11625720185158", number: "#34700", po: 181 },
    { id: "11700404060486", number: "#34911", po: 189 },
    { id: "11793110000000", number: "#34934", po: 184 },
  ];
  const evidence = (orderGid: string) => async () => ({
    ok: true as const,
    value: { id: RET, status: "CLOSED", order: { id: orderGid, name: "#34911" } } as any,
  });

  /** The three rows, then the wrong record exactly as R1 wrote it: one unresolved gift_card op on 181. */
  async function wrongRecord() {
    for (const o of ORDERS) {
      await q(`INSERT INTO orders (id, order_number) VALUES ($1, $2)`, [o.id, o.number]);
      await q(
        `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
           quantity, changed, action, confirmed, return_id, return_line_item_id, transaction_id, refunded, credit, new_variant_id)
         VALUES ($1, $2, $3, 'p', 't', 'M', '46943269945670', '50.00', 1, false, 'CAMBIO', true, $4, $5, null, true, true,
                 'gid://shopify/ProductVariant/42')`,
        [o.po, o.id, String(700 + o.po), RET, `gid://shopify/ReturnLineItem/${o.po}`]
      );
    }
    const { reconciliationRecord, recordReconciliation } = await import("@/lib/settlement/reconcileLedger");
    const t = terms([181], "CAMBIO");
    t.tender = "credit" as any;
    const facts = lineFacts(181, { orderId: "11625720185158", orderNumber: "#34700", returnId: RET, action: "CAMBIO", newVariantId: "42", credit: true });
    const record = reconciliationRecord(
      t,
      [{ line: facts, classification: { productsorderId: 181, lane: "credit", cls: "ambiguous", reason: "no gift card", returnStatus: "CLOSED" } as any, customerGid: CUSTOMER }],
      "santi"
    );
    const [order] = await q(`SELECT * FROM orders WHERE id = '11625720185158'`);
    const done = await recordReconciliation(sys, { ...order, orderNumber: order.order_number, frozenReturnMethod: null } as any, t, record);
    expect(done.recorded).toBe(true);
    const [sub] = await q(`SELECT id::text AS id FROM return_submissions`);
    const [op] = await q(`SELECT id::text AS id, kind, state FROM settlement_operations`);
    expect(op).toMatchObject({ kind: "gift_card", state: "unresolved" });
    return { submissionId: sub.id, opId: op.id };
  }

  it("--write voids it with who and why, keeps all history, and frees row 181", async () => {
    const { submissionId, opId } = await wrongRecord();
    const { reconciliationCoverage } = await import("@/lib/settlement/reconcileLedger");
    const { standingReconciliations } = await import("@/lib/settlement/ledger");
    expect((await reconciliationCoverage()).covered.has(181)).toBe(true);

    const { voidForeignReconciliation } = await import("@/lib/settlement/voidReconciliation");
    const out = await voidForeignReconciliation(sys, { productsorderId: 181 }, { by: "santi", evidence: "R1 grouped #34911-R1 across orders" }, evidence(OWNER), { write: true });
    expect(out).toMatchObject({ ok: true, written: true });

    expect(await q(`SELECT state FROM return_submissions`)).toEqual([{ state: "voided" }]);
    expect(await q(`SELECT state FROM settlement_operations`)).toEqual([{ state: "void" }]);
    expect(await q(`SELECT submission_id::text AS s, return_id, return_order_id, voided_by, evidence FROM reconciliation_voids`)).toEqual([
      { s: submissionId, return_id: RET, return_order_id: OWNER, voided_by: "santi", evidence: "R1 grouped #34911-R1 across orders" },
    ]);
    // History stays: the submission line and the alert are not deleted.
    expect((await q(`SELECT count(*)::int AS n FROM submission_lines`))[0].n).toBe(1);
    expect((await q(`SELECT count(*)::int AS n FROM ops_alerts`))[0].n).toBe(1);

    // Row 181 is free: nothing covers it or stands on it any more.
    expect((await reconciliationCoverage()).covered.has(181)).toBe(false);
    expect((await standingReconciliations([181])).size).toBe(0);

    // And the void operation matches no fence: never claimed, done or rejected.
    const { claim, getOperation, recordReconciliationRejected } = await import("@/lib/settlement/ledger");
    expect(await claim(sys, opId, "00000000-0000-0000-0000-000000000001")).toBeNull();
    expect(await recordReconciliationRejected(sys, opId, "x", "santi")).toBe(false);
    const { resolveOperation } = await import("@/lib/settlement/operator");
    expect(await resolveOperation(sys, (await getOperation(opId))!, { verdict: "done", evidence: "x", by: "santi" } as any, { write: true })).toMatchObject({ ok: false });
    expect(await q(`SELECT state FROM settlement_operations`)).toEqual([{ state: "void" }]);

    // Voided once: a second run finds no reconciled record.
    expect(await voidForeignReconciliation(sys, { submissionId }, { by: "santi", evidence: "again" }, evidence(OWNER), { write: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("0 reconciled records"),
    });
  });

  it("a voided record no longer blocks a new record on its row", async () => {
    await wrongRecord();
    const { voidForeignReconciliation } = await import("@/lib/settlement/voidReconciliation");
    await voidForeignReconciliation(sys, { productsorderId: 181 }, { by: "santi", evidence: "foreign" }, evidence(OWNER), { write: true });
    const { reconciliationRecord, recordReconciliation } = await import("@/lib/settlement/reconcileLedger");
    const t = terms([181], "CAMBIO");
    const facts = lineFacts(181, { orderId: "11625720185158", returnId: RET, action: "CAMBIO", newVariantId: "42" });
    const record = reconciliationRecord(t, [{ line: facts, classification: { ...ambiguous(181), lane: "exchange" } as any, customerGid: CUSTOMER }], "test");
    const [order] = await q(`SELECT * FROM orders WHERE id = '11625720185158'`);
    expect((await recordReconciliation(sys, { ...order, orderNumber: order.order_number, frozenReturnMethod: null } as any, t, record)).recorded).toBe(true);
  });

  it("a voided record never sends, and holds no D3 decision on its row", async () => {
    const { opId } = await wrongRecord();
    const { voidForeignReconciliation } = await import("@/lib/settlement/voidReconciliation");
    await voidForeignReconciliation(sys, { productsorderId: 181 }, { by: "santi", evidence: "foreign" }, evidence(OWNER), { write: true });
    // Its operations are still records of a reconciliation: even forced back to
    // a sendable state, recovery never lists them.
    await q(`UPDATE settlement_operations SET state = 'pending'`);
    const { recoverableOperations } = await import("@/lib/settlement/ledger");
    expect((await recoverableOperations(10)).map((o) => o.id)).not.toContain(opId);
    await q(`UPDATE settlement_operations SET state = 'void'`);
    // A void operation does not hold the row from an action decision (D3).
    await q(`UPDATE productsorder SET action = NULL, new_variant_id = NULL, refunded = false WHERE id = 181`);
    const { decideLineAction } = await import("@/lib/settlement/lineAction");
    expect(await decideLineAction(sys, { productsorderId: 181, action: "DEVOLUCIÓN", newVariantId: null, by: "santi", evidence: "x" })).toEqual({ ok: true });
  });

  it("dry-run writes nothing; refuses a return that IS the record's order's, missing evidence, or a done record", async () => {
    const { submissionId } = await wrongRecord();
    const { voidForeignReconciliation } = await import("@/lib/settlement/voidReconciliation");
    expect(await voidForeignReconciliation(sys, { productsorderId: 181 }, { by: "santi", evidence: "x" }, evidence(OWNER), { write: false })).toMatchObject({ ok: true, written: false });
    expect(await voidForeignReconciliation(sys, { productsorderId: 181 }, { by: "santi", evidence: "x" }, evidence("gid://shopify/Order/11625720185158"), { write: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not foreign"),
    });
    expect(await voidForeignReconciliation(sys, { productsorderId: 181 }, { by: "santi", evidence: " " }, evidence(OWNER), { write: true })).toMatchObject({ ok: false, reason: expect.stringContaining("--evidence") });
    expect(await voidForeignReconciliation(sys, { productsorderId: 181 }, { by: "santi", evidence: "x" }, async () => ({ ok: false as const, error: "timeout" }), { write: true })).toMatchObject({ ok: false, reason: expect.stringContaining("unreadable") });
    await q(`UPDATE settlement_operations SET state = 'done'`);
    expect(await voidForeignReconciliation(sys, { submissionId }, { by: "santi", evidence: "x" }, evidence(OWNER), { write: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("done operation"),
    });
    expect(await q(`SELECT state FROM return_submissions`)).toEqual([{ state: "reconciled" }]);
    expect(await q(`SELECT * FROM reconciliation_voids`)).toEqual([]);
  });
});
