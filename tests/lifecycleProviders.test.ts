import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { settlementDatabase } from "./support/settlementDb";
import { configureShopify } from "./support/serviceEnv";
import { insertShipment } from "./support/parcelShipment";

// The provider effects of the return lifecycle (F4-1 T4), against the REAL
// 0017 SQL on PGlite and the real effect engine: each kind's classification,
// what its outcome writes (and that a failed guard writes nothing), and that
// every statement stays inside its own order and submission.

configureShopify();
process.env.USERNAME_CORREOS = "correos-user";
process.env.PASSWORD_CORREOS = "correos-pass";
process.env.CODIGO_ETIQUETADOR_CORREOS = "LBL1";
process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
process.env.POSTMARK_SERVER_TOKEN = "pm-token";
process.env.NEXT_PUBLIC_APP_URL = "https://returns.example";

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

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  cache: (fn: unknown) => fn,
}));
const shopify = vi.hoisted(() => ({ graphql: vi.fn(), total: vi.fn(), skus: vi.fn() }));
vi.mock("@/db/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/queries")>()),
  shopifyGraphQL: shopify.graphql,
  getOrderTotal: shopify.total,
}));
vi.mock("@/lib/lifecycle/variantSkus", () => {
  const variantSkus = shopify.skus;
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
const refundable = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@/lib/fulfillmentLines", () => ({ refundableQuantities: refundable.fn }));
vi.mock("@/lib/server/replacementOrder", () => ({
  refundSourceFor: async (_order: unknown, fromReturn: unknown) => fromReturn,
}));
const amphora = vi.hoisted(() => ({ post: vi.fn(), approve: vi.fn(), byName: vi.fn(), byIds: vi.fn() }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  postAmphoraReturnBody: amphora.post,
  approveAmphoraReturn: amphora.approve,
  getAmphoraReturnsByOrderName: amphora.byName,
  getAmphoraReturnsByIds: amphora.byIds,
}));
const http = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, isAxiosError: actual.isAxiosError, post: http.post } };
});

import { ensureEffect, runEffect } from "@/lib/lifecycle/effects";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { systemTarget } from "@/lib/server/identity";
import { RETURN_CREATE_MUTATION } from "@/db/queries";
import { shopifyReturnEffect } from "@/lib/lifecycle/providers/shopifyReturn";
import { correosLabelEffect } from "@/lib/lifecycle/providers/correosLabel";
import { amphoraCreateEffect } from "@/lib/lifecycle/providers/amphoraCreate";
import { AmphoraListingUnreadable } from "@/lib/server/amphoraListing";
import { approveClaimGuard, amphoraApproveEffect } from "@/lib/lifecycle/providers/amphoraApprove";
import { notifyEffect, render } from "@/lib/lifecycle/providers/notify";
import { parcelNotifyEffect } from "@/lib/lifecycle/providers/parcelNotify";
import { DOMESTIC_APPROVAL_KEY } from "@/lib/lifecycle/lanes";
import { classifyPostmark } from "@/lib/server/postmark";
import { buildCorreosEmail, buildSelfReturnReminderEmail, buildTrackingUpdateEmail } from "@/lib/emails";

const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "33333333-3333-4333-8333-333333333333";
const OTHER_SUB = "22222222-2222-4222-8222-222222222222";
const OTHER_SHIP = "44444444-4444-4444-8444-444444444444";
const ATTEMPT = "55555555-5555-4555-8555-555555555555";
const FLI1 = "gid://shopify/FulfillmentLineItem/1";
const FLI2 = "gid://shopify/FulfillmentLineItem/2";
const scope = { submissionId: SUB, orderId: "100", generation: 1, job: systemTarget("100", "return-lifecycle") };
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const NEVER = sql`false`;
/** A frozen shopify_return request for row 1 alone (onConfirmed/adopt receive it, T9.5). */
const FROZEN: any = { input: {}, lines: [{ productsorderId: 1, fulfillmentLineItemId: FLI1, quantity: 1, sku: null }], booking: null };
const CORREOS_REQ: any = { orderId: "100", body: "<x/>" };
const AMPHORA_REQ: any = { method: "CORREOS", orderName: "#100", body: {} };

const axiosError = (status: number | null, data?: unknown, code?: string) =>
  Object.assign(new Error(status ? `Request failed with status code ${status}` : `${code}`), {
    isAxiosError: true,
    code,
    response: status ? { status, data } : undefined,
  });
const transport = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

async function seedOrder(id: string, number: string) {
  await q(`INSERT INTO orders (id, order_number, subtotal, email, shipping_name, shipping_address1, shipping_zip,
             shipping_city, shipping_province, shipping_country, shipping_phone, locale)
           VALUES ($1, $2, 0, $3, 'Ana Ruiz Garcia', 'Calle Mayor 12', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'es')`,
    [id, number, `${id}@example.com`]);
}

