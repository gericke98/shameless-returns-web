import { beforeEach, describe, expect, it, vi } from "vitest";

const pages = vi.hoisted(() => ({ byUrl: new Map<string, any>(), calls: [] as any[] }));
vi.mock("@/lib/server/amphoraTransport", () => ({
  amphoraCall: async (_cfg: any, _m: string, url: string, opts: any) => {
    pages.calls.push({ url, query: opts.query });
    const page = pages.byUrl.get(url);
    if (!page) throw Object.assign(new Error("404"), { response: { status: 404 } });
    return page;
  },
}));
const { readAmphoraOrders } = await import("@/lib/server/amphoraOrdersListing");

const cfg = { base: "https://api.example.test/v1", tenant: "t1", key: "k" } as any;
const BASE = "https://api.example.test/v1/t1/orders";
const order = (id: number, over: any = {}) => ({ id: `SHP ${id}`, name: `#${id}`, time: "2026-12-18T10:00:00+00:00", time_shipping: null, internal_status: "PROCESSING", carrier: null, carrier_number: null, carrier_url: null, customer_email: "secret@example.com", ...over });

beforeEach(() => {
  pages.byUrl.clear();
  pages.calls = [];
});

describe("readAmphoraOrders", () => {
  it("reads every page and keeps only discovery fields", async () => {
    pages.byUrl.set(BASE, { orders: [order(1)], next_url: "/t1/orders?page=2" });
    pages.byUrl.set(`${BASE}?page=2`, { orders: [order(1), order(2, { carrier: "GLS", carrier_url: "https://mygls/x", time_shipping: "2026-12-19T10:00:00+00:00" })], next_url: null });
    const r = await readAmphoraOrders({ kind: "since", at: new Date("2026-12-01T00:00:00Z") }, Date.now() + 10_000, cfg);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.orders.map((o) => [o.amphoraOrderId, o.shopifyOrderId, o.carrier])).toEqual([["SHP 1", "1", null], ["SHP 2", "2", "GLS"]]);
    expect(JSON.stringify(r.orders)).not.toContain("secret@example.com");
    expect(pages.calls[0].query).toEqual({ created_after: "2026-12-01T00:00:00" });
  });

  it("keeps every Amphora order kind by its own id; only an SHP id names a Shopify order", async () => {
    pages.byUrl.set(BASE, { orders: [order(1), order(0, { id: "API 8D0F0EC5-#314365-REP", name: "#314365-REP" }), order(0, { id: "CHN 179690981522472896", name: null })], next_url: null });
    const r = await readAmphoraOrders({ kind: "since", at: new Date("2026-12-01T00:00:00Z") }, Date.now() + 10_000, cfg);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.orders.map((o) => [o.amphoraOrderId, o.shopifyOrderId])).toEqual([
      ["SHP 1", "1"],
      ["API 8D0F0EC5-#314365-REP", null],
      ["CHN 179690981522472896", null],
    ]);
  });

  it("by id: an id Amphora does not return is reported as missing (M1)", async () => {
    pages.byUrl.set(BASE, { orders: [order(1)], next_url: null });
    const r = await readAmphoraOrders({ kind: "ids", ids: ["SHP 1", "SHP 2"] }, Date.now() + 10_000, cfg);
    expect(r.ok && r.missing).toEqual(["SHP 2"]);
    expect(pages.calls[0].query).toEqual({ ids: "SHP 1,SHP 2" });
  });

  it("refuses two different records with one id, a foreign next link, and a repeated page", async () => {
    pages.byUrl.set(BASE, { orders: [order(1)], next_url: "/t1/orders?page=2" });
    pages.byUrl.set(`${BASE}?page=2`, { orders: [order(1, { name: "#other" })], next_url: null });
    expect((await readAmphoraOrders({ kind: "since", at: new Date() }, Date.now() + 10_000, cfg)).ok).toBe(false);
    pages.byUrl.set(BASE, { orders: [], next_url: "https://evil.test/t1/orders" });
    expect((await readAmphoraOrders({ kind: "since", at: new Date() }, Date.now() + 10_000, cfg)).ok).toBe(false);
    pages.byUrl.set(BASE, { orders: [], next_url: "/t1/orders?p=1" });
    pages.byUrl.set(`${BASE}?p=1`, { orders: [], next_url: "/t1/orders?p=1" });
    expect((await readAmphoraOrders({ kind: "since", at: new Date() }, Date.now() + 10_000, cfg)).ok).toBe(false);
  });

  it("sends ids in chunks of 50", async () => {
    pages.byUrl.set(BASE, { orders: [], next_url: null });
    const ids = Array.from({ length: 120 }, (_, i) => `SHP ${i}`);
    expect((await readAmphoraOrders({ kind: "ids", ids }, Date.now() + 10_000, cfg)).ok).toBe(true);
    expect(pages.calls.map((c) => c.query.ids.split(",").length)).toEqual([50, 50, 20]);
  });
});
