import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { censusRun, publishedRun } from "./support/decisions";
import { sys, vid } from "./support/verified";

// F4-4a §5 [F4] / S1: a legacy parcel is recorded ONLY from an operator's
// decision, in one transaction, with membership checked against the Shopify
// manifest both ways. Real SQL (every migration through 0018) on PGlite; the
// legacy terms (fee table, catalogue, the Shopify return read) are tested on
// their own, so here they are a fixed price per basket.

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
const priced = vi.hoisted(() => ({ baskets: [] as number[][] }));
vi.mock("@/lib/settlement/legacyTerms", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/legacyTerms")>();
  return {
    ...actual,
    legacyTerms: async (_order: unknown, basket: any[]) => {
      priced.baskets.push(basket.map((r) => r.id).sort());
      const n = basket.length;
      return {
        ok: true,
        terms: {
          tender: basket[0].credit ? "credit" : "refund",
          agreement: {
            returnLegCents: 500, outboundLegCents: 0, chargedFeeCents: 500, returnedValueCents: 5000 * n,
            replacementValueCents: 0, netCents: 5000 * n - 500, stripeChargeCents: 0, waivedCents: 0,
            owedCents: 5000 * n - 500, residualCents: 0,
          },
          lines: basket.map((r) => ({
            productsorder_id: r.id, shopify_line_item_id: `li-${r.id}`, fulfillment_line_item_id: `gid://shopify/FulfillmentLineItem/${r.id}`,
            return_line_item_id: r.return_line_item_id, quantity: r.quantity, action: r.action, new_variant_id: r.new_variant_id ?? null,
            reason: null, notes: null, returned_cents: 5000, replacement_cents: 0, pay_cents: 4500, stripe_funded_cents: 0,
          })),
        },
      };
    },
  };
});