async function seedSubmission(id: string, orderId: string, shipmentId: string, method: string, state = "processing", emailLocale = "es") {
  await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, lifecycle_generation)
           VALUES ($5, 'request', $1, $2, $3, 'credit', $4, 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, now(), 1)`, [id, orderId, state, method, emailLocale]);
  await insertShipment(q, { id: shipmentId, submissionId: id, orderId, method });
}

/**
 * Order 100: row 1 (variant 111, bought 2, one returned for an exchange to
 * variant 999) and row 2 (variant 222). Order 200 has its own submission,
 * shipment and row, to prove nothing crosses over.
 */
async function seed(method = "CORREOS", state = "processing") {
  await seedOrder("100", "#100");
  await seedOrder("200", "#200");
  await q(`INSERT INTO productsorder (id, line_item, order_id, product_id, title, variant_title, variant_id, price, quantity, changed, new_variant_title)
           VALUES (1, 'L1', '100', 'P1', 'TEE', 'S', '111', '30', 2, false, 'M'),
                  (2, 'L2', '100', 'P2', 'PANTS', 'M', '222', '50', 1, false, NULL),
                  (3, 'L3', '200', 'P3', 'CAP', 'U', '333', '20', 1, false, NULL)`);
  await seedSubmission(SUB, "100", SHIP, method, state);
  await seedSubmission(OTHER_SUB, "200", OTHER_SHIP, method);
  const line = `INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, fulfillment_line_item_id,
                  quantity, action, new_variant_id, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
                VALUES ($1, (SELECT state FROM return_submissions WHERE id = $1), $2, $3, $4, $5, $6, $7, 0, 0, 0, 0, 0)`;
  await q(line, [SUB, 1, "L1", FLI1, 1, "CAMBIO", "gid://shopify/ProductVariant/999"]);
  // The replacement the customer chose at proposal (T9.6).
  await q(`UPDATE submission_lines SET new_variant_title = 'M' WHERE submission_id = $1 AND productsorder_id = 1`, [SUB]);
  await q(line, [SUB, 2, "L2", FLI2, 1, "DEVOLUCIÓN", null]);
  await q(line, [OTHER_SUB, 3, "L3", "gid://shopify/FulfillmentLineItem/3", 1, "DEVOLUCIÓN", null]);
}

/** The checked booking T9.5 freezes for order 100 (row 1 + row 2). */
const BOOKING = {
  sender: { name: "Ana", firstSurname: "Ruiz", address1: "Calle Mayor 12", city: "Madrid", province: "Madrid", zip: "28001", phone: "600000000", email: "100@example.com" },
  customsRequired: false,
  parcel: [
    { productsorderId: 1, quantity: 1, title: "TEE", unitPrice: 30 },
    { productsorderId: 2, quantity: 1, title: "PANTS", unitPrice: 50 },
  ],
};

/** What a confirmed shopify_return froze downstream (T9.5): each line's SKU and the booking. */
async function frozen(booking: unknown = BOOKING) {
  await q(`UPDATE submission_lines SET sku = 'SKU-' || (SELECT p.variant_id FROM productsorder p WHERE p.id = productsorder_id)
            WHERE submission_id = $1`, [SUB]);
  await q(`UPDATE return_shipments SET booking = $2::jsonb WHERE id = $1`, [SHIP, JSON.stringify(booking)]);
}

const run = async (kind: any, commandKey: string, provider: any) => {
  const ref = { shipmentId: SHIP, kind, commandKey };
  await ensureEffect(scope, ref);
  return runEffect({ ref, scope, ...provider });
};
const effect = async (kind: string) => (await q(`SELECT * FROM shipment_effects WHERE kind = $1`, [kind]))[0];

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  vi.clearAllMocks();
});

// ── shopify_return ─────────────────────────────────────────────────────────

describe("shopify_return", () => {
  const ok = (body: unknown) => ({ status: 200, body });
  const noReturns = ok({ data: { order: { returns: { pageInfo: { hasNextPage: false }, nodes: [] } } } });
  const created = ok({
    data: {
      returnCreate: {
        userErrors: [],
        return: {
          id: "gid://shopify/Return/9",
          // Echoed in the opposite order: matching must be by fulfillment line item.
          returnLineItems: {
            nodes: [
              { id: "gid://shopify/ReturnLineItem/B", quantity: 1, fulfillmentLineItem: { id: FLI2 } },
              { id: "gid://shopify/ReturnLineItem/A", quantity: 1, fulfillmentLineItem: { id: FLI1 } },
            ],
          },
          order: { transactions: [{ id: "gid://shopify/OrderTransaction/7", kind: "SALE", status: "SUCCESS", amountSet: { shopMoney: { amount: "80.00" } } }] },
        },
      },
    },
  });

  beforeEach(() => {
    shopify.total.mockResolvedValue({ id: 100, total_price_set: { shop_money: { amount: "80", currency_code: "EUR" }, presentment_money: { amount: "80", currency_code: "EUR" } } });
    refundable.fn.mockResolvedValue(new Map([[FLI1, 2], [FLI2, 1]]));
    // F4-4a [F5]: every lane resolves and freezes its SKUs.
    shopify.skus.mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, `SKU-${id}`])));
  });

  it("prepare freezes today's returnCreate input from the agreement, with the row ↔ fulfillment map", async () => {
    await seed();
    const req = await shopifyReturnEffect(scope, SHIP).prepare();
    expect(req.input).toMatchObject({
      orderId: "gid://shopify/Order/100",
      returnLineItems: [
        { fulfillmentLineItemId: FLI1, quantity: 1 },
        { fulfillmentLineItemId: FLI2, quantity: 1 },
      ],
      returnShippingFee: { amount: { amount: "5.00", currencyCode: "EUR" } },
    });
    expect(req.lines).toEqual([
      { productsorderId: 1, fulfillmentLineItemId: FLI1, quantity: 1, sku: "SKU-111" },
      { productsorderId: 2, fulfillmentLineItemId: FLI2, quantity: 1, sku: "SKU-222" },
    ]);
    // No correos_label and no amphora_create planned for this shipment yet:
    // nothing to book — but the SKUs are frozen for every lane (F4-4a [F5]).
    expect(req.booking).toBeNull();
    expect(shopify.skus).toHaveBeenCalledTimes(1);
  });

  it("prepare: a SELF return declares no fee; a paid line Shopify no longer has is a PERMANENT refusal (FatalError) before any claim", async () => {
    await seed("SELF");
    expect((await shopifyReturnEffect(scope, SHIP).prepare()).input.returnShippingFee.amount.amount).toBe("0.00");
    refundable.fn.mockResolvedValue(new Map([[FLI1, 2]]));
    const thrown = await shopifyReturnEffect(scope, SHIP).prepare().catch((e) => e);
    expect(thrown).toBeInstanceOf(Error);
    // Permanent: retrying cannot bring the line back, and a retried Error would fail
    // the run and make recovery restart it every 15 minutes (T7 plan, Codex C5).
    expect(FatalError.is(thrown)).toBe(true);
    expect(thrown.message).toMatch(/no longer has/);
  });

  it("prepare refuses a submission that is not processing", async () => {
    await seed();
    await q(`UPDATE return_submissions SET state = 'accepted', accepted_at = now() WHERE id = $1`, [SUB]);
    await expect(shopifyReturnEffect(scope, SHIP).prepare()).rejects.toSatisfy((e: unknown) => FatalError.is(e));
  });

  it("a customer REQUESTED return holding an agreed line → rejected, and returnCreate is never sent", async () => {
    await seed();
    shopify.graphql.mockResolvedValueOnce(
      ok({ data: { order: { returns: { pageInfo: { hasNextPage: false }, nodes: [
        { id: "gid://shopify/Return/R1", status: "REQUESTED", returnLineItems: { pageInfo: { hasNextPage: false }, nodes: [{ fulfillmentLineItem: { id: FLI2 } }] } },
      ] } } } })
    );
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toEqual({ status: "rejected", reason: "shopify-request-open", state: "rejected" });
    expect(shopify.graphql).toHaveBeenCalledTimes(1);
    expect(shopify.graphql.mock.calls.some((c) => c[0] === RETURN_CREATE_MUTATION)).toBe(false);
    expect((await effect("shopify_return")).evidence).toEqual({ returnIds: ["gid://shopify/Return/R1"] });
    // T9.4: the engine writes the consequence with the rejection — the submission is failed, alerted.
    expect((await q(`SELECT state, failed_reason FROM return_submissions WHERE id = $1`, [SUB]))[0]).toEqual({
      state: "failed",
      failed_reason: "shopify-request-open",
    });
    expect((await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((r: any) => r.dedupe_key)).toEqual([
      `effect-rejected:${(await effect("shopify_return")).id}`,
      `submission-failed:${SUB}`,
    ]);
  });

  it("a REQUESTED return on other lines, or an OPEN one on ours, does not block", async () => {
    await seed();
    const dispatch = shopifyReturnEffect(scope, SHIP).dispatch;
    shopify.graphql
      .mockResolvedValueOnce(ok({ data: { order: { returns: { pageInfo: { hasNextPage: false }, nodes: [
        { id: "R1", status: "REQUESTED", returnLineItems: { nodes: [{ fulfillmentLineItem: { id: "gid://shopify/FulfillmentLineItem/77" } }] } },
        { id: "R2", status: "OPEN", returnLineItems: { nodes: [{ fulfillmentLineItem: { id: FLI1 } }] } },
      ] } } } }))
      .mockResolvedValueOnce(created);
    const req = await shopifyReturnEffect(scope, SHIP).prepare();
    expect(await dispatch(req, "e")).toMatchObject({ kind: "confirmed", externalId: "gid://shopify/Return/9" });
  });

  it("classifies every answer to returnCreate", async () => {
    await seed();
    const req = await shopifyReturnEffect(scope, SHIP).prepare();
    const after = async (answer: any) => {
      shopify.graphql.mockReset();
      shopify.graphql.mockResolvedValueOnce(noReturns);
      if (answer instanceof Error) shopify.graphql.mockRejectedValueOnce(answer);
      else shopify.graphql.mockResolvedValueOnce(answer);
      return shopifyReturnEffect(scope, SHIP).dispatch(req, "e");
    };
    expect(await after(ok({ data: { returnCreate: { return: null, userErrors: [{ message: "Return line item has an invalid quantity." }] } } })))
      .toMatchObject({ kind: "rejected", reason: "Return line item has an invalid quantity." });
    expect(await after({ status: 429, body: {} })).toMatchObject({ kind: "not-sent" });
    expect(await after(ok({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] }))).toMatchObject({ kind: "not-sent" });
    expect(await after(transport("ECONNREFUSED"))).toMatchObject({ kind: "not-sent" });
    expect(await after(transport("ECONNRESET"))).toMatchObject({ kind: "ambiguous" });
    expect(await after(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }))).toMatchObject({ kind: "ambiguous" });
    expect(await after({ status: 502, body: undefined })).toMatchObject({ kind: "ambiguous" });
    expect(await after({ status: 200, body: undefined })).toMatchObject({ kind: "ambiguous" });
    const good = await after(created);
    expect(good).toMatchObject({
      kind: "confirmed",
      externalId: "gid://shopify/Return/9",
      evidence: {
        returnLineItems: [
          { id: "gid://shopify/ReturnLineItem/B", fulfillmentLineItemId: FLI2 },
          { id: "gid://shopify/ReturnLineItem/A", fulfillmentLineItemId: FLI1 },
        ],
        refundSource: { transactionId: "gid://shopify/OrderTransaction/7", transactionAmount: "80.00" },
      },
    });
  });

  it("confirmed: one transaction records the lines by fulfillment line item and accepts the submission", async () => {
    await seed();
    shopify.graphql.mockResolvedValueOnce(noReturns).mockResolvedValueOnce(created);
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "gid://shopify/Return/9" });
    const [sub] = await q(`SELECT state, accepted_at, shopify_return_id FROM return_submissions WHERE id = $1`, [SUB]);
    expect(sub).toMatchObject({ state: "accepted", shopify_return_id: "gid://shopify/Return/9" });
    expect(sub.accepted_at).not.toBeNull();
    expect(await q(`SELECT productsorder_id, return_line_item_id FROM submission_lines WHERE submission_id = $1 ORDER BY 1`, [SUB]))
      .toEqual([{ productsorder_id: 1, return_line_item_id: "gid://shopify/ReturnLineItem/A" }, { productsorder_id: 2, return_line_item_id: "gid://shopify/ReturnLineItem/B" }]);
    expect(await q(`SELECT id, confirmed, return_id, return_line_item_id, transaction_id, action, new_variant_id, credit FROM productsorder ORDER BY id`)).toEqual([
      { id: 1, confirmed: true, return_id: "gid://shopify/Return/9", return_line_item_id: "gid://shopify/ReturnLineItem/A", transaction_id: "gid://shopify/OrderTransaction/7", action: "CAMBIO", new_variant_id: "gid://shopify/ProductVariant/999", credit: true },
      { id: 2, confirmed: true, return_id: "gid://shopify/Return/9", return_line_item_id: "gid://shopify/ReturnLineItem/B", transaction_id: "gid://shopify/OrderTransaction/7", action: "DEVOLUCIÓN", new_variant_id: null, credit: true },
      // Another order's row is untouched.
      { id: 3, confirmed: null, return_id: null, return_line_item_id: null, transaction_id: null, action: null, new_variant_id: null, credit: null },
    ]);
    expect((await q(`SELECT state FROM return_submissions WHERE id = $1`, [OTHER_SUB]))[0].state).toBe("processing");
    // F4-4a: the parcel's membership lands in the SAME transaction — each line
    // with its return line item and frozen SKU, owned by this submission —
    // and the link learns the Shopify return.
    expect(await q(`SELECT pl.productsorder_id, pl.submission_id, pl.shopify_return_line_item_id, pl.sku, pl.quantity, pl.source
                      FROM parcel_lines pl JOIN return_shipments sh ON sh.registration_id = pl.registration_id
                     WHERE sh.id = $1 ORDER BY 1`, [SHIP])).toEqual([
      { productsorder_id: 1, submission_id: SUB, shopify_return_line_item_id: "gid://shopify/ReturnLineItem/A", sku: "SKU-111", quantity: 1, source: "checked_request" },
      { productsorder_id: 2, submission_id: SUB, shopify_return_line_item_id: "gid://shopify/ReturnLineItem/B", sku: "SKU-222", quantity: 1, source: "checked_request" },
    ]);
    expect(await q(`SELECT k.shopify_return_id, k.decided_by FROM registration_links k
                      JOIN return_shipments sh ON sh.registration_id = k.registration_id AND sh.submission_id = k.submission_id
                     WHERE sh.id = $1`, [SHIP])).toEqual([{ shopify_return_id: "gid://shopify/Return/9", decided_by: "lifecycle" }]);
    // Exchange reservation plan R2-1: the accepted exchange's replacement is
    // held from now — its hold (the REPLACEMENT's SKU, never the returned one)
    // and its unplanned reserve, in the same transaction.
    expect(await q(`SELECT submission_id, productsorder_id, replacement_variant_id, replacement_sku, units, state FROM amphora_stock_holds`)).toEqual([
      { submission_id: SUB, productsorder_id: 1, replacement_variant_id: "gid://shopify/ProductVariant/999", replacement_sku: "SKU-999", units: 1, state: "requested" },
    ]);
    expect(await q(`SELECT shipment_id, kind, state, seq FROM shipment_effects WHERE stock_hold_id IS NOT NULL`)).toEqual([
      { shipment_id: SHIP, kind: "amphora_reserve", state: "undispatched", seq: null },
    ]);
  });

  it("R2-2: a replacement that resolves to no SKU refuses the agreement (it could be neither held nor shipped)", async () => {
    await seed();
    shopify.skus.mockImplementation(async (ids: string[]) => Object.fromEntries(ids.filter((id) => id !== "999").map((id) => [id, `SKU-${id}`])));
    const thrown = await shopifyReturnEffect(scope, SHIP).prepare().catch((e) => e);
    expect(FatalError.is(thrown)).toBe(true);
    expect(thrown.message).toMatch(/row 1: replacement gid:\/\/shopify\/ProductVariant\/999 resolves to no SKU/);
  });

  it("onConfirmed writes nothing when the guard does not hold", async () => {
    await seed();
    const evidence = { returnLineItems: [], refundSource: { transactionId: "T", transactionAmount: "1" }, lines: [{ productsorderId: 1, fulfillmentLineItemId: FLI1, returnLineItemId: "A" }] };
    await env.transact(shopifyReturnEffect(scope, SHIP).onConfirmed!({ externalId: "R", evidence }, NEVER, FROZEN));
    expect((await q(`SELECT state FROM return_submissions WHERE id = $1`, [SUB]))[0].state).toBe("processing");
    expect((await q(`SELECT return_line_item_id FROM submission_lines WHERE productsorder_id = 1`))[0].return_line_item_id).toBeNull();
    expect((await q(`SELECT confirmed FROM productsorder WHERE id = 1`))[0].confirmed).toBeNull();
    expect(await q(`SELECT * FROM parcel_lines`)).toEqual([]);
    expect(await q(`SELECT shopify_return_id FROM registration_links WHERE shopify_return_id IS NOT NULL`)).toEqual([]);
    expect(await q(`SELECT * FROM amphora_stock_holds`)).toEqual([]);
  });

  it("adopt reads the return by id and refuses one on another order", async () => {
    await seed();
    const node = (orderId: string) => ok({ data: { node: { id: "gid://shopify/Return/9", order: { id: `gid://shopify/Order/${orderId}`, transactions: [] }, returnLineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: "A", quantity: 1, fulfillmentLineItem: { id: FLI1 } }] } } } });
    shopify.graphql.mockResolvedValueOnce(node("100"));
    expect(await shopifyReturnEffect(scope, SHIP).adopt!("gid://shopify/Return/9", FROZEN)).toMatchObject({
      externalId: "gid://shopify/Return/9",
      evidence: { lines: [{ productsorderId: 1, fulfillmentLineItemId: FLI1, returnLineItemId: "A" }] },
    });
    shopify.graphql.mockResolvedValueOnce(node("200"));
    await expect(shopifyReturnEffect(scope, SHIP).adopt!("gid://shopify/Return/9", FROZEN)).rejects.toSatisfy((e: unknown) => FatalError.is(e));
  });
});

