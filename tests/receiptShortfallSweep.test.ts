import { readFileSync } from "node:fs";
import { sys } from "./support/verified";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "@/db/schema";

// End to end over the real SQL: the sweep, db/receiptShortfalls.ts, the
// ops-alert outbox and its dispatcher all run against both migrations in an
// in-process Postgres. Only the outside world is mocked: Amphora's listing,
// Shopify's reads, and Postmark's answer.

const pg = new PGlite();
const db = drizzle(pg, { schema });
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: db }))()));

const DAY = 86_400_000;

// #312246's shape: an exchange of two crewnecks, one sent back.
const ORDER_ID = "13411730325830";
const order = (over: { refunded?: boolean[] } = {}) => ({
  id: ORDER_ID,
  orderNumber: "#312246",
  email: "miguel@example.com",
  products: [
    { id: "l1", variant_id: "v1", quantity: 1, confirmed: true, refunded: over.refunded?.[0] ?? false,
      return_id: "gid://shopify/Return/1" },
    { id: "l2", variant_id: "v2", quantity: 1, confirmed: true, refunded: over.refunded?.[1] ?? false,
      return_id: "gid://shopify/Return/1" },
  ],
});
/** A synthetic listing record with every key R6 requires (required-nullable ones as null). */
const amphora = (received: { a: string; b: string }, over: Record<string, unknown> = {}) => {
  const { items, ...rest } = over as { items?: Array<Record<string, unknown>> };
  return {
    id: `RET 179000000000000001`,
    order_id: `SHP ${ORDER_ID}`,
    external_id: ORDER_ID,
    name: "#312246",
    internal_status: "RECEIVED",
    time: null,
    time_approved: null,
    time_received: "2026-10-17T09:00:00",
    time_processed: "2026-10-17T09:05:00",
    time_carrier_delivered: null,
    carrier: null,
    carrier_number: null,
    carrier_url: null,
    items: (
      items ?? [
        { sku: "20240800", quantity: "1", quantity_received: received.a },
        { sku: "20252901", quantity: "1", quantity_received: received.b },
      ]
    ).map((i) => ({ sku: null, product_id: null, ...i })),
    ...rest,
  };
};

const world = {
  returns: [] as any[],
  pages: null as any[][] | null,
  pageFails: null as number | null,
  orders: [] as any[],
  shopify: { "gid://shopify/Return/1": "OPEN" } as Record<string, string>,
  postmarkOk: true,
};
const sent: string[] = [];

// Amphora is mocked at the HTTP layer UNDER the complete reader
// (lib/server/amphoraListing.ts), so the sweep reads every page for real.
// `world.pages`, when set, is the listing page by page; otherwise one page of
// `world.returns`. `world.pageFails` makes that page's request fail.
/** Amphora's configuration, stubbed per test and restored after it (vi.unstubAllEnvs). */
function stubAmphoraEnv() {
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", "https://api.amphora.test/prod-integrations-api");
}
const LIST = "https://api.amphora.test/prod-integrations-api/Shameless/returns";
const http = vi.hoisted(() => ({ calls: 0 }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      request: async (config: any) => {
        http.calls += 1;
        const pages: any[][] = world.pages ?? [world.returns];
        const n = config.url === LIST ? 1 : Number(new URL(config.url).searchParams.get("page"));
        if (world.pageFails === n) throw Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } });
        return { data: { return_orders: pages[n - 1], next_url: n < pages.length ? `${LIST}?page=${n + 1}` : null } };
      },
    },
  };
});
vi.mock("@/db/queries", () => ({
  getOrdersWithUnsettledReturns: async () =>
    world.orders.filter((o) => o.products.some((p: any) => !p.refunded)),
  getOrderByIdFresh: async (id: string) => world.orders.find((o) => o.id === id),
  getVariantSkusByIds: async () => ({ v1: "20240800", v2: "20252901" }),
  getReturnStatusesByIds: async () => world.shopify,
}));
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async () => {},
  sendOpsAlert: async (subject: string) => {
    if (!world.postmarkOk) return { ok: false, reason: "rejected", error: "Postmark 500" };
    sent.push(subject);
    return { ok: true };
  },
}));

const sweep = async (now = new Date()) =>
  (await import("@/lib/server/receiptShortfallSweep")).sweepReceiptShortfalls(sys, now);
const dispatch = async () => (await import("@/lib/server/opsAlertOutbox")).dispatchOpsAlerts();
/** Let the outbox lease expire so the dispatcher may retry a failed row. */
const expireLeases = () =>
  pg.exec(`UPDATE ops_alerts SET last_attempt_at = now() - interval '1 hour'`);
const cases = async () =>
  (await pg.query<any>("SELECT * FROM receipt_shortfalls ORDER BY sku")).rows;

