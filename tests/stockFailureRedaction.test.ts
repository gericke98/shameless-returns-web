import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { configureShopify } from "./support/serviceEnv";
import { cancelRecoveryForTests } from "./support/cancelRecovery";
import type { SubmissionLineRow } from "@/lib/settlement/ledger";

// codex_plan_r1 §P1-7 "tests/stockFailureRedaction.test.ts" (plan 2026-12-16
// R2-8): main's review-F9 test, rebuilt through F4's own paths. The REAL
// Amphora stock reader (lib/server/amphoraStock.ts) fails on an error whose
// message and response body carry a customer's details; that failure travels
// through admission's prepare, the auto-approve report and what it records
// (manual-dry and armed), the replacement send's operation outcome and the
// recovery digest, and the stock-hold backfill's plan and its script edge.
// None may carry the text; each carries the failure's structure only
// (kind, status or class). Real SQL (PGlite); mocked only at the outside:
// axios (Amphora's inventory), Shopify (SKUs, statuses, the admission's
// return read), Amphora's by-id return read, the alert sender and starters.

configureShopify();
vi.mock("server-only", () => ({}));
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

const LEAK = "ana@example.test, Calle Secreta 1";
const V = "gid://shopify/ProductVariant/11";
const SKU = "SKU-11";

const world = vi.hoisted(() => ({
  /** What Amphora's inventory read throws; null = it answers `available` units of SKU-11. */
  stockError: null as unknown,
  available: 5,
  amphora: [] as any[],
  lines: [] as any[],
  alerts: [] as string[],
}));

// The stock reader's only transport: axios.get on /inventory (lib/server/amphoraStock.ts).
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      get: async () => {
        if (world.stockError) throw world.stockError;
        return {
          data: { inventory_levels: [{ location_id: 10, sku: SKU, product_type: "ITEM", available_quantity: world.available, product_id: "p" }] },
        };
      },
    },
  };
});
vi.mock("@/db/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/queries")>()),
  getVariantSkusByIds: async (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [String(id).replace(/^gid:\/\/shopify\/ProductVariant\//, ""), SKU])),
  getReturnStatusesByIds: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "OPEN"])),
}));
vi.mock("@/lib/lifecycle/variantSkus", () => {
  const variantSkus = async (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, SKU]));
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
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => world.amphora.filter((r) => ids.includes(r.id)),
}));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async (subject: string) => void world.alerts.push(subject) }));
vi.mock("@/lib/lifecycle/dispatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/dispatch")>()),
  startParcelEffects: async () => ({ started: 0, failed: 0 }),
}));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async () => {},
}));
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string) => {
      const name = /(?:query|mutation) (\w+)/.exec(query)![1];
      if (name !== "SettlementAdmissionReturn") return { kind: "no-answer", error: "not part of this test" };
      const ls: SubmissionLineRow[] = world.lines;
      return {
        kind: "answer",
        body: {
          data: {
            return: {
              id: "gid://shopify/Return/1",
              status: "OPEN",
              exchangeLineItems: { nodes: [] },
              returnLineItems: {
                pageInfo: { hasNextPage: false },
                nodes: ls.map((l) => ({ id: l.returnLineItemId, quantity: l.quantity, processedQuantity: 0, fulfillmentLineItem: { id: l.fulfillmentLineItemId } })),
              },
              reverseFulfillmentOrders: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    lineItems: {
                      pageInfo: { hasNextPage: false },
                      nodes: ls.map((l) => ({
                        id: `gid://shopify/ReverseFulfillmentOrderLineItem/${l.productsorderId}`,
                        totalQuantity: l.quantity,
                        fulfillmentLineItem: { id: l.fulfillmentLineItemId },
                      })),
                    },
                  },
                ],
              },
              order: { id: "gid://shopify/Order/100", customer: { id: "gid://shopify/Customer/9" }, totalPriceSet: null },
            },
          },
        },
      };
    },
  };
});

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

/** An HTTP failure whose message and body name the customer. */
const httpLeak = () =>
  Object.assign(new Error(`Request failed for ${LEAK}`), {
    name: "AxiosError",
    response: { status: 500, data: { customer: { email: "ana@example.test", address: "Calle Secreta 1" } } },
  });
/** No HTTP answer at all, the customer in the message. */
const transportLeak = () => Object.assign(new Error(`socket closed while reading ${LEAK}`), { name: "AxiosError", code: "ECONNRESET" });

const noLeak = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  expect(text).not.toContain("ana@example.test");
  expect(text).not.toContain("Calle Secreta");
};

/** Every text column anything here may have written: alerts, investigations, holds, operations. */
const writtenText = async () =>
  JSON.stringify(
    await q(`SELECT
      (SELECT json_agg(json_build_object('k', dedupe_key, 's', subject, 'b', body)) FROM ops_alerts) AS alerts,
      (SELECT json_agg(row_to_json(i)) FROM parcel_investigations i) AS investigations,
      (SELECT json_agg(row_to_json(h)) FROM settlement_holds h) AS holds,
      (SELECT json_agg(row_to_json(o)) FROM settlement_operations o) AS operations`)
  );