// ── T9.4: a definitive outcome, its consequence and its alerts, one statement ──

describe("T9.4 (F3, R1-2, R1-8): a refused Shopify return fails its submission in the same statement", () => {
  const operator = systemTarget("resolve-effect");
  const ok = (body: unknown) => ({ status: 200, body });
  const noReturns = ok({ data: { order: { returns: { pageInfo: { hasNextPage: false }, nodes: [] } } } });
  const created = ok({
    data: {
      returnCreate: {
        userErrors: [],
        return: {
          id: "gid://shopify/Return/9",
          returnLineItems: { pageInfo: { hasNextPage: false }, nodes: [
            { id: "gid://shopify/ReturnLineItem/A", quantity: 1, fulfillmentLineItem: { id: FLI1 } },
            { id: "gid://shopify/ReturnLineItem/B", quantity: 1, fulfillmentLineItem: { id: FLI2 } },
          ] },
          order: { transactions: [{ id: "gid://shopify/OrderTransaction/7", kind: "SALE", status: "SUCCESS", amountSet: { shopMoney: { amount: "80.00" } } }] },
        },
      },
    },
  });
  const rejectedAnswer = ok({ data: { returnCreate: { return: null, userErrors: [{ message: "Return line item has an invalid quantity." }] } } });
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const subState = async () => (await q(`SELECT state, failed_reason FROM return_submissions WHERE id = $1`, [SUB]))[0];
  const keys = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((r: any) => String(r.dedupe_key));
  const bodies = async () => (await q(`SELECT body FROM ops_alerts ORDER BY dedupe_key`)).map((r: any) => String(r.body));
  const outboxDown = () =>
    env.pg.exec(`CREATE OR REPLACE FUNCTION outbox_down() RETURNS trigger LANGUAGE plpgsql AS $$
                   BEGIN RAISE EXCEPTION 'outbox down'; END $$;
                 CREATE TRIGGER outbox_down BEFORE INSERT ON ops_alerts FOR EACH ROW EXECUTE FUNCTION outbox_down();`);

  beforeEach(async () => {
    await q(`DROP TRIGGER IF EXISTS outbox_down ON ops_alerts`);
    shopify.total.mockResolvedValue({ id: 100, total_price_set: { shop_money: { amount: "80", currency_code: "EUR" }, presentment_money: { amount: "80", currency_code: "EUR" } } });
    refundable.fn.mockResolvedValue(new Map([[FLI1, 2], [FLI2, 1]]));
  });

  /** A shopify_return left `unknown` by a timed-out returnCreate. */
  async function unknownReturn() {
    await seed();
    shopify.graphql.mockResolvedValueOnce(noReturns).mockRejectedValueOnce(timeout);
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    return String((await effect("shopify_return")).id);
  }

  it("(a) Shopify's no: effect rejected, submission failed, both alerts — and with the outbox down, nothing commits", async () => {
    await seed();
    await outboxDown();
    shopify.graphql.mockResolvedValueOnce(noReturns).mockResolvedValueOnce(rejectedAnswer);
    await expect(run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).rejects.toThrow(/outbox down/);
    expect((await effect("shopify_return")).state).toBe("dispatched");
    expect(await subState()).toEqual({ state: "processing", failed_reason: null });
    expect(await keys()).toEqual([]);

    await q(`DROP TRIGGER outbox_down ON ops_alerts`);
    await env.reset();
    await seed();
    shopify.graphql.mockResolvedValueOnce(noReturns).mockResolvedValueOnce(rejectedAnswer);
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "rejected", state: "rejected" });
    const id = (await effect("shopify_return")).id;
    expect(await subState()).toEqual({ state: "failed", failed_reason: "Return line item has an invalid quantity." });
    expect(await keys()).toEqual([`effect-rejected:${id}`, `submission-failed:${SUB}`]);
    // Another order's submission is untouched.
    expect((await q(`SELECT state FROM return_submissions WHERE id = $1`, [OTHER_SUB]))[0].state).toBe("processing");
  });

  it("(b) OUR refusal (an agreed line is gone): the submission is failed and alerted; nothing tells a human to redispatch", async () => {
    await seed();
    refundable.fn.mockResolvedValue(new Map([[FLI1, 2]]));
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "rejected", state: "refused" });
    const id = (await effect("shopify_return")).id;
    expect((await subState()).state).toBe("failed");
    expect(await keys()).toEqual([`effect-refused:${id}`, `submission-failed:${SUB}`]);
    for (const body of await bodies()) {
      expect(body).not.toContain("--redispatch");
      expect(body).toContain("audited release (F4-2)");
    }
    expect(shopify.graphql).not.toHaveBeenCalled();
  });

  it("(c) an operator's --rejected fails the submission and alerts it, in the decision's own statement", async () => {
    const id = await unknownReturn();
    expect(await resolveEffect(operator, id, { verb: "rejected", by: "santi", evidence: "no return in Shopify admin" }, { write: true }))
      .toMatchObject({ ok: true, written: true });
    expect(await effect("shopify_return")).toMatchObject({ state: "resolved", resolution: "rejected" });
    expect(await subState()).toEqual({ state: "failed", failed_reason: "rejected by santi: no return in Shopify admin" });
    expect(await keys()).toEqual([`effect-unknown:${id}`, `submission-failed:${SUB}`]);
  });

  it("(g) unknown, then the late claimant's confirmation: accepted, lines mapped, never failed", async () => {
    await seed();
    shopify.graphql.mockResolvedValueOnce(noReturns).mockImplementationOnce(async () => {
      // The engine's own re-entry (a step retry) declares it unknown while this claimant is still out.
      expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
      expect((await subState()).state).toBe("processing");
      return created;
    });
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "confirmed" });
    expect((await subState()).state).toBe("accepted");
    expect(await q(`SELECT productsorder_id, return_line_item_id FROM submission_lines WHERE submission_id = $1 ORDER BY 1`, [SUB]))
      .toEqual([{ productsorder_id: 1, return_line_item_id: "gid://shopify/ReturnLineItem/A" }, { productsorder_id: 2, return_line_item_id: "gid://shopify/ReturnLineItem/B" }]);
    expect((await keys()).filter((k) => k.startsWith("submission-failed"))).toEqual([]);
    expect((await q(`SELECT failed_at FROM return_submissions WHERE id = $1`, [SUB]))[0].failed_at).toBeNull();
  });

  it("(h) unknown, then an operator's --confirmed: adopted and accepted, never failed", async () => {
    const id = await unknownReturn();
    expect((await subState()).state).toBe("processing");
    expect(await resolveEffect(operator, id, { verb: "confirmed", externalId: "gid://shopify/Return/9", by: "santi", evidence: "seen in admin" }, { write: true }))
      .toMatchObject({ ok: true, written: true });
    shopify.graphql.mockResolvedValueOnce(ok({ data: { node: {
      id: "gid://shopify/Return/9",
      order: { id: "gid://shopify/Order/100", transactions: [] },
      returnLineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: "A", quantity: 1, fulfillmentLineItem: { id: FLI1 } }, { id: "B", quantity: 1, fulfillmentLineItem: { id: FLI2 } }] },
    } } }));
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "gid://shopify/Return/9" });
    expect((await subState()).state).toBe("accepted");
    expect((await keys()).filter((k) => k.startsWith("submission-failed"))).toEqual([]);
  });

  it("(i) a failed submission takes no decision: --redispatch, --confirmed and --rejected are refused and the row is unchanged", async () => {
    await seed();
    refundable.fn.mockResolvedValue(new Map([[FLI1, 2]]));
    await run("shopify_return", "", shopifyReturnEffect(scope, SHIP));
    const before = await effect("shopify_return");
    expect(before.state).toBe("refused");
    const reason = `submission ${SUB} is failed — its money is decided by hand and its lines are released by the audited release (F4-2); the customer resubmits`;
    for (const decision of [
      { verb: "redispatch" as const, by: "santi", evidence: "fixed" },
      { verb: "confirmed" as const, externalId: "gid://shopify/Return/9", by: "santi", evidence: "seen" },
      { verb: "rejected" as const, by: "santi", evidence: "no" },
    ]) {
      expect(await resolveEffect(operator, before.id, decision, { write: true })).toEqual({ ok: false, reason });
    }
    expect(await effect("shopify_return")).toEqual(before);
  });
});

// ── T9.5: the checked agreement is the only input ─────────────────────────

