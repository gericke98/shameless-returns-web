import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FatalError } from "workflow";
import { configureShopify } from "./support/serviceEnv";
import { settlementDatabase } from "./support/settlementDb";

// Codex #4: the Shopify reads the shopify_return effect turns into a
// PERMANENT refusal (4d85c70) — "Shopify no longer has the line", "Shopify has
// no order" — may say so only from a complete, authoritative answer. A failed
// or incomplete response is an ordinary Error: the step retries and the
// effect stays undispatched. Real reads (lib/fulfillmentLines.ts,
// db/queries.ts getOrderTotal), real engine, real 0017 SQL on PGlite; only
// `fetch` is stubbed, at Shopify's HTTP boundary.

configureShopify();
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

import { getOrderTotal } from "@/db/queries";
import { refundableQuantities } from "@/lib/fulfillmentLines";
import { ensureEffect, runEffect } from "@/lib/lifecycle/effects";
import { shopifyReturnEffect } from "@/lib/lifecycle/providers/shopifyReturn";
import { systemTarget } from "@/lib/server/identity";

const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "33333333-3333-4333-8333-333333333333";
const FLI1 = "gid://shopify/FulfillmentLineItem/1";
const FLI2 = "gid://shopify/FulfillmentLineItem/2";
const scope = { submissionId: SUB, orderId: "100", generation: 1, job: systemTarget("100", "return-lifecycle") };
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

const ORDER = {
  id: 100,
  total_price_set: { shop_money: { amount: "80", currency_code: "EUR" }, presentment_money: { amount: "80", currency_code: "EUR" } },
  fulfillments: [],
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const node = (id: string, refundableQuantity: number) => ({ id, lineItem: { id: `gid://shopify/LineItem/${id.slice(-1)}`, refundableQuantity } });

/** Shopify's HTTP boundary: the order by id, and the refundable-quantity GraphQL read. */
let orderAnswer: () => Response;
let nodesAnswer: () => Response;
const fetchStub = vi.fn(async (url: string) => (String(url).includes("/orders/") ? orderAnswer() : nodesAnswer()));

async function seed() {
  await q(`INSERT INTO orders (id, order_number, subtotal, email, shipping_name, shipping_address1, shipping_zip,
             shipping_city, shipping_province, shipping_country, shipping_phone, locale)
           VALUES ('100', '#100', 0, 'a@example.com', 'Ana Ruiz Garcia', 'Calle Mayor 12', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'es')`);
  await q(`INSERT INTO productsorder (id, line_item, order_id, product_id, title, variant_title, variant_id, price, quantity, changed, new_variant_title)
           VALUES (1, 'L1', '100', 'P1', 'TEE', 'S', '111', '30', 1, false, NULL),
                  (2, 'L2', '100', 'P2', 'PANTS', 'M', '222', '50', 1, false, NULL)`);
  await q(`INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, lifecycle_generation)
           VALUES ($1, '100', 'processing', 'credit', 'CORREOS', 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, now(), 1)`, [SUB]);
  await q(`INSERT INTO return_shipments (id, submission_id, order_id, method) VALUES ($1, $2, '100', 'CORREOS')`, [SHIP, SUB]);
  const line = `INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, fulfillment_line_item_id,
                  quantity, action, new_variant_id, returned_cents, replacement_cents, pay_cents, stripe_funded_cents)
                VALUES ($1, (SELECT state FROM return_submissions WHERE id = $1), $2, $3, $4, 1, 'DEVOLUCIÓN', NULL, 0, 0, 0, 0)`;
  await q(line, [SUB, 1, "L1", FLI1]);
  await q(line, [SUB, 2, "L2", FLI2]);
  await ensureEffect(scope, ref);
}

const ref = { shipmentId: SHIP, kind: "shopify_return" as const, commandKey: "" };
const send = vi.fn();
const run = () => runEffect({ ref, scope, ...shopifyReturnEffect(scope, SHIP), dispatch: send } as any);
const effect = async () => (await q(`SELECT state, last_error FROM shipment_effects WHERE kind = 'shopify_return'`))[0];

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchStub);
  orderAnswer = () => json(200, { order: ORDER });
  nodesAnswer = () => json(200, { data: { nodes: [node(FLI1, 1), node(FLI2, 1)] } });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("refundableQuantities: absence only from a complete answer", () => {
  const notFatal = (e: unknown) => e instanceof Error && !FatalError.is(e);

  it.each([
    ["HTTP 503", () => new Response("upstream unavailable", { status: 503 })],
    // A non-2xx body is never an answer, however complete it looks.
    ["HTTP 500 with a well-formed body", () => json(500, { data: { nodes: [null, null] } })],
    ["GraphQL errors (throttled)", () => json(200, { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] })],
    ["no data.nodes", () => json(200, { data: {} })],
    ["fewer nodes than ids", () => json(200, { data: { nodes: [node(FLI1, 1)] } })],
    ["a node without its refundable quantity", () => json(200, { data: { nodes: [{ id: FLI1, lineItem: {} }, node(FLI2, 1)] } })],
  ])("%s → a plain (retryable) Error", async (_name, answer) => {
    nodesAnswer = answer;
    await expect(refundableQuantities([FLI1, FLI2])).rejects.toSatisfy(notFatal);
  });

  it("a complete answer: a null node is absent, the rest are read", async () => {
    nodesAnswer = () => json(200, { data: { nodes: [node(FLI1, 2), null] } });
    expect(await refundableQuantities([FLI1, FLI2])).toEqual(new Map([[FLI1, 2]]));
  });
});