beforeAll(async () => {
  for (const f of ["drizzle/0004_ops_alerts.sql", "drizzle/0005_receipt_shortfalls.sql"]) {
    const ddl = readFileSync(f, "utf8");
    await pg.exec(ddl);
    await pg.exec(ddl); // applied by hand: must be re-runnable
  }
});

beforeEach(async () => {
  await pg.exec("DELETE FROM receipt_shortfalls; DELETE FROM ops_alerts;");
  world.returns = [amphora({ a: "0", b: "1" })];
  world.pages = null;
  world.pageFails = null;
  http.calls = 0;
  world.orders = [order()];
  world.shopify = { "gid://shopify/Return/1": "OPEN" };
  world.postmarkOk = true;
  sent.length = 0;
  stubAmphoraEnv();
});
afterEach(() => vi.unstubAllEnvs());

describe("receipt-shortfall sweep", () => {
  it("opens one case per short SKU and alerts ops once", async () => {
    await sweep();
    await sweep(); // a second run re-detects; still one case, one alert
    await dispatch();

    const rows = await cases();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      amphora_return_id: "RET 179000000000000001", sku: "20240800", declared_qty: 1, received_qty: 0,
      shopify_return_ids: ["gid://shopify/Return/1"],
    });
    expect(sent).toEqual(["[returns] SHORT RECEIPT — #312246 (20240800)"]);

    await sweep(); // sees the acceptance
    expect((await cases())[0].alert_stage).toBe(1);
    expect((await cases())[0].first_alert_accepted_at).not.toBeNull();
  });

  it("Postmark 500: stage stays 0, and the alert goes out on a later run", async () => {
    world.postmarkOk = false;
    await sweep();
    await dispatch();
    await sweep();

    expect((await cases())[0].alert_stage).toBe(0);
    expect(sent).toEqual([]);

    world.postmarkOk = true;
    await expireLeases();
    await dispatch();
    await sweep();

    expect(sent).toHaveLength(1);
    expect((await cases())[0].alert_stage).toBe(1);
  });

  it("resolves on a corrected count and sends nothing for it", async () => {
    await sweep();
    await dispatch();
    sent.length = 0;

    world.returns = [amphora({ a: "1", b: "1" })];
    const report = await sweep();
    await dispatch();

    expect(report.resolved).toBe(1);
    expect((await cases())[0].resolved_at).not.toBeNull();
    expect(sent).toEqual([]);
  });

  it("escalates once after 7 days unresolved, and never again", async () => {
    await sweep();
    await dispatch();
    await sweep(); // stage 1, anchor set

    const later = new Date(Date.now() + 8 * DAY);
    await sweep(later);
    await dispatch();
    await sweep(later);
    await sweep(new Date(Date.now() + 30 * DAY));
    await dispatch();

    expect(sent).toEqual([
      "[returns] SHORT RECEIPT — #312246 (20240800)",
      "[returns] SHORT RECEIPT UNRESOLVED 7 DAYS — #312246 (20240800)",
    ]);
    expect((await cases())[0].alert_stage).toBe(2);
  });

  it("anchors escalation on the outbox acceptance time, and never moves it", async () => {
    await sweep();
    await dispatch();
    // Postmark accepted the stage-1 alert 10 days ago (seeded), so the anchor
    // must be THAT time, not the moment the sweep noticed.
    await pg.exec(
      `UPDATE ops_alerts SET accepted_at = now() - interval '10 days' WHERE dedupe_key LIKE '%:stage1'`
    );
    await sweep();
    const anchor = (await cases())[0].first_alert_accepted_at;
    const accepted = (await pg.query<any>(`SELECT accepted_at FROM ops_alerts WHERE dedupe_key LIKE '%:stage1'`))
      .rows[0].accepted_at;
    expect(anchor).toEqual(accepted);

    // More runs and upserts (the count re-observed short) leave it untouched…
    await sweep();
    await sweep();
    expect((await cases())[0].first_alert_accepted_at).toEqual(anchor);

    // …and 10 days > 7, so escalation is due on the real clock.
    await sweep();
    await dispatch();
    expect(sent.at(-1)).toContain("UNRESOLVED 7 DAYS");
  });

  it("a reopened case starts a NEW 7-day window from its new stage-1 acceptance", async () => {
    await sweep();
    await dispatch();
    await pg.exec(`UPDATE ops_alerts SET accepted_at = now() - interval '30 days'`);
    await sweep(); // stage 1, anchor 30 days ago
    world.returns = [amphora({ a: "1", b: "1" })];
    await sweep(); // resolved
    world.returns = [amphora({ a: "0", b: "1" })];
    await sweep(); // reopened: stage 0, no anchor
    await dispatch(); // open1 stage-1 alert accepted now
    await sweep(); // new anchor = now
    sent.length = 0;

    await sweep(new Date(Date.now() + 6 * DAY));
    await dispatch();
    expect(sent).toEqual([]); // old 30-day-old anchor must not count

    await sweep(new Date(Date.now() + 8 * DAY));
    await dispatch();
    expect(sent).toEqual(["[returns] SHORT RECEIPT UNRESOLVED 7 DAYS — #312246 (20240800)"]);
    expect((await cases())[0]).toMatchObject({ reopen_count: 1, alert_stage: 1 });
  });

  it("does not escalate before 7 days", async () => {
    await sweep();
    await dispatch();
    await sweep();

    await sweep(new Date(Date.now() + 6 * DAY));
    await dispatch();

    expect(sent).toHaveLength(1);
  });

  it("reopens a shortage that comes back, with a fresh alert and clock", async () => {
    await sweep();
    await dispatch();
    await sweep();
    world.returns = [amphora({ a: "1", b: "1" })];
    await sweep(); // resolved
    world.returns = [amphora({ a: "0", b: "1" })];
    await sweep(); // short again
    await dispatch();

    const [row] = await cases();
    expect(row).toMatchObject({ resolved_at: null, alert_stage: 0, reopen_count: 1 });
    expect(row.first_alert_accepted_at).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it("never opens a case before Amphora has finished counting", async () => {
    world.returns = [amphora({ a: "0", b: "0" }, { time_processed: null })];

    const report = await sweep();

    expect(report.unknown).toBe(1);
    expect(await cases()).toEqual([]);
  });

  it("does not resolve an open case on `unknown`, on an unreadable listing, or on absence", async () => {
    await sweep();

    // A received item without a SKU (R9), then a count the reader refuses
    // (the whole listing is unreadable), then the Amphora record vanishes.
    world.returns = [amphora({ a: "0", b: "1" }, { items: [{ sku: null, quantity: "1", quantity_received: "1" }] })];
    expect((await sweep()).unknown).toBe(1);
    world.returns = [amphora({ a: "n/a", b: "1" })];
    await expect(sweep()).rejects.toMatchObject({ name: "AmphoraListingUnreadable", failure: { kind: "shape" } });
    world.returns = [];
    await sweep();

    expect((await cases())[0].resolved_at).toBeNull();
  });

  it("resolves when every line is settled, though the order left the candidate query", async () => {
    await sweep();
    world.orders = [order({ refunded: [true, true] })];

    await sweep();

    expect((await cases())[0].resolved_at).not.toBeNull();
  });

  it("resolves when every Shopify return still owed is closed", async () => {
    await sweep();
    world.shopify = { "gid://shopify/Return/1": "CLOSED" };

    await sweep();

    expect((await cases())[0].resolved_at).not.toBeNull();
  });

  it("never opens a case for a conflicted Amphora record", async () => {
    world.returns = [amphora({ a: "0", b: "1" }), amphora({ a: "0", b: "1" }, { id: "RET 2" })];

    await sweep();

    expect(await cases()).toEqual([]);
  });

  it("counts from OUR record, not the PENDING SHP shadow (the #311886 miss)", async () => {
    const shadow = amphora({ a: "0", b: "0" }, {
      id: `SHP ${ORDER_ID}`, external_id: null, internal_status: "PENDING", time_processed: null,
    });
    world.returns = [shadow, amphora({ a: "0", b: "1" })];

    await sweep();

    expect((await cases()).map((r: any) => r.amphora_return_id)).toEqual(["RET 179000000000000001"]);
  });

  it("opens the case for a return listed only on page 2", async () => {
    world.pages = [[amphora({ a: "1", b: "1" }, { id: "SHP 1", order_id: "SHP 1", external_id: null })], [amphora({ a: "0", b: "1" })]];

    await sweep();

    expect((await cases()).map((r: any) => r.amphora_return_id)).toEqual(["RET 179000000000000001"]);
    expect(http.calls).toBe(2);
  });

  it("a failed page 2 does no listing-dependent work: nothing opened, resolved or advanced", async () => {
    await sweep();
    await dispatch();
    const before = await cases();
    const alertsBefore = (await pg.query<any>("SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key")).rows;

    world.pages = [[amphora({ a: "1", b: "1" })], [amphora({ a: "1", b: "1" }, { id: "RET 2", order_id: "SHP 2", external_id: "2" })]];
    world.pageFails = 2;
    await expect(sweep()).rejects.toMatchObject({ failure: { kind: "http", status: 503, page: 2 } });

    expect(await cases()).toEqual(before);
    expect((await pg.query<any>("SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key")).rows).toEqual(alertsBefore);
  });
});