describe("T9.5 (F4/F5, R1-5/6/7): check once, freeze what was checked, accept only a complete return", () => {
  const ok = (body: unknown) => ({ status: 200, body });
  const noReturns = ok({ data: { order: { returns: { pageInfo: { hasNextPage: false }, nodes: [] } } } });
  const tx = { transactions: [{ id: "gid://shopify/OrderTransaction/7", kind: "SALE", status: "SUCCESS", amountSet: { shopMoney: { amount: "80.00" } } }] };
  const node = (id: string, fli: string, quantity = 1) => ({ id, quantity, fulfillmentLineItem: { id: fli } });
  const createdWith = (nodes: any[], pageInfo: any = { hasNextPage: false }) =>
    ok({ data: { returnCreate: { userErrors: [], return: { id: "gid://shopify/Return/9", returnLineItems: { pageInfo, nodes }, order: tx } } } });
  const subState = async () => (await q(`SELECT state FROM return_submissions WHERE id = $1`, [SUB]))[0].state;

  beforeEach(() => {
    shopify.total.mockResolvedValue({ id: 100, total_price_set: { shop_money: { amount: "80", currency_code: "EUR" }, presentment_money: { amount: "80", currency_code: "EUR" } } });
    refundable.fn.mockResolvedValue(new Map([[FLI1, 2], [FLI2, 1]]));
    // F4-4a [F5]: every lane resolves and freezes its SKUs.
    shopify.skus.mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, `SKU-${id}`])));
  });

  it("(b) one line with refundable quantity 0: no returnCreate, the submission failed, the alert names the row", async () => {
    await seed();
    refundable.fn.mockResolvedValue(new Map([[FLI1, 2], [FLI2, 0]]));
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "rejected", state: "refused" });
    expect(shopify.graphql).not.toHaveBeenCalled();
    expect(await subState()).toBe("failed");
    const bodies = (await q(`SELECT body FROM ops_alerts`)).map((r: any) => String(r.body));
    expect(bodies.some((b) => b.includes("row 2: Shopify will take back 0, the agreement returns 1"))).toBe(true);
  });

  it.each([
    { name: "a short quantity", nodes: [node("A", FLI1), node("B", FLI2, 0)], says: /row 2: Shopify returns 0, agreed 1/ },
    { name: "a duplicate", nodes: [node("A", FLI1), node("B", FLI2), node("C", FLI2)], says: /row 2: 2 return line items/ },
    { name: "an extra line", nodes: [node("A", FLI1), node("B", FLI2), node("X", "gid://shopify/FulfillmentLineItem/3")], says: /unexpected return line item\(s\) X/ },
    { name: "a missing line", nodes: [node("A", FLI1)], says: /row 2: no return line item/ },
  ])("(d) the same ids with $name: unknown, never accepted", async ({ nodes, says }) => {
    await seed();
    shopify.graphql.mockResolvedValueOnce(noReturns).mockResolvedValueOnce(createdWith(nodes));
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    expect((await effect("shopify_return")).last_error).toMatch(says);
    expect(await subState()).toBe("processing");
  });

  it("(d) a return whose lines span 2 pages is read to the end: complete, accepted", async () => {
    await seed();
    shopify.graphql
      .mockResolvedValueOnce(noReturns)
      .mockResolvedValueOnce(createdWith([node("A", FLI1)], { hasNextPage: true, endCursor: "c1" }))
      .mockResolvedValueOnce(ok({ data: { node: { id: "gid://shopify/Return/9", order: { id: "gid://shopify/Order/100", ...tx }, returnLineItems: { pageInfo: { hasNextPage: false }, nodes: [node("B", FLI2)] } } } }));
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "confirmed" });
    expect(shopify.graphql.mock.calls[2][1]).toEqual({ id: "gid://shopify/Return/9", after: "c1" });
    expect(await subState()).toBe("accepted");
    expect(await q(`SELECT productsorder_id, return_line_item_id FROM submission_lines WHERE submission_id = $1 ORDER BY 1`, [SUB]))
      .toEqual([{ productsorder_id: 1, return_line_item_id: "A" }, { productsorder_id: 2, return_line_item_id: "B" }]);
  });

  it("(d) a page that cannot be read is unknown, never a partial mapping", async () => {
    await seed();
    shopify.graphql
      .mockResolvedValueOnce(noReturns)
      .mockResolvedValueOnce(createdWith([node("A", FLI1)], { hasNextPage: true, endCursor: "c1" }))
      .mockResolvedValueOnce({ status: 502, body: undefined });
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    expect(await subState()).toBe("processing");
  });

  it("(g, R1-7) checked with a mainland zip and 6 lines; the zip then becomes 35xxx: the envelope carries the CHECKED sender, no customs", async () => {
    await seed();
    for (const id of [4, 5, 6, 7]) {
      await q(`INSERT INTO productsorder (id, line_item, order_id, product_id, title, variant_title, variant_id, price, quantity, changed)
               VALUES ($1, $2, '100', 'P', 'SOCK', 'U', $3, '10', 1, false)`, [id, `L${id}`, String(400 + id)]);
      await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, fulfillment_line_item_id,
                 quantity, action, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
               VALUES ($1, 'processing', $2, $3, $4, 1, 'DEVOLUCIÓN', 0, 0, 0, 0, 0)`, [SUB, id, `L${id}`, `gid://shopify/FulfillmentLineItem/${id}`]);
    }
    await ensureEffect(scope, { shipmentId: SHIP, kind: "correos_label", commandKey: "" });
    const flis = [FLI1, FLI2, ...[4, 5, 6, 7].map((id) => `gid://shopify/FulfillmentLineItem/${id}`)];
    refundable.fn.mockResolvedValue(new Map(flis.map((f) => [f, 1])));
    shopify.graphql.mockResolvedValueOnce(noReturns).mockResolvedValueOnce(createdWith(flis.map((f, i) => node(`N${i}`, f))));
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "confirmed" });

    // The customer edits the address to the Canary Islands after the check.
    await q(`UPDATE orders SET shipping_zip = '35001', shipping_address1 = 'Calle Nueva 1' WHERE id = '100'`);
    const req = await correosLabelEffect(scope, SHIP).prepare();
    expect(req.body).toContain("<CP>28001</CP>");
    expect(req.body).toContain("<Direccion>Calle Mayor 12</Direccion>");
    expect(req.body).not.toContain("35001");
    expect(req.body).not.toContain("<Aduana>");
  });
});

// ── T9.6: the parcel and the exchange are this submission's lines ─────────