describe("getOrderTotal: null only for Shopify's own 404", () => {
  it("404 → null; 503 or a 200 without the order → throws; 200 → the order", async () => {
    orderAnswer = () => json(404, { errors: "Not Found" });
    expect(await getOrderTotal("100")).toBeNull();
    orderAnswer = () => new Response("", { status: 503 });
    await expect(getOrderTotal("100")).rejects.toThrow(/503/);
    orderAnswer = () => json(200, {});
    await expect(getOrderTotal("100")).rejects.toThrow(/without order/);
    orderAnswer = () => json(200, { order: ORDER });
    expect(await getOrderTotal("100")).toMatchObject({ id: 100 });
    expect(String(fetchStub.mock.calls.at(-1)![0])).toBe("https://shop.invalid/admin/api/2024-04/orders/100.json");
  });
});

describe("the shopify_return effect", () => {
  it.each([
    ["refundable read 503", () => (nodesAnswer = () => new Response("", { status: 503 }))],
    ["refundable read with GraphQL errors", () => (nodesAnswer = () => json(200, { errors: [{ message: "Internal error" }] }))],
    ["refundable read missing data.nodes", () => (nodesAnswer = () => json(200, { data: null }))],
    ["order read 503", () => (orderAnswer = () => new Response("", { status: 503 }))],
    ["order read 200 without the order", () => (orderAnswer = () => json(200, { orders: [] }))],
  ])("%s → the step retries (plain Error) and the effect stays undispatched", async (_name, breakIt) => {
    await seed();
    breakIt();
    await expect(run()).rejects.toSatisfy((e: unknown) => e instanceof Error && !FatalError.is(e));
    expect(await effect()).toMatchObject({ state: "undispatched", last_error: null });
    expect(send).not.toHaveBeenCalled();
  });

  it("a complete answer without the agreed line → refused, never sent", async () => {
    await seed();
    nodesAnswer = () => json(200, { data: { nodes: [node(FLI1, 1), null] } });
    expect(await run()).toMatchObject({ status: "rejected", state: "refused" });
    expect((await effect()).state).toBe("refused");
    expect((await effect()).last_error).toMatch(/no longer has/);
    expect(send).not.toHaveBeenCalled();
  });

  it("Shopify's own 404 for the order → refused, never sent", async () => {
    await seed();
    orderAnswer = () => json(404, { errors: "Not Found" });
    expect(await run()).toMatchObject({ status: "rejected", state: "refused" });
    expect((await effect()).last_error).toMatch(/Shopify has no order 100/);
  });
});