// Exchange reservation plan R2-1: the replacement's SKU, on the lifecycle's own read.
const skus = vi.hoisted(() => ({ fn: (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id.split("/").pop()!, `SKU-R${id.split("/").pop()}`])) }));
vi.mock("@/lib/lifecycle/variantSkus", () => {
  const variantSkus = async (ids: readonly string[]) => skus.fn(ids);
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

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const R1 = "gid://shopify/Return/1";
/** Rev 5 R5-1: the pricing inputs the entry point supplies (legacyTerms is mocked in this file). */
const rli = (id: number) => `gid://shopify/ReturnLineItem/${id}`;

async function row(
  id: number,
  over: { refunded?: boolean; credit?: boolean; returnId?: string; action?: string | null; newVariantId?: string } = {}
) {
  await q(`INSERT INTO orders (id, order_number) VALUES ('100', '#100') ON CONFLICT DO NOTHING`);
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
       action, confirmed, return_id, return_line_item_id, refunded, credit, new_variant_id)
     VALUES ($1, '100', $2, 'p', 't', 'M', 'v', '50.00', 1, false, $3, true, $4, $5, $6, $7, $8)`,
    [id, `li-${id}`, over.action === undefined ? "DEVOLUCIÓN" : over.action, over.returnId ?? R1, rli(id), over.refunded ?? false, over.credit ?? false,
     over.newVariantId ?? null]
  );
}
async function manifest(gid: string, ids: number[]) {
  await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'shopify_return', $1, $2::jsonb)`, [
    gid,
    JSON.stringify({ orderGid: "gid://shopify/Order/100", status: "OPEN", lines: ids.map((id) => ({ returnLineItemId: rli(id), quantity: 1, sku: `SKU-${id}` })) }),
  ]);
}
async function decide(returns: string[]) {
  const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
  await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload)
           VALUES ('100', 'amphora_record', 'RET 7', $1::jsonb) ON CONFLICT DO NOTHING`,
    [JSON.stringify({ id: "RET 7", internal_status: "FINISHED", carrier: "UPS", carrier_number: "1Z7", carrier_url: "https://ups/1Z7" })]);
  return recordParcelDecision(sys as any, {
    orderId: "100",
    payload: { returns, method: "AMPHORA", amphoraReturnId: "RET 7", labelId: null },
    decidedBy: "santi",
    censusRunId: await publishedRun(env.pg as any),
    evidence: { sheetRow: 3 },
  });
}
const record = async (decisionId: string) => (await import("@/lib/parcels/legacyParcel")).recordLegacyParcel(sys as any, decisionId);
const snapshot = async () => ({
  registrations: await q(`SELECT origin, decision_id IS NOT NULL AS decided, amphora_return_id FROM parcel_registrations`),
  submissions: await q(`SELECT tender, provenance FROM return_submissions ORDER BY tender`),
  links: await q(`SELECT decided_by, shopify_return_id FROM registration_links ORDER BY submission_id`),
  shipments: await q(`SELECT method FROM return_shipments`),
  lines: await q(`SELECT productsorder_id, submission_id IS NOT NULL AS owned, sku FROM parcel_lines ORDER BY productsorder_id`),
  reservations: await q(`SELECT productsorder_id, source FROM receipt_reservations ORDER BY productsorder_id`),
});

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  priced.baskets.length = 0;
});

describe("recordLegacyParcel", () => {
  it("Codex F16: a CORREOS parcel keeps Correos' locator and carrier — Amphora's UPS carrier is ignored", async () => {
    await row(1);
    await manifest(R1, [1]);
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload)
             VALUES ('100', 'amphora_record', 'RET 7', $1::jsonb)`,
      [JSON.stringify({ id: "RET 7", internal_status: "RECEIVED", carrier: "UPS", carrier_number: "1Z7", carrier_url: "https://ups/1Z7" })]);
    const [label] = await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('100', 'PQ123ES', 'x') RETURNING id`);
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    const decision = await recordParcelDecision(sys as any, {
      orderId: "100",
      payload: { returns: [R1], method: "CORREOS", amphoraReturnId: "RET 7", labelId: label.id, carrier: "UPS", locator: "1Z7" } as any,
      decidedBy: "santi",
      censusRunId: await publishedRun(env.pg as any),
      evidence: { sheetRow: 4 },
    });
    expect(await record(decision)).toMatchObject({ ok: true });
    expect(await q(`SELECT locator, carrier, carrier_url, status FROM parcel_registrations`)).toEqual([
      { locator: "PQ123ES", carrier: "CORREOS", carrier_url: null, status: "RECEIVED" },
    ]);
  });

  it("Codex F13: a replay after set-line-action attaches the new owner to the EXISTING manifest line", async () => {
    await row(1);
    await row(2, { action: null }); // no action yet: travels unowned
    await manifest(R1, [1, 2]);
    const decision = await decide([R1]);
    expect(await record(decision)).toMatchObject({ ok: true });
    expect((await snapshot()).lines).toEqual([
      { productsorder_id: 1, owned: true, sku: "SKU-1" },
      { productsorder_id: 2, owned: false, sku: "SKU-2" },
    ]);
    // set-line-action gives row 2 its action; the replay records its basket.
    await q(`UPDATE productsorder SET action = 'DEVOLUCIÓN' WHERE id = 2`);
    const again = await record(decision);
    expect(again).toMatchObject({ ok: true });
    const lines = await q(`SELECT l.productsorder_id, l.submission_id, l.shopify_return_line_item_id, sl.submission_id AS line_owner
                             FROM parcel_lines l LEFT JOIN submission_lines sl
                               ON sl.productsorder_id = l.productsorder_id AND sl.submission_id = l.submission_id
                            ORDER BY l.productsorder_id`);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ productsorder_id: 2, shopify_return_line_item_id: rli(2) });
    expect(lines[1].submission_id).not.toBeNull();
    expect(lines[1].line_owner).toBe(lines[1].submission_id);
  });

  it("records the whole manifest in one parcel: a submission per return × tender, settled siblings unowned and spent", async () => {
    await row(1);
    await row(2, { credit: true });
    await row(3, { refunded: true });
    await manifest(R1, [1, 2, 3]);
    const decision = await decide([R1]);

    const out = await record(decision);
    expect(out).toMatchObject({ ok: true });
    expect(priced.baskets).toEqual([[1], [2]]);
    const snap = await snapshot();
    expect(snap.registrations).toEqual([{ origin: "legacy", decided: true, amphora_return_id: "RET 7" }]);
    expect(snap.submissions).toEqual([
      { tender: "credit", provenance: "legacy" },
      { tender: "refund", provenance: "legacy" },
    ]);
    expect(snap.links).toEqual([
      { decided_by: "santi", shopify_return_id: R1 },
      { decided_by: "santi", shopify_return_id: R1 },
    ]);
    expect(snap.shipments).toEqual([{ method: "AMPHORA" }, { method: "AMPHORA" }]);
    expect(snap.lines).toEqual([
      { productsorder_id: 1, owned: true, sku: "SKU-1" },
      { productsorder_id: 2, owned: true, sku: "SKU-2" },
      { productsorder_id: 3, owned: false, sku: "SKU-3" },
    ]);
    expect(snap.reservations).toEqual([{ productsorder_id: 3, source: "historical" }]);

    // A second call writes nothing new.
    const again = await record(decision);
    expect(again).toMatchObject({ ok: true, registrationId: (out as any).registrationId });
    expect(await snapshot()).toEqual(snap);
  });

  it("D11-A: a legacy parcel and its submissions take the census language — the order's stored one", async () => {
    await row(1);
    await row(2, { credit: true });
    await manifest(R1, [1, 2]);
    await q(`UPDATE orders SET locale = 'en' WHERE id = '100'`);
    expect(await record(await decide([R1]))).toMatchObject({ ok: true });
    expect(await q(`SELECT DISTINCT email_locale, email_locale_basis FROM parcel_registrations`)).toEqual([{ email_locale: "en", email_locale_basis: "order-record" }]);
    expect(await q(`SELECT DISTINCT email_locale, email_locale_basis FROM return_submissions`)).toEqual([{ email_locale: "en", email_locale_basis: "order-record" }]);
  });

  it("D11-A: an order with no stored language: Spanish, and the basis says it was never stated", async () => {
    await row(1);
    await manifest(R1, [1]);
    expect(await record(await decide([R1]))).toMatchObject({ ok: true });
    expect(await q(`SELECT DISTINCT email_locale, email_locale_basis FROM parcel_registrations`)).toEqual([{ email_locale: "es", email_locale_basis: "no-record" }]);
    expect(await q(`SELECT DISTINCT email_locale, email_locale_basis FROM return_submissions`)).toEqual([{ email_locale: "es", email_locale_basis: "no-record" }]);
  });

  it("membership both ways: a row claiming the return but absent from the manifest refuses the decision, nothing written", async () => {
    await row(1);
    await row(2);
    await manifest(R1, [1]);
    expect(await record(await decide([R1]))).toEqual({ ok: false, held: `manifest-mismatch:${R1}:row-2-not-in-manifest` });
    expect(await q(`SELECT * FROM parcel_registrations`)).toEqual([]);
  });

  it("a manifest line no row carries refuses the decision", async () => {
    await row(1);
    await manifest(R1, [1, 9]);
    expect(await record(await decide([R1]))).toEqual({ ok: false, held: `manifest-mismatch:${R1}:${rli(9)}:0-rows` });
  });

  it("no manifest read at cutover: the decision is refused at its write; a decision written without it is held", async () => {
    await row(1);
    // Rev 5 code review (P1-4): a decision proves its subjects were captured under its order.
    await expect(decide([R1])).rejects.toMatchObject({ code: "RG001" });
    // Defense in depth: a decision row that bypassed the command is still held by the writer.
    const [d] = await q(`INSERT INTO parcel_decisions (order_id, payload, decided_by, evidence)
                         VALUES ('100', $1::jsonb, 'santi', '{}'::jsonb) RETURNING id`,
      [JSON.stringify({ returns: [R1], method: "AMPHORA", amphoraReturnId: "RET 7", labelId: null })]);
    expect(await record(d.id)).toEqual({ ok: false, held: `no-manifest:${R1}` });
  });

  it("Rev 5 code review (P1-4): a decision naming another order's subject, or a disposed one, is refused whole", async () => {
    await row(1);
    await manifest(R1, [1]);
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('999', 'amphora_record', 'RET 9', '{}'::jsonb)`);
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    const other = recordParcelDecision(sys as any, {
      orderId: "100",
      payload: { returns: [R1], method: "AMPHORA", amphoraReturnId: "RET 9", labelId: null },
      decidedBy: "santi",
      censusRunId: await publishedRun(env.pg as any),
      evidence: {},
    });
    await expect(other).rejects.toMatchObject({ code: "RG001" });
    await q(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by, decision_id, decision)
             VALUES ('100', 'shopify_return', $1, 'never-shipped', '{}'::jsonb, 'santi', gen_random_uuid(), '{}'::jsonb)`, [R1]);
    await expect(decide([R1])).rejects.toMatchObject({ code: "RG001" });
    expect(await q(`SELECT id FROM parcel_decisions`)).toEqual([]);
  });

  it("a disposed row travels unowned, gets no submission and nothing reserved", async () => {
    await row(1);
    await row(2);
    await q(`INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
             VALUES (2, '100', 'not-a-return', '{}'::jsonb, 'santi', gen_random_uuid(), '{}'::jsonb, $1)`, [await censusRun(q, { only: [2] })]);
    await manifest(R1, [1, 2]);
    expect(await record(await decide([R1]))).toMatchObject({ ok: true });
    expect(priced.baskets).toEqual([[1]]);
    expect((await snapshot()).lines).toEqual([
      { productsorder_id: 1, owned: true, sku: "SKU-1" },
      { productsorder_id: 2, owned: false, sku: "SKU-2" },
    ]);
  });

  it("a guard refusing inside the transaction rolls the WHOLE decision back", async () => {
    await row(1);
    await manifest(R1, [1]);
    const decision = await decide([R1]);
    // A disposition lands between the reads and the write: the basket's guard
    // refuses in SQL, and nothing of the decision survives.
    const { recordLegacyParcel } = await import("@/lib/parcels/legacyParcel");
    const ledger = await import("@/lib/settlement/ledger");
    const original = ledger.standingReconciliations;
    const spy = vi.spyOn(ledger, "standingReconciliations").mockImplementation(async (ids: readonly number[]) => {
      await q(`INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
               VALUES (1, '100', 'paid-outside', '{}'::jsonb, 'santi', gen_random_uuid(), '{}'::jsonb, $1) ON CONFLICT DO NOTHING`, [await censusRun(q, { only: [1] })]);
      return original(ids);
    });
    try {
      expect(await recordLegacyParcel(sys as any, decision)).toEqual({ ok: false, held: `legacy-not-recorded:${R1}` });
    } finally {
      spy.mockRestore();
    }
    const snap = await snapshot();
    expect(snap.registrations).toEqual([]);
    expect(snap.submissions).toEqual([]);
    expect(snap.lines).toEqual([]);
  });

  it("R2-1: the legacy acceptance holds its exchange's replacement at Amphora, in the same transaction", async () => {
    await row(1, { action: "CAMBIO", newVariantId: "gid://shopify/ProductVariant/55" });
    await row(2);
    await manifest(R1, [1, 2]);
    expect(await record(await decide([R1]))).toMatchObject({ ok: true });
    const holds = await q(`SELECT h.productsorder_id, h.replacement_variant_id, h.replacement_sku, h.state, s.provenance
                             FROM amphora_stock_holds h JOIN return_submissions s ON s.id = h.submission_id`);
    expect(holds).toEqual([
      { productsorder_id: 1, replacement_variant_id: "gid://shopify/ProductVariant/55", replacement_sku: "SKU-R55", state: "requested", provenance: "legacy" },
    ]);
    expect(await q(`SELECT kind, state, seq FROM shipment_effects WHERE stock_hold_id IS NOT NULL`)).toEqual([
      { kind: "amphora_reserve", state: "undispatched", seq: null },
    ]);
  });

  it("R2-1: a replacement Shopify gives no SKU is not held, and ops hear of it; the parcel is still recorded", async () => {
    await row(1, { action: "CAMBIO", newVariantId: "gid://shopify/ProductVariant/56" });
    await manifest(R1, [1]);
    const original = skus.fn;
    skus.fn = () => ({});
    try {
      expect(await record(await decide([R1]))).toMatchObject({ ok: true });
    } finally {
      skus.fn = original;
    }
    expect(await q(`SELECT count(*)::int AS n FROM amphora_stock_holds`)).toEqual([{ n: 0 }]);
    expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((r) => r.dedupe_key)).toEqual(["stock-hold-no-sku:100:1"]);
  });

  it("Rev 5 R5-2a: a replacement SKU read that cannot answer holds the decision — never read as 'no SKU'; nothing written", async () => {
    await row(1, { action: "CAMBIO", newVariantId: "gid://shopify/ProductVariant/57" });
    await manifest(R1, [1]);
    const original = skus.fn;
    skus.fn = () => {
      throw new Error("variantSkus: Shopify answered HTTP 503");
    };
    try {
      expect(await record(await decide([R1]))).toEqual({ ok: false, held: "replacement-skus-unreadable:variantSkus: Shopify answered HTTP 503" });
    } finally {
      skus.fn = original;
    }
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM ops_alerts`)).toEqual([{ n: 0 }]);
  });

  it("an accepted submission recorded before parcels existed is LINKED by the decision, not duplicated", async () => {
    await row(1);
    await manifest(R1, [1]);
    await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents,
               outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
               stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
             VALUES ('es', 'request', '33333333-3333-4333-8333-000000000001', '100', 'accepted', 'legacy', 'refund', 'LEGACY', 500, 0, 500, 5000, 0, 4500, 0, 0, 4500, 0, now())`);
    await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
               returned_cents, replacement_cents, pay_cents, stripe_funded_cents, return_line_item_id)
             VALUES ('33333333-3333-4333-8333-000000000001', 'accepted', 1, 'li-1', 1, 'DEVOLUCIÓN', 5000, 0, 4500, 0, $1)`, [rli(1)]);
    expect(await record(await decide([R1]))).toMatchObject({ ok: true, submissions: ["33333333-3333-4333-8333-000000000001"] });
    expect(priced.baskets).toEqual([]);
    expect((await snapshot()).lines).toEqual([{ productsorder_id: 1, owned: true, sku: "SKU-1" }]);
  });
});