describe("T9.6 (F6): parcel contents and exchange from THIS submission's lines", () => {
  const ok = (body: unknown) => ({ status: 200, body });
  const noReturns = ok({ data: { order: { returns: { pageInfo: { hasNextPage: false }, nodes: [] } } } });
  const tx = { transactions: [{ id: "gid://shopify/OrderTransaction/7", kind: "SALE", status: "SUCCESS", amountSet: { shopMoney: { amount: "80.00" } } }] };

  beforeEach(() => {
    shopify.total.mockResolvedValue({ id: 100, total_price_set: { shop_money: { amount: "80", currency_code: "EUR" }, presentment_money: { amount: "80", currency_code: "EUR" } } });
  });

  it("(a) a Canary Islands order with 3 rows, returning 1 at quantity 1: exactly one DATOSADUANA, Cantidad 1", async () => {
    await seed();
    // Order 100 has 3 rows (row 1 bought twice); this submission returns ONE of row 1.
    await q(`INSERT INTO productsorder (id, line_item, order_id, product_id, title, variant_title, variant_id, price, quantity, changed)
             VALUES (4, 'L4', '100', 'P4', 'SOCK', 'U', '444', '10', 3, false)`);
    await q(`DELETE FROM submission_lines WHERE submission_id = $1 AND productsorder_id = 2`, [SUB]);
    await q(`UPDATE orders SET shipping_zip = '35001' WHERE id = '100'`);
    await ensureEffect(scope, { shipmentId: SHIP, kind: "correos_label", commandKey: "" });
    refundable.fn.mockResolvedValue(new Map([[FLI1, 2]]));
    shopify.graphql.mockResolvedValueOnce(noReturns).mockResolvedValueOnce(
      ok({ data: { returnCreate: { userErrors: [], return: { id: "gid://shopify/Return/9", order: tx,
        returnLineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: "A", quantity: 1, fulfillmentLineItem: { id: FLI1 } }] } } } } })
    );
    expect(await run("shopify_return", "", shopifyReturnEffect(scope, SHIP))).toMatchObject({ status: "confirmed" });

    const { body } = await correosLabelEffect(scope, SHIP).prepare();
    expect(body.match(/<DATOSADUANA>/g)).toHaveLength(1);
    expect(body).toMatch(/<DATOSADUANA>\s*<Cantidad>1<\/Cantidad>\s*<Descripcion>TEE<\/Descripcion>/);
    expect(body).not.toContain("SOCK");
    expect(body).not.toContain("PANTS");
  });

  it("(b) a refund submission on an order where ANOTHER submission exchanged a row: no exchange in the email", async () => {
    await seed();
    await q(`UPDATE submission_lines SET action = 'DEVOLUCIÓN', new_variant_id = NULL, new_variant_title = NULL WHERE submission_id = $1`, [SUB]);
    // The order's row carries the other submission's exchange.
    await q(`UPDATE productsorder SET action = 'CAMBIO', new_variant_title = 'L' WHERE id = 1`);
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, registration_id, created_at) VALUES ('100', 'PQ1', 'JVBERi0x', $1, (SELECT registration_id FROM return_shipments WHERE id = $1), now())`, [SHIP]);
    const req = await notifyEffect(scope, SHIP, "label").prepare();
    expect((req.vars as any).exchange).toBeNull();
  });
});

// ── correos_label ──────────────────────────────────────────────────────────

describe("correos_label", () => {
  const registered = `<soapenv:Envelope><Resultado>0</Resultado><CodEnvio>PQ123ES</CodEnvio><Fichero>JVBERi0x</Fichero></soapenv:Envelope>`;
  const dispatch = async (answer: any) => {
    http.post.mockReset();
    if (answer instanceof Error) http.post.mockRejectedValueOnce(answer);
    else http.post.mockResolvedValueOnce(answer);
    return correosLabelEffect(scope, SHIP).dispatch({ orderId: "100", body: "<x/>" }, "e");
  };

  it("prepare builds the PreRegistro envelope from the checked booking, never the order", async () => {
    await seed();
    await frozen();
    const req = await correosLabelEffect(scope, SHIP).prepare();
    expect(req.orderId).toBe("100");
    expect(req.body).toContain("<CodEtiquetador>LBL1</CodEtiquetador>");
    expect(req.body).toContain("<Direccion>Calle Mayor 12</Direccion>");
    expect(req.body).toContain("<Nombre>Ana</Nombre>");
    expect(req.body).not.toContain("correos-pass");
  });

  it("classifies every answer", async () => {
    expect(await dispatch({ status: 200, data: registered })).toEqual({
      kind: "confirmed", externalId: "PQ123ES", evidence: { resultado: 0, codEnvio: "PQ123ES", fichero: true }, payload: { pdfBase64: "JVBERi0x" },
    });
    expect(await dispatch({ status: 200, data: "<Resultado>1</Resultado><DescError>Bad CP</DescError>" })).toMatchObject({ kind: "rejected", reason: "Bad CP" });
    expect(await dispatch(axiosError(null, undefined, "ECONNREFUSED"))).toMatchObject({ kind: "not-sent" });
    expect(await dispatch(axiosError(null, undefined, "ENOTFOUND"))).toMatchObject({ kind: "not-sent" });
    expect(await dispatch(axiosError(null, undefined, "ECONNABORTED"))).toMatchObject({ kind: "ambiguous" });
    expect(await dispatch({ status: 503, data: "" })).toMatchObject({ kind: "ambiguous" });
    expect(await dispatch({ status: 200, data: "<html>gateway</html>" })).toMatchObject({ kind: "ambiguous" });
  });

  it("confirmed: the label is filed under the shipment and the shipment takes the Correos tracking", async () => {
    await seed();
    await frozen();
    http.post.mockResolvedValueOnce({ status: 200, data: registered });
    expect(await run("correos_label", "", correosLabelEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "PQ123ES" });
    expect(await q(`SELECT order_id, tracking_number, pdf_base64, shipment_id FROM return_labels`)).toEqual([
      { order_id: "100", tracking_number: "PQ123ES", pdf_base64: "JVBERi0x", shipment_id: SHIP },
    ]);
    expect(await q(`SELECT sh.id, r.locator, r.carrier, r.carrier_url FROM parcel_registrations r JOIN return_shipments sh ON sh.registration_id = r.id ORDER BY sh.id`)).toEqual([
      { id: SHIP, locator: "PQ123ES", carrier: "CORREOS", carrier_url: "https://www.correos.es/es/es/herramientas/localizador/envios/detalle?tracking-number=PQ123ES" },
      { id: OTHER_SHIP, locator: null, carrier: null, carrier_url: null },
    ]);
    // The PDF is a payload, not evidence.
    expect((await effect("correos_label")).evidence).toEqual({ resultado: 0, codEnvio: "PQ123ES", fichero: true });
  });

  it("(T9.4 d) registered with no PDF: the label-missing alert is queued with the confirmation itself; a PDF queues none", async () => {
    await seed();
    await frozen();
    http.post.mockResolvedValueOnce({ status: 200, data: `<Resultado>0</Resultado><CodEnvio>PQ123ES</CodEnvio>` });
    expect(await run("correos_label", "", correosLabelEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "PQ123ES" });
    expect(await q(`SELECT * FROM return_labels`)).toEqual([]);
    const alerts = await q(`SELECT dedupe_key, body FROM ops_alerts`);
    expect(alerts.map((a: any) => a.dedupe_key)).toEqual([`label-missing:${SHIP}`]);
    expect(alerts[0].body).toContain("PQ123ES");

    await env.reset();
    await seed();
    await frozen();
    http.post.mockResolvedValueOnce({ status: 200, data: registered });
    await run("correos_label", "", correosLabelEffect(scope, SHIP));
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([]);
  });

  it("writes nothing when the guard does not hold, and nothing on another submission's shipment", async () => {
    await seed();
    await env.transact(correosLabelEffect(scope, SHIP).onConfirmed!({ externalId: "PQ1", evidence: null, payload: { pdfBase64: "X" } }, NEVER, CORREOS_REQ));
    await env.transact(correosLabelEffect(scope, OTHER_SHIP).onConfirmed!({ externalId: "PQ2", evidence: null, payload: { pdfBase64: "X" } }, sql`true`, CORREOS_REQ));
    expect(await q(`SELECT * FROM return_labels`)).toEqual([]);
    expect(await q(`SELECT locator FROM parcel_registrations WHERE locator IS NOT NULL`)).toEqual([]);
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([]);
  });
});

// ── amphora_create ─────────────────────────────────────────────────────────

describe("amphora_create", () => {
  it("(T9.5 e) items are the FROZEN SKUs at the AGREED quantities, never a second lookup; external_id is the submission", async () => {
    await seed("AMPHORA");
    await frozen();
    const req = await amphoraCreateEffect(scope, SHIP).prepare();
    expect(shopify.skus).not.toHaveBeenCalled();
    expect(req).toMatchObject({
      method: "AMPHORA",
      orderName: "#100",
      body: {
        auto_approve: true,
        return_order: {
          order_id: "SHP 100",
          external_id: SUB,
          name: "#100",
          customer_email: "100@example.com",
          items: [{ sku: "SKU-111", quantity: 1 }, { sku: "SKU-222", quantity: 1 }],
        },
      },
    });
  });

  it("a line with no checked SKU refuses the create (FatalError), whatever Shopify says today", async () => {
    await seed("AMPHORA");
    shopify.skus.mockResolvedValue({ "111": "SKU-111", "222": "SKU-222" });
    await expect(amphoraCreateEffect(scope, SHIP).prepare()).rejects.toSatisfy((e: unknown) => FatalError.is(e) && /rows 1, 2 carry no checked SKU/.test(String((e as Error).message)));
  });

  it("CORREOS and SELF are created PENDING (no auto_approve)", async () => {
    await seed("CORREOS");
    await frozen();
    expect((await amphoraCreateEffect(scope, SHIP).prepare()).body).not.toHaveProperty("auto_approve");
    await env.reset();
    await seed("SELF");
    await frozen();
    expect((await amphoraCreateEffect(scope, SHIP).prepare()).body).not.toHaveProperty("auto_approve");
  });

  it("classifies every answer", async () => {
    const dispatch = async (answer: any) => {
      amphora.post.mockReset();
      if (answer instanceof Error) amphora.post.mockRejectedValueOnce(answer);
      else amphora.post.mockResolvedValueOnce(answer);
      return amphoraCreateEffect(scope, SHIP).dispatch({ method: "AMPHORA", orderName: "#100", body: {} as any }, "e");
    };
    expect(await dispatch({ id: "RET 1", internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z", carrier_url: "u" })).toEqual({
      kind: "confirmed", externalId: "RET 1", evidence: { carrier: "UPS", carrier_number: "1Z", carrier_url: "u", status: "APROVED", order_id: null },
    });
    expect(await dispatch(axiosError(422, { message: "Invalid properties: {'x'}" }))).toMatchObject({ kind: "rejected" });
    expect(await dispatch(axiosError(429, {}))).toMatchObject({ kind: "not-sent" });
    expect(await dispatch(axiosError(null, undefined, "ECONNREFUSED"))).toMatchObject({ kind: "not-sent" });
    expect(await dispatch(axiosError(503, {}))).toMatchObject({ kind: "ambiguous" });
    expect(await dispatch(axiosError(null, undefined, "ECONNABORTED"))).toMatchObject({ kind: "ambiguous" });
    expect(await dispatch({})).toMatchObject({ kind: "ambiguous" });
  });

  it("an ambiguous create is read back by external_id = submission id, never by order", async () => {
    await seed("AMPHORA");
    await frozen();
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockResolvedValueOnce([
      { id: "SHP 100", external_id: null, internal_status: "PENDING" },
      { id: "RET 0", external_id: "100", internal_status: "APROVED" },
      { id: "RET 7", external_id: SUB, internal_status: "APROVED", carrier: "DHL", carrier_number: "JD1", carrier_url: "https://dhl/JD1" },
    ]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "RET 7" });
    expect(amphora.byName).toHaveBeenCalledWith("#100", { caller: "lifecycle-amphora-create", budget: expect.anything() });
    expect(await q(`SELECT sh.id, r.amphora_return_id, r.amphora_external_id, r.locator, r.carrier, r.carrier_url FROM parcel_registrations r JOIN return_shipments sh ON sh.registration_id = r.id ORDER BY sh.id`)).toEqual([
      { id: SHIP, amphora_return_id: "RET 7", amphora_external_id: SUB, locator: "JD1", carrier: "DHL", carrier_url: "https://dhl/JD1" },
      { id: OTHER_SHIP, amphora_return_id: null, amphora_external_id: null, locator: null, carrier: null, carrier_url: null },
    ]);
  });

  it("Codex T9 #4: the reconcile confirmation loses to an operator's → reloaded and applied through finish, never a fabricated unknown", async () => {
    await seed("AMPHORA");
    await frozen();
    const operator = systemTarget("resolve-effect");
    const RET7 = { id: "RET 7", external_id: SUB, internal_status: "APROVED", carrier: "DHL", carrier_number: "JD1", carrier_url: "https://dhl/JD1" };
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    // While this claimant reconciles, another invocation marks the effect
    // unknown and an operator confirms it (Codex's scenario).
    amphora.byName.mockImplementationOnce(async () => {
      const [{ id }] = await q(`SELECT id FROM shipment_effects WHERE kind = 'amphora_create'`);
      await q(`UPDATE shipment_effects SET state = 'unknown', last_error = 'other invocation', outcome_at = now() WHERE id = $1`, [id]);
      expect(await resolveEffect(operator, id, { verb: "confirmed", externalId: "RET 7", by: "santi", evidence: "in Amphora" }, { write: true }))
        .toMatchObject({ ok: true });
      return [RET7];
    });
    // B4 (D6-A): the adoption reads by OUR key, the same correlation as the reconcile — one(RET 7).
    amphora.byName.mockResolvedValueOnce([RET7]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "RET 7" });
    expect(amphora.byName).toHaveBeenLastCalledWith(expect.any(String), { caller: "lifecycle-amphora-create", budget: expect.anything() });
    expect(amphora.byIds).not.toHaveBeenCalled();
    expect(await effect("amphora_create")).toMatchObject({ state: "resolved", resolution: "confirmed", external_id: "RET 7" });
    expect((await effect("amphora_create")).applied_at).not.toBeNull();
    expect((await q(`SELECT r.amphora_return_id FROM parcel_registrations r JOIN return_shipments sh ON sh.registration_id = r.id WHERE sh.id = $1`, [SHIP]))[0].amphora_return_id).toBe("RET 7");
    expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((r: any) => r.dedupe_key)).not.toContainEqual(expect.stringMatching(/^effect-unknown:/));
  });

  it("the reconcile finds nothing and the unknown write loses to an operator's confirmation → applied, not unknown", async () => {
    await seed("AMPHORA");
    await frozen();
    const operator = systemTarget("resolve-effect");
    const RET8 = { id: "RET 8", external_id: SUB, internal_status: "APROVED" };
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockImplementationOnce(async () => {
      const [{ id }] = await q(`SELECT id FROM shipment_effects WHERE kind = 'amphora_create'`);
      await q(`UPDATE shipment_effects SET state = 'unknown', last_error = 'other invocation', outcome_at = now() WHERE id = $1`, [id]);
      await resolveEffect(operator, id, { verb: "confirmed", externalId: "RET 8", by: "santi", evidence: "in Amphora" }, { write: true });
      return [];
    });
    amphora.byName.mockResolvedValueOnce([RET8]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "RET 8" });
    expect((await effect("amphora_create")).applied_at).not.toBeNull();
  });

  it("no record with our external_id → unknown, never a second create", async () => {
    await seed("AMPHORA");
    await frozen();
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockResolvedValueOnce([{ id: "RET 0", external_id: "100" }]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    expect(amphora.post).toHaveBeenCalledTimes(1);
  });

  it("only an AMPHORA shipment takes Amphora's carrier data; the guard gates every write", async () => {
    await seed("CORREOS");
    const evidence = { carrier: "UPS", carrier_number: "1Z", carrier_url: "u", status: "PENDING" };
    await env.transact(amphoraCreateEffect(scope, SHIP).onConfirmed!({ externalId: "RET 2", evidence }, NEVER, AMPHORA_REQ));
    expect((await q(`SELECT r.amphora_return_id FROM parcel_registrations r JOIN return_shipments sh ON sh.registration_id = r.id WHERE sh.id = $1`, [SHIP]))[0].amphora_return_id).toBeNull();
    await env.transact(amphoraCreateEffect(scope, SHIP).onConfirmed!({ externalId: "RET 2", evidence }, sql`true`, AMPHORA_REQ));
    expect((await q(`SELECT r.amphora_return_id, r.locator, r.carrier FROM parcel_registrations r JOIN return_shipments sh ON sh.registration_id = r.id WHERE sh.id = $1`, [SHIP]))[0])
      .toEqual({ amphora_return_id: "RET 2", locator: null, carrier: null });
  });
});

// ── F4 cutover B4 (D6-A): one provider identity rule for the Amphora return ──

describe("amphora_create provider identity (B4, D6-A)", () => {
  const RET = (id: string) => ({ id, external_id: SUB, internal_status: "APROVED", carrier: "DHL", carrier_number: "JD1", carrier_url: "https://dhl/JD1", order_id: "SHP 100" });
  const parcelOf = async (shipmentId: string) =>
    (await q(`SELECT r.id, r.amphora_return_id FROM parcel_registrations r JOIN return_shipments sh ON sh.registration_id = r.id WHERE sh.id = $1`, [shipmentId]))[0];
  const conflicts = () => q(`SELECT registration_id, stock_hold_id, resource, correlation_key, kind, bound_id, observed_ids, source FROM provider_identity_conflicts`);
  const unreadable = () =>
    new AmphoraListingUnreadable({ kind: "http", resource: "returns", page: 1, detail: "http 500", tenant: "Shameless", caller: "lifecycle-amphora-create", status: 500, code: null, path: "/x" });

  it("duplicate correlation: two Amphora returns carry our external_id → unknown, the conflict recorded on the parcel, nothing bound", async () => {
    await seed("AMPHORA");
    await frozen();
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockResolvedValueOnce([RET("RET 8"), RET("RET 7")]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    const parcel = await parcelOf(SHIP);
    expect(parcel.amphora_return_id).toBeNull();
    expect(await conflicts()).toEqual([
      { registration_id: parcel.id, stock_hold_id: null, resource: "returns", correlation_key: SUB, kind: "ambiguous", bound_id: null, observed_ids: ["RET 7", "RET 8"], source: "amphora-create" },
    ]);
    expect(await effect("amphora_create")).toMatchObject({ state: "unknown", last_error: expect.stringMatching(/^identity conflict/) });
    expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((r: any) => r.dedupe_key)).toContain(`effect-identity-conflict:${(await effect("amphora_create")).id}`);
    expect(amphora.post).toHaveBeenCalledTimes(1); // never a second create
  });

  it("stored A vs observed B: the parcel is bound to RET 1 and the read shows RET 7 → mismatch recorded, RET 1 kept, never merged", async () => {
    await seed("AMPHORA");
    await frozen();
    const parcel = await parcelOf(SHIP);
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 1' WHERE id = $1`, [parcel.id]);
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockResolvedValueOnce([RET("RET 7")]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    expect((await parcelOf(SHIP)).amphora_return_id).toBe("RET 1");
    expect(await conflicts()).toMatchObject([{ kind: "mismatch", bound_id: "RET 1", observed_ids: ["RET 7"] }]);
  });

  it("a fresh create answered with an id that disagrees with the parcel's binding → the confirmation writes nothing; unknown with the conflict", async () => {
    await seed("AMPHORA");
    await frozen();
    const parcel = await parcelOf(SHIP);
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 1' WHERE id = $1`, [parcel.id]);
    amphora.post.mockResolvedValueOnce(RET("RET 9"));
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    expect(await q(`SELECT amphora_return_id, locator FROM parcel_registrations WHERE id = $1`, [parcel.id])).toEqual([{ amphora_return_id: "RET 1", locator: null }]);
    expect(await conflicts()).toMatchObject([{ kind: "mismatch", bound_id: "RET 1", observed_ids: ["RET 9"] }]);
    expect(await q(`SELECT count(*)::int AS n FROM collection_requests`)).toEqual([{ n: 0 }]);
  });

  it("exclusive ownership: the one record's id is already another parcel's → taken, recorded, nothing bound", async () => {
    await seed("AMPHORA");
    await frozen();
    const other = await parcelOf(OTHER_SHIP);
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 7' WHERE id = $1`, [other.id]);
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockResolvedValueOnce([RET("RET 7")]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    expect((await parcelOf(SHIP)).amphora_return_id).toBeNull();
    expect(await conflicts()).toMatchObject([{ kind: "taken", bound_id: null, observed_ids: ["RET 7"] }]);
  });

  it("incomplete read: decides nothing — the effect stays dispatched (no unknown, no alert); a later complete read confirms", async () => {
    await seed("AMPHORA");
    await frozen();
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockRejectedValueOnce(unreadable());
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "dispatched" });
    expect(await effect("amphora_create")).toMatchObject({ state: "dispatched", last_error: expect.stringMatching(/^read incomplete/) });
    expect(await q(`SELECT count(*)::int AS n FROM ops_alerts`)).toEqual([{ n: 0 }]);
    expect(await conflicts()).toEqual([]);
    amphora.byName.mockResolvedValueOnce([RET("RET 7")]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "RET 7" });
    expect(amphora.post).toHaveBeenCalledTimes(1);
  });

  it("adoption: an operator's --confirmed is refused while two records carry our key, and adopted only as the one record", async () => {
    await seed("AMPHORA");
    await frozen();
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockResolvedValueOnce([]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    const id = String((await effect("amphora_create")).id);
    const operator = systemTarget("resolve-effect");
    const decide = (externalId: string) =>
      resolveEffect(operator, id, { verb: "confirmed", externalId, by: "santi", evidence: "in Amphora" }, { write: true });
    expect(await decide("RET 7")).toMatchObject({ ok: true });
    amphora.byName.mockResolvedValueOnce([RET("RET 7"), RET("RET 8")]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    expect((await effect("amphora_create")).last_error).toMatch(/adoption refused: .*2 records under our key/);
    expect((await parcelOf(SHIP)).amphora_return_id).toBeNull();
    // The other record is cancelled at Amphora: exactly one carries our key now.
    expect(await decide("RET 7")).toMatchObject({ ok: true });
    amphora.byName.mockResolvedValueOnce([RET("RET 7")]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "RET 7" });
    expect((await parcelOf(SHIP)).amphora_return_id).toBe("RET 7");
  });
});

