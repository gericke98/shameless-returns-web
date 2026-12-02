import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { settlementDatabase } from "./support/settlementDb";
import { configureShopify } from "./support/serviceEnv";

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
  getVariantSkusByIds: shopify.skus,
}));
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
import { systemTarget } from "@/lib/server/identity";
import { RETURN_CREATE_MUTATION } from "@/db/queries";
import { shopifyReturnEffect } from "@/lib/lifecycle/providers/shopifyReturn";
import { correosLabelEffect } from "@/lib/lifecycle/providers/correosLabel";
import { amphoraCreateEffect } from "@/lib/lifecycle/providers/amphoraCreate";
import { amphoraApproveEffect } from "@/lib/lifecycle/providers/amphoraApprove";
import { notifyEffect, render } from "@/lib/lifecycle/providers/notify";
import { DOMESTIC_APPROVAL_KEY } from "@/lib/lifecycle/lanes";
import { classifyPostmark } from "@/lib/server/postmark";
import { buildCorreosEmail, buildSelfReturnReminderEmail } from "@/lib/emails";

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

async function seedSubmission(id: string, orderId: string, shipmentId: string, method: string, state = "processing") {
  await q(`INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, lifecycle_generation)
           VALUES ($1, $2, $3, 'credit', $4, 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, now(), 1)`, [id, orderId, state, method]);
  await q(`INSERT INTO return_shipments (id, submission_id, order_id, method) VALUES ($1, $2, $3, $4)`,
    [shipmentId, id, orderId, method]);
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
                  quantity, action, new_variant_id, returned_cents, replacement_cents, pay_cents, stripe_funded_cents)
                VALUES ($1, (SELECT state FROM return_submissions WHERE id = $1), $2, $3, $4, $5, $6, $7, 0, 0, 0, 0)`;
  await q(line, [SUB, 1, "L1", FLI1, 1, "CAMBIO", "gid://shopify/ProductVariant/999"]);
  await q(line, [SUB, 2, "L2", FLI2, 1, "DEVOLUCIÓN", null]);
  await q(line, [OTHER_SUB, 3, "L3", "gid://shopify/FulfillmentLineItem/3", 1, "DEVOLUCIÓN", null]);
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
              { id: "gid://shopify/ReturnLineItem/B", fulfillmentLineItem: { id: FLI2 } },
              { id: "gid://shopify/ReturnLineItem/A", fulfillmentLineItem: { id: FLI1 } },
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
  });

  it("prepare freezes today's returnCreate input from the agreement, with the row ↔ fulfillment map", async () => {
    await seed();
    const req = await shopifyReturnEffect(scope).prepare();
    expect(req.input).toMatchObject({
      orderId: "gid://shopify/Order/100",
      returnLineItems: [
        { fulfillmentLineItemId: FLI1, quantity: 1 },
        { fulfillmentLineItemId: FLI2, quantity: 1 },
      ],
      returnShippingFee: { amount: { amount: "5.00", currencyCode: "EUR" } },
    });
    expect(req.lines).toEqual([
      { productsorderId: 1, fulfillmentLineItemId: FLI1 },
      { productsorderId: 2, fulfillmentLineItemId: FLI2 },
    ]);
  });

  it("prepare: a SELF return declares no fee; a paid line Shopify no longer has is a PERMANENT refusal (FatalError) before any claim", async () => {
    await seed("SELF");
    expect((await shopifyReturnEffect(scope).prepare()).input.returnShippingFee.amount.amount).toBe("0.00");
    refundable.fn.mockResolvedValue(new Map([[FLI1, 2]]));
    const thrown = await shopifyReturnEffect(scope).prepare().catch((e) => e);
    expect(thrown).toBeInstanceOf(Error);
    // Permanent: retrying cannot bring the line back, and a retried Error would fail
    // the run and make recovery restart it every 15 minutes (T7 plan, Codex C5).
    expect(FatalError.is(thrown)).toBe(true);
    expect(thrown.message).toMatch(/no longer has/);
  });

  it("prepare refuses a submission that is not processing", async () => {
    await seed();
    await q(`UPDATE return_submissions SET state = 'accepted', accepted_at = now() WHERE id = $1`, [SUB]);
    await expect(shopifyReturnEffect(scope).prepare()).rejects.toSatisfy((e: unknown) => FatalError.is(e));
  });

  it("a customer REQUESTED return holding an agreed line → rejected, and returnCreate is never sent", async () => {
    await seed();
    shopify.graphql.mockResolvedValueOnce(
      ok({ data: { order: { returns: { pageInfo: { hasNextPage: false }, nodes: [
        { id: "gid://shopify/Return/R1", status: "REQUESTED", returnLineItems: { pageInfo: { hasNextPage: false }, nodes: [{ fulfillmentLineItem: { id: FLI2 } }] } },
      ] } } } })
    );
    expect(await run("shopify_return", "", shopifyReturnEffect(scope))).toEqual({ status: "rejected", reason: "shopify-request-open", state: "rejected" });
    expect(shopify.graphql).toHaveBeenCalledTimes(1);
    expect(shopify.graphql.mock.calls.some((c) => c[0] === RETURN_CREATE_MUTATION)).toBe(false);
    expect((await effect("shopify_return")).evidence).toEqual({ returnIds: ["gid://shopify/Return/R1"] });
    expect((await q(`SELECT state FROM return_submissions WHERE id = $1`, [SUB]))[0].state).toBe("processing");
  });

  it("a REQUESTED return on other lines, or an OPEN one on ours, does not block", async () => {
    await seed();
    const dispatch = shopifyReturnEffect(scope).dispatch;
    shopify.graphql
      .mockResolvedValueOnce(ok({ data: { order: { returns: { pageInfo: { hasNextPage: false }, nodes: [
        { id: "R1", status: "REQUESTED", returnLineItems: { nodes: [{ fulfillmentLineItem: { id: "gid://shopify/FulfillmentLineItem/77" } }] } },
        { id: "R2", status: "OPEN", returnLineItems: { nodes: [{ fulfillmentLineItem: { id: FLI1 } }] } },
      ] } } } }))
      .mockResolvedValueOnce(created);
    const req = await shopifyReturnEffect(scope).prepare();
    expect(await dispatch(req, "e")).toMatchObject({ kind: "confirmed", externalId: "gid://shopify/Return/9" });
  });

  it("classifies every answer to returnCreate", async () => {
    await seed();
    const req = await shopifyReturnEffect(scope).prepare();
    const after = async (answer: any) => {
      shopify.graphql.mockReset();
      shopify.graphql.mockResolvedValueOnce(noReturns);
      if (answer instanceof Error) shopify.graphql.mockRejectedValueOnce(answer);
      else shopify.graphql.mockResolvedValueOnce(answer);
      return shopifyReturnEffect(scope).dispatch(req, "e");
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
    expect(await run("shopify_return", "", shopifyReturnEffect(scope))).toMatchObject({ status: "confirmed", externalId: "gid://shopify/Return/9" });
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
  });

  it("onConfirmed writes nothing when the guard does not hold", async () => {
    await seed();
    const evidence = { returnLineItems: [], refundSource: { transactionId: "T", transactionAmount: "1" }, lines: [{ productsorderId: 1, fulfillmentLineItemId: FLI1, returnLineItemId: "A" }] };
    await env.transact(shopifyReturnEffect(scope).onConfirmed!({ externalId: "R", evidence }, NEVER));
    expect((await q(`SELECT state FROM return_submissions WHERE id = $1`, [SUB]))[0].state).toBe("processing");
    expect((await q(`SELECT return_line_item_id FROM submission_lines WHERE productsorder_id = 1`))[0].return_line_item_id).toBeNull();
    expect((await q(`SELECT confirmed FROM productsorder WHERE id = 1`))[0].confirmed).toBeNull();
  });

  it("adopt reads the return by id and refuses one on another order", async () => {
    await seed();
    const node = (orderId: string) => ok({ data: { node: { id: "gid://shopify/Return/9", order: { id: `gid://shopify/Order/${orderId}`, transactions: [] }, returnLineItems: { nodes: [{ id: "A", fulfillmentLineItem: { id: FLI1 } }] } } } });
    shopify.graphql.mockResolvedValueOnce(node("100"));
    expect(await shopifyReturnEffect(scope).adopt!("gid://shopify/Return/9")).toMatchObject({
      externalId: "gid://shopify/Return/9",
      evidence: { lines: [{ productsorderId: 1, fulfillmentLineItemId: FLI1, returnLineItemId: "A" }] },
    });
    shopify.graphql.mockResolvedValueOnce(node("200"));
    await expect(shopifyReturnEffect(scope).adopt!("gid://shopify/Return/9")).rejects.toSatisfy((e: unknown) => FatalError.is(e));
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

  it("prepare freezes today's PreRegistro envelope from the order's address", async () => {
    await seed();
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
    http.post.mockResolvedValueOnce({ status: 200, data: registered });
    expect(await run("correos_label", "", correosLabelEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "PQ123ES" });
    expect(await q(`SELECT order_id, tracking_number, pdf_base64, shipment_id FROM return_labels`)).toEqual([
      { order_id: "100", tracking_number: "PQ123ES", pdf_base64: "JVBERi0x", shipment_id: SHIP },
    ]);
    expect(await q(`SELECT id, locator, carrier, carrier_url FROM return_shipments ORDER BY id`)).toEqual([
      { id: SHIP, locator: "PQ123ES", carrier: "CORREOS", carrier_url: "https://www.correos.es/es/es/herramientas/localizador/envios/detalle?tracking-number=PQ123ES" },
      { id: OTHER_SHIP, locator: null, carrier: null, carrier_url: null },
    ]);
    // The PDF is a payload, not evidence.
    expect((await effect("correos_label")).evidence).toEqual({ resultado: 0, codEnvio: "PQ123ES", fichero: true });
  });

  it("writes nothing when the guard does not hold, and nothing on another submission's shipment", async () => {
    await seed();
    await env.transact(correosLabelEffect(scope, SHIP).onConfirmed!({ externalId: "PQ1", evidence: null, payload: { pdfBase64: "X" } }, NEVER));
    await env.transact(correosLabelEffect(scope, OTHER_SHIP).onConfirmed!({ externalId: "PQ2", evidence: null, payload: { pdfBase64: "X" } }, sql`true`));
    expect(await q(`SELECT * FROM return_labels`)).toEqual([]);
    expect(await q(`SELECT locator FROM return_shipments WHERE locator IS NOT NULL`)).toEqual([]);
  });
});

