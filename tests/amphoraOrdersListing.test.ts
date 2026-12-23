import { beforeEach, describe, expect, it, vi } from "vitest";
import { Budget } from "@/lib/budget";

// Pickup's Amphora /orders reads (plan 2026-12-23-f4-pickup-integration.md
// §5.1) are an adapter over the ONE paged reader (lib/server/amphoraListing.ts):
// every page or a typed failure, never some orders alongside a failure. By id,
// 50 per request, every returned id must be one that request asked for, and
// what did not come back is computed only once every batch has answered.

const pages = vi.hoisted(() => ({
  byUrl: new Map<string, any>(),
  calls: [] as any[],
  respond: null as null | ((url: string, query: any) => any),
}));
vi.mock("@/lib/server/amphoraTransport", () => ({
  amphoraCall: async (_cfg: any, _m: string, url: string, opts: any) => {
    pages.calls.push({ url, query: opts.query, timeout: opts.timeout });
    const page = pages.respond ? pages.respond(url, opts.query) : pages.byUrl.get(url);
    if (page instanceof Error) throw page;
    if (!page) throw Object.assign(new Error("404"), { response: { status: 404 } });
    return page;
  },
}));
const { readAmphoraOrders } = await import("@/lib/server/amphoraOrdersListing");

const cfg = { base: "https://api.example.test/v1", tenant: "t1", key: "k" } as any;
const BASE = "https://api.example.test/v1/t1/orders";
const order = (id: number | string, over: any = {}) => ({
  id: typeof id === "number" ? `SHP ${id}` : id,
  name: `#${id}`,
  time: "2026-12-18T10:00:00+00:00",
  time_shipping: null,
  internal_status: "PROCESSING",
  carrier: null,
  carrier_number: null,
  carrier_url: null,
  customer_email: "secret@example.com",
  shipping_address: "Street 1",
  ...over,
});
const since = (o: any = {}) =>
  readAmphoraOrders({ kind: "since", at: new Date("2026-12-01T00:00:00Z") }, { caller: "pickup-discovery", budget: Budget.of(25_000), config: cfg, ...o });
const byIds = (ids: string[], o: any = {}) =>
  readAmphoraOrders({ kind: "ids", ids }, { caller: "pickup-reread", budget: Budget.of(25_000), config: cfg, ...o });
/** Answers each id batch with the orders `answer` picks for the ids it asked for. */
const perBatch = (answer: (asked: string[], batch: number) => any[]) => {
  let batch = 0;
  pages.respond = (_url, query) => ({ orders: answer(String(query?.ids ?? "").split(","), batch++), next_url: null });
};

beforeEach(() => {
  pages.byUrl.clear();
  pages.calls = [];
  pages.respond = null;
});