// ── cm-plan N1 R2-1 + R3-c: the AMPHORA create plans the parcel's collection request ──

describe("amphora_create plans the parcel's collection request (N1 R2-1, R3-c)", () => {
  const registrationOf = async () =>
    String((await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [SHIP]))[0].registration_id);
  const requests = () =>
    q(`SELECT owner, state, method_change_id, amphora_return_id, amphora_order_id, members::text[] AS members, requested_date FROM collection_requests`);
  const requestEffects = () =>
    q(`SELECT e.kind, e.command_key = 'collection-ask:' || c.id::text AS ask_key, e.command_key, e.state, e.registration_id IS NOT NULL AS parcel_owned
         FROM shipment_effects e JOIN collection_requests c ON c.id = e.collection_request_id ORDER BY e.kind`);
  const create = (answer: Record<string, unknown>) => {
    amphora.post.mockResolvedValueOnce({ id: "RET 1", external_id: SUB, ...answer });
    return run("amphora_create", "", amphoraCreateEffect(scope, SHIP));
  };

  it("an APROVED read-back with its order id records both and plans ONE normal request: its ask and the parcel's one notice", async () => {
    await seed("AMPHORA");
    await frozen();
    expect(await create({ internal_status: "APROVED", order_id: "SHP 100" })).toMatchObject({ status: "confirmed" });
    const reg = await registrationOf();
    expect(await q(`SELECT amphora_return_id, amphora_order_id, status FROM parcel_registrations WHERE id = $1`, [reg])).toEqual([
      { amphora_return_id: "RET 1", amphora_order_id: "SHP 100", status: "APROVED" },
    ]);
    expect(await requests()).toEqual([
      { owner: "normal", state: "planned", method_change_id: null, amphora_return_id: "RET 1", amphora_order_id: "SHP 100", members: [SHIP], requested_date: null },
    ]);
    expect(await requestEffects()).toEqual([
      { kind: "amphora_pickup", ask_key: true, command_key: expect.stringMatching(/^collection-ask:/), state: "undispatched", parcel_owned: true },
      { kind: "notify", ask_key: false, command_key: "milestone:collection", state: "undispatched", parcel_owned: true },
    ]);
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([]);
  });

  it("a PENDING read-back plans nothing (not collectible)", async () => {
    await seed("AMPHORA");
    await frozen();
    await create({ internal_status: "PENDING", order_id: "SHP 100" });
    expect(await requests()).toEqual([]);
  });

  it("no explicit order id in the read-back: no request, one `collection-order-unknown` alert — never derived", async () => {
    await seed("AMPHORA");
    await frozen();
    await create({ internal_status: "APROVED" });
    const reg = await registrationOf();
    expect(await requests()).toEqual([]);
    expect(await q(`SELECT amphora_order_id FROM parcel_registrations WHERE id = $1`, [reg])).toEqual([{ amphora_order_id: null }]);
    expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((r: any) => r.dedupe_key)).toEqual([`collection-order-unknown:${reg}`]);
  });

  it("R3-c: a delayed create recovery after movement (in-transit milestone) or receipt plans no ask", async () => {
    await seed("AMPHORA");
    await frozen();
    const reg = await registrationOf();
    await q(`INSERT INTO shipment_effects (registration_id, order_id, kind, command_key) VALUES ($1, '100', 'notify', 'milestone:in_transit')`, [reg]);
    await create({ internal_status: "APROVED", order_id: "SHP 100" });
    expect(await requests()).toEqual([]);
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([]);

    await env.reset();
    await seed("AMPHORA");
    await frozen();
    await q(`UPDATE parcel_registrations SET received_observed_at = now(), received_items = '[]'::jsonb, count_state = 'counted' WHERE id = $1`, [await registrationOf()]);
    await create({ internal_status: "APROVED", order_id: "SHP 100" });
    expect(await requests()).toEqual([]);
  });

  it("an already-recorded later status wins over the read-back: a parcel Amphora already reported TRAVELLING plans no ask", async () => {
    await seed("AMPHORA");
    await frozen();
    await q(`UPDATE parcel_registrations SET status = 'TRAVELLING' WHERE id = $1`, [await registrationOf()]);
    await create({ internal_status: "APROVED", order_id: "SHP 100" });
    expect(await requests()).toEqual([]);
  });

  it("CORREOS and SELF creates never plan a request, whatever Amphora answers", async () => {
    for (const method of ["CORREOS", "SELF"]) {
      await env.reset();
      await seed(method);
      await frozen();
      await create({ internal_status: "APROVED", order_id: "SHP 100" });
      expect(await requests()).toEqual([]);
      expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([]);
    }
  });

  it("a replayed confirmation (the same statements again) plans nothing twice", async () => {
    await seed("AMPHORA");
    await frozen();
    await create({ internal_status: "APROVED", order_id: "SHP 100" });
    const outcome = { externalId: "RET 1", evidence: { status: "APROVED", order_id: "SHP 100", carrier: null, carrier_number: null, carrier_url: null } };
    await env.transact(amphoraCreateEffect(scope, SHIP).onConfirmed!(outcome as any, sql`true`, {} as any));
    expect(await requests()).toHaveLength(1);
    expect(await requestEffects()).toHaveLength(2);
  });
});

