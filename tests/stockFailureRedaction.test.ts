import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { configureShopify } from "./support/serviceEnv";

// Review F9, through the REAL stock-failure propagation: the real Amphora
// stock reader (lib/server/amphoraStock.ts) fails on a transport error whose
// message and response body carry customer details; the failure travels
// through stockCoverage, admission, the preview DTO and the reconciliation
// report. None of them may carry the text, and the gap must name the
// variants asked for — never the failure text as an identity.

configureShopify();
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  })
);

const LEAK = "ana@example.test, Calle Secreta 1";
const world = vi.hoisted(() => ({ listing: [] as any[], stockError: null as unknown }));

vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      // The complete listing reader.
      request: async () => ({ data: { return_orders: world.listing, next_url: null } }),
      // The stock reader: Amphora answers 500 with a customer in the body.
      get: async () => {
        throw world.stockError;
      },
    },
  };
});
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string, variables: any) => {
      const [, , name] = /(query|mutation) (\w+)/.exec(query)!;
      if (name !== "SettlementAdmissionReturn") return { kind: "no-answer", error: "timeout" };
      return { kind: "answer", body: returnAnswer(String(variables.id)) };
    },
  };
});
vi.mock("@/db/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db/queries")>();
  return {
    ...actual,
    getReturnStatusesByIds: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "OPEN"])),
    getVariantSkusByIds: async (ids: string[]) =>
      Object.fromEntries(ids.map((id) => [String(id).replace(/^gid:\/\/shopify\/ProductVariant\//, ""), "SKU-V"])),
    getProducts: async () => [],
  };
});
vi.mock("@/db/fees", () => ({ readFeeTable: async () => ({}), getFeeTable: async () => ({}) }));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async () => {} }));

const V = "gid://shopify/ProductVariant/11";

function returnAnswer(returnId: string) {
  return {
    data: {
      return: {
        id: returnId,
        status: "OPEN",
        exchangeLineItems: { nodes: [] },
        returnLineItems: {
          pageInfo: { hasNextPage: false },
          nodes: [{ id: String(line(1).returnLineItemId), quantity: 1, processedQuantity: 0, fulfillmentLineItem: { id: "gid://shopify/FulfillmentLineItem/1" } }],
        },
        reverseFulfillmentOrders: {
          pageInfo: { hasNextPage: false },
          nodes: [{
            lineItems: {
              pageInfo: { hasNextPage: false },
              nodes: [{ id: "gid://shopify/ReverseFulfillmentOrderLineItem/1", totalQuantity: 1, fulfillmentLineItem: { id: "gid://shopify/FulfillmentLineItem/1" } }],
            },
          }],
        },
        order: { id: "gid://shopify/Order/100", customer: { id: "gid://shopify/Customer/9" }, totalPriceSet: null },
      },
    },
  };
}

const listed = (orderId: string) => ({
  id: `RET ${orderId}1`, order_id: `SHP ${orderId}`, name: `#${orderId}`, external_id: orderId,
  internal_status: "RECEIVED",
  time: null, time_approved: null, time_received: "2026-08-17T12:56:05", time_processed: null, time_carrier_delivered: null,
  carrier: null, carrier_number: null, carrier_url: null,
  items: [{ sku: "SKU-V", product_id: null, quantity: "1", quantity_received: "1" }],
});

async function exchangeOrder() {
  const s = await seedSubmission(env.pg, { orderId: "100", lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 })] });
  await env.pg.query(
    `UPDATE orders SET shipping_name='Ana', shipping_address1='Calle 1', shipping_zip='28001', shipping_city='Madrid',
       shipping_province='Madrid', shipping_country='Spain', shipping_phone='600000000', email='c@example.com' WHERE id='100'`
  );
  world.listing = [listed("100")];
  return s;
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  world.stockError = Object.assign(new Error(`Request failed for ${LEAK}`), {
    name: "AxiosError",
    response: { status: 500, data: { customer: { email: "ana@example.test", address: "Calle Secreta 1" } } },
  });
  vi.stubEnv("CRON_SECRET", "s3cret");
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", "https://api.amphora.test/prod-integrations-api");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("review F9 — a stock failure reaches the preview and the report as structure only", () => {
  it("?dry=1: the held outcome names the variants and the failure class/status; no message or body anywhere", async () => {
    await exchangeOrder();
    const { GET } = await import("@/app/api/cron/auto-approve/route");
    const res = await GET(new Request("https://x.test/api/cron/auto-approve?dry=1", { headers: { authorization: "Bearer s3cret" } }));
    const body = await res.json();
    const text = JSON.stringify(body);
    expect(text).not.toContain("ana@example.test");
    expect(text).not.toContain("Calle Secreta");
    const [submission] = body.orders[0].submissions;
    expect(submission).toMatchObject({ outcome: "held", heldReason: "stock-unreadable:amphora-http:500" });
    expect(submission.gaps).toEqual([{
      source: "amphora-stock",
      variants: [V],
      gap: "unreadable",
      failure: { kind: "amphora-http", status: 500 },
    }]);
  });

  it("a transport failure (no HTTP answer) is its class only, through to the reconciliation report", async () => {
    world.stockError = Object.assign(new Error(`socket closed while reading ${LEAK}`), { name: "AxiosError" });
    await exchangeOrder();
    const { runReconciliation } = await import("@/lib/server/amphoraReconciliation");
    const { previewAutoApprove } = await import("@/lib/server/autoApprovePreview");
    const { readAmphoraReturns } = await import("@/lib/server/amphoraListing");
    const { systemTarget } = await import("@/lib/server/identity");
    const queries = await import("@/db/queries");
    const report = await runReconciliation(
      {
        listing: () => readAmphoraReturns({ kind: "all" }, { caller: "reconcile-amphora-listing", deadline: Date.now() + 25_000 }),
        outstandingOrders: () => queries.getOrdersWithUnsettledReturns() as any,
        ordersByIds: async () => new Map(),
        variantSkus: queries.getVariantSkusByIds,
        shopifyReturnStatuses: queries.getReturnStatusesByIds as any,
        shortfallRows: async () => [],
        acceptedAlerts: async () => new Map(),
        preview: (input) => previewAutoApprove({ ...input, graceDays: 0, cap: 25, orderTarget: (orderId) => systemTarget(orderId, "test") }),
        now: () => new Date("2026-12-14T12:00:00Z"),
        config: { cap: 25, graceDays: 0 },
        protectedList: [],
        readProtected: async () => { throw new Error("none"); },
        operatorHoldRoster: async () => [],
      },
      "abc"
    );
    const text = JSON.stringify(report);
    expect(text).not.toContain("ana@example.test");
    expect(text).not.toContain("socket closed");
    expect(report.status).toBe("INCOMPLETE");
    expect(report.incompleteBecause).toContain(`admission evidence unreadable: amphora-stock amphora-transport:AxiosError for ${V} (order 100)`);
  });
});