describe("readAmphoraOrders: since (discovery)", () => {
  it("reads every page and projects only the fields discovery needs (no contact or address field)", async () => {
    pages.byUrl.set(BASE, { orders: [order(1)], next_url: "/t1/orders?page=2" });
    pages.byUrl.set(`${BASE}?page=2`, {
      orders: [order(1), order(2, { carrier: "GLS", carrier_url: "https://mygls/x", time_shipping: "2026-12-19T10:00:00+00:00" })],
      next_url: null,
    });
    const r = await since();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.orders.map((o) => [o.amphoraOrderId, o.shopifyOrderId, o.carrier, o.shippedAt])).toEqual([
      ["SHP 1", "1", null, null],
      ["SHP 2", "2", "GLS", "2026-12-19T10:00:00.000Z"],
    ]);
    const json = JSON.stringify(r.orders);
    expect(json).not.toContain("secret@example.com");
    expect(json).not.toContain("Street 1");
    expect(Object.keys(r.orders[0]).sort()).toEqual(
      ["amphoraOrderId", "carrier", "carrierNumber", "carrierUrl", "createdAt", "name", "shippedAt", "shopifyOrderId", "status"].sort()
    );
    expect(pages.calls[0].query).toEqual({ created_after: "2026-12-01T00:00:00" });
    expect(r.missing).toEqual([]);
  });

  it("keeps every Amphora order kind by its own id; only an SHP id names a Shopify order; a null name reads", async () => {
    pages.byUrl.set(BASE, {
      orders: [order(1), order("API 8D0F0EC5-#314365-REP", { name: "#314365-REP" }), order("CHN 179690981522472896", { name: null })],
      next_url: null,
    });
    const r = await since();
    expect(r.ok && r.orders.map((o) => [o.amphoraOrderId, o.shopifyOrderId, o.name])).toEqual([
      ["SHP 1", "1", "#1"],
      ["API 8D0F0EC5-#314365-REP", null, "#314365-REP"],
      ["CHN 179690981522472896", null, null],
    ]);
  });

  it("a bare Amphora stamp is UTC; a malformed decision timestamp is unreadable (shape), never guessed", async () => {
    pages.byUrl.set(BASE, { orders: [order(1, { time: "2026-12-18T10:00:00", time_shipping: "2026-12-19T08:30" })], next_url: null });
    const r = await since();
    expect(r.ok && [r.orders[0].createdAt, r.orders[0].shippedAt]).toEqual(["2026-12-18T10:00:00.000Z", "2026-12-19T08:30:00.000Z"]);
    for (const bad of [{ time_shipping: "yesterday" }, { time_shipping: "2026-02-30T10:00:00" }, { time: "18/12/2026" }]) {
      pages.byUrl.set(BASE, { orders: [order(1, bad)], next_url: null });
      expect(await since()).toMatchObject({ ok: false, failure: { kind: "shape", resource: "orders", caller: "pickup-discovery" } });
    }
  });

  it("the cursor must end on an explicit null: a missing next_url is unreadable, never the end", async () => {
    pages.byUrl.set(BASE, { orders: [order(1)] });
    expect(await since()).toMatchObject({ ok: false, failure: { kind: "shape" } });
  });

  it("a blank or missing status, or a missing name key, is unreadable (shape)", async () => {
    pages.byUrl.set(BASE, { orders: [order(1, { internal_status: " " })], next_url: null });
    expect(await since()).toMatchObject({ ok: false, failure: { kind: "shape" } });
    const noName: any = order(1);
    delete noName.name;
    pages.byUrl.set(BASE, { orders: [noName], next_url: null });
    expect(await since()).toMatchObject({ ok: false, failure: { kind: "shape" } });
  });

  it("refuses two different records with one id, a foreign next link, and a repeated page", async () => {
    pages.byUrl.set(BASE, { orders: [order(1)], next_url: "/t1/orders?page=2" });
    pages.byUrl.set(`${BASE}?page=2`, { orders: [order(1, { name: "#other" })], next_url: null });
    expect(await since()).toMatchObject({ ok: false, failure: { kind: "inconsistent", recordId: "SHP 1" } });
    pages.byUrl.set(BASE, { orders: [], next_url: "https://evil.test/t1/orders" });
    expect(await since()).toMatchObject({ ok: false, failure: { kind: "cursor" } });
    pages.byUrl.set(BASE, { orders: [], next_url: "/t1/orders?p=1" });
    pages.byUrl.set(`${BASE}?p=1`, { orders: [], next_url: "/t1/orders?p=1" });
    expect(await since()).toMatchObject({ ok: false, failure: { kind: "cursor" } });
  });

  it("a time-out is the budget's when the deadline set it, the provider's when the 10 s cap did", async () => {
    const timeout = Object.assign(new Error("timeout"), { code: "ECONNABORTED" });
    pages.respond = () => timeout;
    const t = 0;
    const clock = () => t;
    expect(await since({ budget: Budget.of(5_000, clock) })).toMatchObject({ ok: false, failure: { kind: "budget-exhausted" } });
    expect(await since({ budget: Budget.of(25_000, clock) })).toMatchObject({ ok: false, failure: { kind: "http" } });
    // Nothing left: no request is made at all.
    pages.calls = [];
    expect(await since({ budget: Budget.of(500, clock) })).toMatchObject({ ok: false, failure: { kind: "budget-exhausted" } });
    expect(pages.calls).toEqual([]);
  });
});

describe("readAmphoraOrders: by id (reread)", () => {
  it("an id Amphora does not return is reported as missing, only after every batch answered", async () => {
    pages.byUrl.set(BASE, { orders: [order(1)], next_url: null });
    const r = await byIds(["SHP 1", "SHP 2"]);
    expect(r.ok && r.missing).toEqual(["SHP 2"]);
    expect(pages.calls[0].query).toEqual({ ids: "SHP 1,SHP 2" });
  });

  it("sends ids in chunks of 50, each fully paged", async () => {
    perBatch(() => []);
    const ids = Array.from({ length: 120 }, (_, i) => `SHP ${i}`);
    const r = await byIds(ids);
    expect(r.ok && r.missing.length).toBe(120);
    expect(pages.calls.map((c) => c.query.ids.split(",").length)).toEqual([50, 50, 20]);
  });

  it("a returned id the batch did not ask for (a foreign id) fails the whole read", async () => {
    perBatch((asked) => [order(asked[0]), order(999)]);
    expect(await byIds(["SHP 1", "SHP 2"])).toMatchObject({
      ok: false,
      failure: { kind: "foreign-id", recordId: "SHP 999", caller: "pickup-reread", resource: "orders" },
    });
  });

  it("an id asked in one batch but returned by another (a cross-batch duplicate) fails the whole read", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `SHP ${i}`);
    perBatch((asked, batch) => (batch === 0 ? asked.map((id) => order(id)) : [order("SHP 0")]));
    expect(await byIds(ids)).toMatchObject({ ok: false, failure: { kind: "foreign-id", recordId: "SHP 0" } });
  });

  it("a failed later batch fails the whole read: nothing from the earlier batches, nothing missing", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `SHP ${i}`);
    let batch = 0;
    pages.respond = (_url, query) =>
      batch++ === 0
        ? { orders: String(query.ids).split(",").map((id) => order(id)), next_url: null }
        : Object.assign(new Error("503"), { response: { status: 503 } });
    const r = await byIds(ids);
    expect(r).toEqual({ ok: false, failure: expect.objectContaining({ kind: "http", status: 503 }) });
  });

  it("the request as a whole must name each id once (a programming error, nothing sent)", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `SHP ${i}`);
    ids[50] = "SHP 3"; // the duplicate lands in a different batch
    await expect(byIds(ids)).rejects.toThrow(/duplicate/);
    expect(pages.calls).toEqual([]);
  });

  it("no ids: a complete empty answer with no request", async () => {
    expect(await byIds([])).toEqual({ ok: true, orders: [], missing: [] });
    expect(pages.calls).toEqual([]);
  });
});