// ── amphora_approve ────────────────────────────────────────────────────────

describe("amphora_approve", () => {
  const correosRequest = {
    returnId: "RET 3",
    registrationId: "66666666-6666-4666-8666-666666666666",
    carrierData: { carrier: "CORREOS", carrier_number: "PQ1", carrier_url: "https://www.correos.es/es/es/herramientas/localizador/envios/detalle?tracking-number=PQ1" },
  };

  it("CORREOS: the shipment's Correos locator; SELF: the verified tracking attempt", async () => {
    await seed("CORREOS");
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 3', locator = 'PQ1', carrier = 'CORREOS' WHERE id = (SELECT registration_id FROM return_shipments WHERE id = $1)`, [SHIP]);
    const reg = async () => (await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [SHIP]))[0].registration_id;
    expect(await amphoraApproveEffect(scope, SHIP, DOMESTIC_APPROVAL_KEY).prepare()).toEqual({ ...correosRequest, registrationId: await reg() });
    await env.reset();
    await seed("SELF");
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 4' WHERE id = (SELECT registration_id FROM return_shipments WHERE id = $1)`, [SHIP]);
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state) VALUES ($1, $2, 'NX9', 'NACEX', 'https://nacex/NX9', 'submitted')`, [ATTEMPT, SHIP]);
    await expect(amphoraApproveEffect(scope, SHIP, ATTEMPT).prepare()).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    await q(`UPDATE tracking_attempts SET state = 'verified', decided_by = 'ops', decided_at = now()`);
    expect(await amphoraApproveEffect(scope, SHIP, ATTEMPT).prepare()).toEqual({
      returnId: "RET 4",
      registrationId: await reg(),
      trackingAttemptId: ATTEMPT,
      carrierData: { carrier: "NACEX", carrier_number: "NX9", carrier_url: "https://nacex/NX9" },
    });
  });

  // F4-4a R3-5 / K6: the approval pins the PARCEL's carrier number write-once,
  // so the claim (after the submission → shipment → registration locks)
  // re-checks the parcel is live, unshared, and — for SELF — that the
  // attempt is still the verified one of this parcel.
  it("claim guard: withheld when the parcel is not live, is shared, or the SELF attempt is no longer verified", async () => {
    await seed("SELF");
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 4' WHERE id = (SELECT registration_id FROM return_shipments WHERE id = $1)`, [SHIP]);
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
             VALUES ($1, $2, 'NX9', 'NACEX', 'https://nacex/NX9', 'verified', 'ops', now())`, [ATTEMPT, SHIP]);
    amphora.approve.mockResolvedValue({ id: "RET 4", internal_status: "APROVED" });
    const prepared = await amphoraApproveEffect(scope, SHIP, ATTEMPT).prepare();
    const holds = async () => {
      const g = approveClaimGuard(ATTEMPT, prepared);
      const rows: any = await env.readQuery(sql`SELECT (${g.holds}) AS ok FROM return_shipments sh WHERE sh.id = ${SHIP}`);
      return (rows.rows ?? rows)[0].ok;
    };
    expect(await holds()).toBe(true);
    await q(`UPDATE tracking_attempts SET state = 'rejected'`);
    expect(await holds()).toBe(false);
    await q(`UPDATE tracking_attempts SET state = 'verified'`);
    await q(`UPDATE parcel_registrations SET state = 'cancelled', cancelled_at = now()`);
    expect(await holds()).toBe(false);
  });

  // Codex F9: a request prepared for the OLD parcel, then the shipment is
  // reissued into a new live parcel. Checking the shipment's CURRENT parcel
  // would pass and pin the old Amphora record's carrier number.
  it("claim guard: a request prepared before a reissue is withheld — it binds to the frozen parcel, not the shipment's current one", async () => {
    await seed("SELF");
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 4' WHERE id = (SELECT registration_id FROM return_shipments WHERE id = $1)`, [SHIP]);
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
             VALUES ($1, $2, 'NX9', 'NACEX', 'https://nacex/NX9', 'verified', 'ops', now())`, [ATTEMPT, SHIP]);
    const prepared = await amphoraApproveEffect(scope, SHIP, ATTEMPT).prepare();
    // A reissue (ops.reissue's effect on the shipment): a new live parcel, the
    // shipment moved into it, the old one superseded.
    await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin) VALUES ('es', 'order-record', '77777777-7777-4777-8777-777777777777', $1, 'lifecycle')`,
      [(await q(`SELECT order_id FROM return_shipments WHERE id = $1`, [SHIP]))[0].order_id]);
    await q(`INSERT INTO registration_links (registration_id, order_id, submission_id, decided_by)
             SELECT '77777777-7777-4777-8777-777777777777', order_id, submission_id, 'lifecycle' FROM return_shipments WHERE id = $1`, [SHIP]);
    await q(`UPDATE return_shipments SET registration_id = '77777777-7777-4777-8777-777777777777' WHERE id = $1`, [SHIP]);
    await q(`UPDATE parcel_registrations SET state = 'superseded', superseded_at = now(), superseded_by = '77777777-7777-4777-8777-777777777777' WHERE id = $1`, [prepared.registrationId]);
    // The new parcel has its own Amphora record; the stale request still names RET 4.
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 5' WHERE id = (SELECT registration_id FROM return_shipments WHERE id = $1)`, [SHIP]);
    const g = approveClaimGuard(ATTEMPT, prepared);
    const rows: any = await env.readQuery(sql`SELECT (${g.holds}) AS ok FROM return_shipments sh WHERE sh.id = ${SHIP}`);
    expect((rows.rows ?? rows)[0].ok).toBe(false);
  });

  it("claim guard, end to end: a rejected SELF attempt is withheld at the claim — Amphora is never called", async () => {
    await seed("SELF");
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 4' WHERE id = (SELECT registration_id FROM return_shipments WHERE id = $1)`, [SHIP]);
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
             VALUES ($1, $2, 'NX9', 'NACEX', 'https://nacex/NX9', 'verified', 'ops', now())`, [ATTEMPT, SHIP]);
    const provider = amphoraApproveEffect(scope, SHIP, ATTEMPT);
    const prepared = provider.prepare;
    // The attempt is rejected between prepare and claim.
    (provider as any).prepare = async () => {
      const req = await prepared();
      await q(`UPDATE tracking_attempts SET state = 'rejected'`);
      return req;
    };
    const out = await run("amphora_approve", ATTEMPT, provider);
    expect(out).toMatchObject({ status: "withheld" });
    expect(amphora.approve).not.toHaveBeenCalled();
  });

  it("classifies every answer; a 422 is decided by reading the return back", async () => {
    const dispatch = async (answer: any, readBack?: any[]) => {
      amphora.approve.mockReset();
      amphora.byIds.mockReset();
      if (answer instanceof Error) amphora.approve.mockRejectedValueOnce(answer);
      else amphora.approve.mockResolvedValueOnce(answer);
      if (readBack) amphora.byIds.mockResolvedValueOnce(readBack);
      return amphoraApproveEffect(scope, SHIP, "").dispatch(correosRequest, "e");
    };
    expect(await dispatch({ id: "RET 3", internal_status: "APROVED", carrier: "CORREOS", carrier_number: "PQ1" })).toMatchObject({ kind: "confirmed", externalId: "RET 3" });
    const pinned = axiosError(422, { message: "Only pending and exception returns can be approved" });
    expect(await dispatch(pinned, [{ id: "RET 3", internal_status: "APROVED", carrier_number: "PQ1" }])).toMatchObject({ kind: "confirmed", evidence: { readBack: true } });
    expect(await dispatch(pinned, [{ id: "RET 3", internal_status: "APROVED", carrier_number: "PQ-OLD" }])).toMatchObject({ kind: "rejected" });
    expect(await dispatch(axiosError(400, {}))).toMatchObject({ kind: "rejected" });
    expect(await dispatch(axiosError(null, undefined, "ECONNREFUSED"))).toMatchObject({ kind: "not-sent" });
    expect(await dispatch(axiosError(504, {}))).toMatchObject({ kind: "ambiguous" });
    expect(await dispatch(axiosError(null, undefined, "ETIMEDOUT"))).toMatchObject({ kind: "ambiguous" });
  });

  it("R1-A5: a 2xx answer is confirmed only with evidence of THE requested approval — wrong id, PENDING or another carrier number confirm nothing", async () => {
    const dispatch = async (answer: any) => {
      amphora.approve.mockReset();
      amphora.approve.mockResolvedValueOnce(answer);
      return amphoraApproveEffect(scope, SHIP, "").dispatch(correosRequest, "e");
    };
    expect(await dispatch({ id: "RET 99", internal_status: "APROVED", carrier_number: "PQ1" })).toMatchObject({ kind: "ambiguous" });
    expect(await dispatch({ id: "RET 3", internal_status: "PENDING", carrier_number: "PQ1" })).toMatchObject({ kind: "ambiguous" });
    expect(await dispatch({ id: "RET 3", internal_status: "APROVED", carrier_number: "PQ-OTHER" })).toMatchObject({ kind: "ambiguous" });
    expect(await dispatch(undefined)).toMatchObject({ kind: "ambiguous" });
    expect(await dispatch({ id: "RET 3", internal_status: "APROVED", carrier_number: "PQ1" })).toMatchObject({ kind: "confirmed", externalId: "RET 3" });
  });

  it("R1-A5, end to end: a SELF approval answered PENDING is not confirmed and no 'tracking confirmed' email is planned", async () => {
    await seed("SELF");
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 4' WHERE id = (SELECT registration_id FROM return_shipments WHERE id = $1)`, [SHIP]);
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
             VALUES ($1, $2, 'NX9', 'NACEX', 'https://nacex/NX9', 'verified', 'ops', now())`, [ATTEMPT, SHIP]);
    amphora.approve.mockReset();
    amphora.byIds.mockReset();
    amphora.approve.mockResolvedValueOnce({ id: "RET 4", internal_status: "PENDING", carrier_number: null });
    amphora.byIds.mockResolvedValue([{ id: "RET 4", internal_status: "PENDING", carrier_number: null }]);
    const out = await run("amphora_approve", ATTEMPT, amphoraApproveEffect(scope, SHIP, ATTEMPT));
    expect(out).toMatchObject({ status: "unknown" });
    expect(await q(`SELECT command_key FROM shipment_effects WHERE shipment_id = $1 AND kind = 'notify'`, [SHIP])).toEqual([]);
  });

  it("R1-A5: an operator's adoption is checked against the frozen request — same id, approved with our number — by a read", async () => {
    const adopt = amphoraApproveEffect(scope, SHIP, "").adopt!;
    await expect(adopt("RET 99", correosRequest)).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    amphora.byIds.mockReset();
    amphora.byIds.mockResolvedValueOnce([{ id: "RET 3", internal_status: "PENDING", carrier_number: null }]);
    await expect(adopt("RET 3", correosRequest)).rejects.toThrow(/not approved as requested/);
    amphora.byIds.mockResolvedValueOnce([{ id: "RET 3", internal_status: "APROVED", carrier_number: "PQ-OTHER" }]);
    await expect(adopt("RET 3", correosRequest)).rejects.toThrow(/requested PQ1/);
    amphora.byIds.mockResolvedValueOnce([]);
    await expect(adopt("RET 3", correosRequest)).rejects.toThrow(/holds no return RET 3/);
    amphora.byIds.mockResolvedValueOnce([{ id: "RET 3", internal_status: "APROVED", carrier_number: "PQ1" }]);
    expect(await adopt("RET 3", correosRequest)).toMatchObject({ externalId: "RET 3", evidence: { readBack: true } });
  });

  it("reconcile: approved with our carrier number is confirmed; anything else is absent", async () => {
    const reconcile = amphoraApproveEffect(scope, SHIP, "").reconcile!;
    const row: any = { request: correosRequest };
    amphora.byIds.mockResolvedValueOnce([{ id: "RET 3", internal_status: "APROVED", carrier_number: "PQ1" }]);
    expect(await reconcile(row)).toMatchObject({ kind: "confirmed", externalId: "RET 3" });
    amphora.byIds.mockResolvedValueOnce([{ id: "RET 3", internal_status: "PENDING", carrier_number: null }]);
    expect(await reconcile(row)).toEqual({ kind: "absent" });
  });
});

// ── notify ─────────────────────────────────────────────────────────────────

describe("notify", () => {
  it("Postmark: accepted, refused, rate-limited, ambiguous", () => {
    expect(classifyPostmark(200, { ErrorCode: 0, MessageID: "m-1" })).toEqual({ kind: "accepted", messageId: "m-1" });
    expect(classifyPostmark(422, { ErrorCode: 300, Message: "Invalid email" })).toEqual({ kind: "refused", code: 300, message: "Invalid email" });
    expect(classifyPostmark(200, { ErrorCode: 406, Message: "Inactive recipient" })).toMatchObject({ kind: "refused", code: 406 });
    expect(classifyPostmark(429, {})).toMatchObject({ kind: "not-sent" });
    expect(classifyPostmark(500, {})).toMatchObject({ kind: "ambiguous" });
    expect(classifyPostmark(200, "<html>")).toMatchObject({ kind: "ambiguous" });
  });

  it("label: the request names the label, never the PDF or the HTML; dispatch attaches it and stores the MessageID", async () => {
    await seed();
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, registration_id, created_at) VALUES ('100', 'PQ1', 'JVBERi0x', $1, (SELECT registration_id FROM return_shipments WHERE id = $1), now())`, [SHIP]);
    http.post.mockResolvedValueOnce({ status: 200, data: { ErrorCode: 0, MessageID: "msg-42" } });
    expect(await run("notify", "label", notifyEffect(scope, SHIP, "label"))).toMatchObject({ status: "confirmed", externalId: "msg-42" });

    const row = await effect("notify");
    expect(row).toMatchObject({ command_key: "label", external_id: "msg-42" });
    const exchange = { replacements: ["TEE — M"] };
    expect(row.request).toMatchObject({ template: "label", to: "100@example.com", locale: "es", subject: buildCorreosEmail("Ana", "es", exchange).Subject });
    expect(row.request.vars.exchange).toEqual(exchange);
    expect(JSON.stringify(row.request)).not.toContain("JVBERi0x");
    expect(JSON.stringify(row.request)).not.toContain("<div");

    const [, body] = http.post.mock.calls[0];
    expect(body.Metadata).toEqual({ submission_id: SUB, effect_id: row.id });
    expect(body.HtmlBody).toBe(buildCorreosEmail("Ana", "es", exchange).HtmlBody);
    expect(body.Attachments[0]).toEqual({ Name: "Return_label.pdf", Content: "JVBERi0x", ContentType: "application/pdf" });
    expect(body.To).toBe("100@example.com");
  });

  it("label: a shipment without a stored PDF refuses before anything is claimed", async () => {
    await seed();
    await expect(notifyEffect(scope, SHIP, "label").prepare()).rejects.toSatisfy((e: unknown) => FatalError.is(e));
  });

  it("reminder renders today's builder output unchanged", async () => {
    await seed("SELF");
    const req = await notifyEffect(scope, SHIP, "reminder").prepare();
    expect(render(req)).toEqual(buildSelfReturnReminderEmail("Ana Ruiz Garcia", "es", "100", "https://returns.example"));
    expect(req.subject).toBe(buildSelfReturnReminderEmail("Ana Ruiz Garcia", "es", "100", "https://returns.example").Subject);
  });

  it("classifies the send", async () => {
    await seed("SELF");
    const provider = notifyEffect(scope, SHIP, "instructions");
    const req = await provider.prepare();
    const send = async (answer: any) => {
      http.post.mockReset();
      if (answer instanceof Error) http.post.mockRejectedValueOnce(answer);
      else http.post.mockResolvedValueOnce(answer);
      return provider.dispatch(req, "e");
    };
    expect(await send({ status: 200, data: { ErrorCode: 0, MessageID: "m" } })).toMatchObject({ kind: "confirmed", externalId: "m" });
    expect(await send({ status: 422, data: { ErrorCode: 300, Message: "Invalid 'To'" } })).toMatchObject({ kind: "rejected" });
    expect(await send(axiosError(null, undefined, "ECONNREFUSED"))).toMatchObject({ kind: "not-sent" });
    expect(await send(axiosError(null, undefined, "ECONNABORTED"))).toMatchObject({ kind: "ambiguous" });
    expect(await send({ status: 503, data: {} })).toMatchObject({ kind: "ambiguous" });
  });
});