// ── amphora_create ─────────────────────────────────────────────────────────

describe("amphora_create", () => {
  beforeEach(() => {
    shopify.skus.mockResolvedValue({ "111": "SKU-111", "222": "SKU-222", "999": "SKU-999" });
  });

  it("items are each line's ORIGINAL variant at the AGREED quantity; external_id is the submission", async () => {
    await seed("AMPHORA");
    const req = await amphoraCreateEffect(scope, SHIP).prepare();
    expect(shopify.skus).toHaveBeenCalledWith(["111", "222"]);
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

  it("CORREOS and SELF are created PENDING (no auto_approve)", async () => {
    await seed("CORREOS");
    expect((await amphoraCreateEffect(scope, SHIP).prepare()).body).not.toHaveProperty("auto_approve");
    await env.reset();
    await seed("SELF");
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
      kind: "confirmed", externalId: "RET 1", evidence: { carrier: "UPS", carrier_number: "1Z", carrier_url: "u", status: "APROVED" },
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
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockResolvedValueOnce([
      { id: "SHP 100", external_id: null, internal_status: "PENDING" },
      { id: "RET 0", external_id: "100", internal_status: "APROVED" },
      { id: "RET 7", external_id: SUB, internal_status: "APROVED", carrier: "DHL", carrier_number: "JD1", carrier_url: "https://dhl/JD1" },
    ]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "confirmed", externalId: "RET 7" });
    expect(amphora.byName).toHaveBeenCalledWith("#100");
    expect(await q(`SELECT id, amphora_return_id, amphora_external_id, locator, carrier, carrier_url FROM return_shipments ORDER BY id`)).toEqual([
      { id: SHIP, amphora_return_id: "RET 7", amphora_external_id: SUB, locator: "JD1", carrier: "DHL", carrier_url: "https://dhl/JD1" },
      { id: OTHER_SHIP, amphora_return_id: null, amphora_external_id: null, locator: null, carrier: null, carrier_url: null },
    ]);
  });

  it("no record with our external_id → unknown, never a second create", async () => {
    await seed("AMPHORA");
    amphora.post.mockRejectedValueOnce(axiosError(504, {}));
    amphora.byName.mockResolvedValueOnce([{ id: "RET 0", external_id: "100" }]);
    expect(await run("amphora_create", "", amphoraCreateEffect(scope, SHIP))).toMatchObject({ status: "unknown" });
    expect(amphora.post).toHaveBeenCalledTimes(1);
  });

  it("only an AMPHORA shipment takes Amphora's carrier data; the guard gates every write", async () => {
    await seed("CORREOS");
    const evidence = { carrier: "UPS", carrier_number: "1Z", carrier_url: "u", status: "PENDING" };
    await env.transact(amphoraCreateEffect(scope, SHIP).onConfirmed!({ externalId: "RET 2", evidence }, NEVER));
    expect((await q(`SELECT amphora_return_id FROM return_shipments WHERE id = $1`, [SHIP]))[0].amphora_return_id).toBeNull();
    await env.transact(amphoraCreateEffect(scope, SHIP).onConfirmed!({ externalId: "RET 2", evidence }, sql`true`));
    expect((await q(`SELECT amphora_return_id, locator, carrier FROM return_shipments WHERE id = $1`, [SHIP]))[0])
      .toEqual({ amphora_return_id: "RET 2", locator: null, carrier: null });
  });
});

// ── amphora_approve ────────────────────────────────────────────────────────

describe("amphora_approve", () => {
  const correosRequest = {
    returnId: "RET 3",
    carrierData: { carrier: "CORREOS", carrier_number: "PQ1", carrier_url: "https://www.correos.es/es/es/herramientas/localizador/envios/detalle?tracking-number=PQ1" },
  };

  it("CORREOS: the shipment's Correos locator; SELF: the verified tracking attempt", async () => {
    await seed("CORREOS");
    await q(`UPDATE return_shipments SET amphora_return_id = 'RET 3', locator = 'PQ1' WHERE id = $1`, [SHIP]);
    expect(await amphoraApproveEffect(scope, SHIP, DOMESTIC_APPROVAL_KEY).prepare()).toEqual(correosRequest);
    await env.reset();
    await seed("SELF");
    await q(`UPDATE return_shipments SET amphora_return_id = 'RET 4' WHERE id = $1`, [SHIP]);
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state) VALUES ($1, $2, 'NX9', 'NACEX', 'https://nacex/NX9', 'submitted')`, [ATTEMPT, SHIP]);
    await expect(amphoraApproveEffect(scope, SHIP, ATTEMPT).prepare()).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    await q(`UPDATE tracking_attempts SET state = 'verified', decided_by = 'ops', decided_at = now()`);
    expect(await amphoraApproveEffect(scope, SHIP, ATTEMPT).prepare()).toEqual({
      returnId: "RET 4", carrierData: { carrier: "NACEX", carrier_number: "NX9", carrier_url: "https://nacex/NX9" },
    });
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
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, created_at) VALUES ('100', 'PQ1', 'JVBERi0x', $1, now())`, [SHIP]);
    http.post.mockResolvedValueOnce({ status: 200, data: { ErrorCode: 0, MessageID: "msg-42" } });
    expect(await run("notify", "label", notifyEffect(scope, SHIP, "label"))).toMatchObject({ status: "confirmed", externalId: "msg-42" });

    const row = await effect("notify");
    expect(row).toMatchObject({ command_key: "label", external_id: "msg-42" });
    expect(row.request).toMatchObject({ template: "label", to: "100@example.com", locale: "es", subject: buildCorreosEmail("Ana", "es", null).Subject });
    expect(JSON.stringify(row.request)).not.toContain("JVBERi0x");
    expect(JSON.stringify(row.request)).not.toContain("<div");

    const [, body] = http.post.mock.calls[0];
    expect(body.Metadata).toEqual({ submission_id: SUB, effect_id: row.id });
    expect(body.HtmlBody).toBe(buildCorreosEmail("Ana", "es", null).HtmlBody);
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