/** An accepted exchange (one CAMBIO line, counted at the warehouse long ago), with its shipping address. */
async function exchange() {
  const lines = [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 })];
  const s = await seedSubmission(env.pg, { orderId: "100", lines, parcel: { received: "all" } });
  world.lines.push(...s.lines);
  await q(
    `UPDATE orders SET shipping_name='Ana', shipping_address1='Calle 1', shipping_zip='28001', shipping_city='Madrid',
       shipping_province='Madrid', shipping_country='Spain', shipping_phone='600000000', email='c@example.com' WHERE id='100'`
  );
  await q(`UPDATE parcel_registrations SET received_at = '2026-08-17T12:56:05Z' WHERE id = $1`, [s.registrationId]);
  world.amphora = [
    {
      id: `RET ${s.registrationId}`, order_id: "SHP 100", external_id: "100", internal_status: "RECEIVED",
      time_received: "2026-08-17T12:56:05", time_processed: "2026-08-17T13:00:00",
      items: [{ sku: "SKU-1", quantity: "1", quantity_received: "1" }],
    },
  ];
  return s;
}

async function call(path: string) {
  const { GET } = await import("@/app/api/cron/auto-approve/route");
  const res = await GET(new Request(`https://example.com${path}`, { headers: { authorization: "Bearer s3cret" } }));
  return { status: res.status, body: await res.json() };
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  Object.assign(world, { stockError: httpLeak(), available: 5, amphora: [], lines: [], alerts: [] });
  process.env.CRON_SECRET = "s3cret";
  process.env.AUTO_APPROVE_ENABLED = "true";
  process.env.AMPHORA_API_KEY = "amphora-key";
  process.env.AMPHORA_TENANT_ID = "Shameless";
  process.env.AMPHORA_COMPANY_API_URL = "https://api.amphora.test/prod-integrations-api";
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("P1-7 / R2-8 — a stock failure travels through F4 as structure only", () => {
  it("admission prepare: the refusal is the failure's kind and status; its rendering is the one-token reason", async () => {
    const s = await exchange();
    const { prepareAdmission, renderRefusal } = await import("@/lib/settlement/admission");

    const prepared = await prepareAdmission(s.id, [1]);

    expect(prepared).toEqual({ kind: "refused", submissionId: s.id, refusal: { kind: "stock-unreadable", failure: { kind: "amphora-http", status: 500 } } });
    noLeak(prepared);
    expect(renderRefusal((prepared as any).refusal)).toBe("stock-unreadable:amphora-http:500");
  });

  it("auto-approve manual-dry and armed: the report names the gap by source and structure; nothing written carries the text", async () => {
    const s = await exchange();

    const dry = await call("/api/cron/auto-approve?dry=1");
    expect(dry.status).toBe(200);
    noLeak(dry.body);
    const forecast = dry.body.decisions.find((d: any) => d.submission === s.id);
    expect(forecast.prepare).toMatchObject({
      kind: "refused",
      refusal: { kind: "stock-unreadable", failure: { kind: "amphora-http", status: 500 } },
      reason: "stock-unreadable:amphora-http:500",
    });
    expect(forecast.evidence.missing).toContainEqual({ source: "amphora-stock", failure: { kind: "amphora-http", status: 500 }, callId: expect.any(String) });

    const armed = await call("/api/cron/auto-approve");
    expect(armed.status).toBe(200);
    noLeak(armed.body);
    // A failed stock read is a wait (the next run reads again): held, nothing admitted.
    expect(armed.body.held).toContainEqual(expect.objectContaining({ submission: s.id, reason: "held:stock-unreadable:amphora-http:500" }));
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
    noLeak(await writtenText());
    noLeak(world.alerts);
  });

  it("a transport failure (no HTTP answer) is its class only, in prepare and in the report", async () => {
    world.stockError = transportLeak();
    const s = await exchange();
    const { prepareAdmission } = await import("@/lib/settlement/admission");

    const prepared: any = await prepareAdmission(s.id, [1]);
    expect(prepared.refusal).toEqual({ kind: "stock-unreadable", failure: { kind: "amphora-transport", class: "ECONNRESET" } });
    noLeak(prepared);

    const dry = await call("/api/cron/auto-approve?dry=1");
    noLeak(dry.body);
  });

  it("the replacement send: the operation waits with the structured failure, and the recovery digest names only its reason", async () => {
    world.stockError = null; // admission reads Amphora covering the replacement
    const s = await exchange();
    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, s.id, [1])).toMatchObject({ ok: true });
    const [op] = await q(`SELECT id, state FROM settlement_operations WHERE submission_id = $1 AND kind = 'exchange_order'`, [s.id]);
    expect(op.state).toBe("pending");

    world.stockError = httpLeak(); // the read at send time fails
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const report = await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });

    const ran = report.ran.find((r) => r.op === op.id);
    expect(ran).toMatchObject({ result: "wait", stock: { kind: "amphora-http", status: 500 } });
    noLeak(report);
    // Nothing sent, the claim given back.
    expect((await q(`SELECT state FROM settlement_operations WHERE id = $1`, [op.id]))[0].state).toBe("pending");
    const [digest] = await q(`SELECT subject, body FROM ops_alerts WHERE dedupe_key LIKE 'exchange-stock-unreadable:%'`);
    expect(digest.subject).toContain("(amphora-http:500)");
    noLeak(await writtenText());
  });

  it("the stock-hold backfill: the refusal is structured, and the script's edge renders it without the text", async () => {
    await exchange();
    const { planBackfill, renderBackfillRefusal } = await import("@/lib/stockHolds/backfill");

    const plan = await planBackfill();

    expect(plan).toEqual({ ok: false, refusal: { kind: "amphora-unreadable", failure: { kind: "amphora-http", status: 500 } } });
    noLeak(plan);
    const rendered = renderBackfillRefusal((plan as any).refusal);
    expect(rendered).toContain("amphora-http:500");
    noLeak(rendered);
    expect(await q(`SELECT count(*)::int AS n FROM amphora_stock_holds`)).toEqual([{ n: 0 }]);
  });
});