// Plan 2026-12-16 Rev 3, D11-A (drizzle/0030): every email is written in its
// OWNER's stored language — the submission's, or the parcel's own — frozen
// into the effect's request when it is prepared. Never the order's current
// `orders.locale`, which a later submission may change.
describe("D11-A — each email in its owner's stored language", () => {
  const EN_SUB = "66666666-6666-4666-8666-666666666666";
  const EN_SHIP = "77777777-7777-4777-8777-777777777771";
  const enScope = { ...scope, submissionId: EN_SUB };
  const registrationOf = async (shipmentId: string) =>
    String((await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [shipmentId]))[0].registration_id);
  const parcelScope = { submissionId: null, orderId: "100", generation: null, job: systemTarget("100", "return-lifecycle") } as any;

  it("two languages on one order: each submission's email is in its own", async () => {
    await seed("SELF");
    await seedSubmission(EN_SUB, "100", EN_SHIP, "SELF", "processing", "en");
    const es = await notifyEffect(scope, SHIP, "reminder").prepare();
    const en = await notifyEffect(enScope, EN_SHIP, "reminder").prepare();
    expect(es.locale).toBe("es");
    expect(en.locale).toBe("en");
    expect(en.subject).toBe(buildSelfReturnReminderEmail("Ana Ruiz Garcia", "en", "100", "https://returns.example").Subject);
    expect(en.subject).not.toBe(es.subject);
  });

  it("a delayed email after a later submission changed the order's language: still the submission's", async () => {
    await seed("SELF");
    await q(`UPDATE orders SET locale = 'en' WHERE id = '100'`); // persistOrderLocale of a later, English submission
    const req = await notifyEffect(scope, SHIP, "reminder").prepare();
    expect(req.locale).toBe("es");
    expect(render(req)).toEqual(buildSelfReturnReminderEmail("Ana Ruiz Garcia", "es", "100", "https://returns.example"));
  });

  it("a frozen request keeps the language it was prepared with: dispatch renders it, nothing re-reads", async () => {
    await seed("SELF");
    const provider = notifyEffect(enScope, EN_SHIP, "reminder");
    await seedSubmission(EN_SUB, "100", EN_SHIP, "SELF", "processing", "en");
    const req = await provider.prepare();
    http.post.mockResolvedValueOnce({ status: 200, data: { ErrorCode: 0, MessageID: "m-en" } });
    expect(await provider.dispatch(req, "e")).toMatchObject({ kind: "confirmed" });
    expect(http.post.mock.calls[0][1].Subject).toBe(buildSelfReturnReminderEmail("Ana Ruiz Garcia", "en", "100", "https://returns.example").Subject);
  });

  it("the stored decision is immutable (drizzle/0030 trigger)", async () => {
    await seed();
    await expect(q(`UPDATE return_submissions SET email_locale = 'en' WHERE id = $1`, [SUB])).rejects.toThrow(/decided once/);
    const reg = await registrationOf(SHIP);
    await expect(q(`UPDATE parcel_registrations SET email_locale_basis = 'no-record' WHERE id = $1`, [reg])).rejects.toThrow(/decided once/);
    await q(`UPDATE return_submissions SET failed_reason = 'x' WHERE id = $1`, [SUB]); // other columns stay writable
  });

  it("a lifecycle parcel takes its submission's language at intent (basis `submission`)", async () => {
    await seed();
    await seedSubmission(EN_SUB, "100", EN_SHIP, "CORREOS", "processing", "en");
    expect(await q(`SELECT email_locale, email_locale_basis FROM parcel_registrations WHERE id = $1`, [await registrationOf(EN_SHIP)]))
      .toEqual([{ email_locale: "en", email_locale_basis: "submission" }]);
  });

  it("one SHARED parcel carrying a Spanish and an English submission: its emails are in the parcel's own language", async () => {
    await seed();
    const shared = await registrationOf(SHIP); // created for SUB (es)
    await seedSubmission(EN_SUB, "100", EN_SHIP, "CORREOS", "processing", "en");
    // The English submission travels in the SAME parcel (a legacy decision may link several).
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by) VALUES ($1, $2, '100', 'lifecycle')`, [shared, EN_SUB]);
    await q(`UPDATE return_shipments SET registration_id = $1 WHERE id = $2`, [shared, EN_SHIP]);
    const req = await parcelNotifyEffect(parcelScope, shared, "milestone:in_transit").prepare();
    expect(req.locale).toBe("es");
    expect(req.subject).toBe(buildTrackingUpdateEmail("in_transit", "Ana Ruiz Garcia", "es").Subject);
  });

  it("a parcel's own English decision wins over its Spanish submissions and the order", async () => {
    await seed();
    const [{ id }] = await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, order_id, origin)
                                VALUES ('en', 'order-record', '100', 'lifecycle') RETURNING id`);
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by) VALUES ($1, $2, '100', 'lifecycle')`, [id, SUB]);
    await q(`UPDATE return_shipments SET registration_id = $1 WHERE id = $2`, [id, SHIP]);
    const req = await parcelNotifyEffect(parcelScope, String(id), "incident:1").prepare();
    expect(req.locale).toBe("en");
    expect(req.subject).toBe(buildTrackingUpdateEmail("problem", "Ana Ruiz Garcia", "en").Subject);
  });
});
