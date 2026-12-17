import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The resource readers of lib/server/amphora.ts are adapters over the ONE paged
// reader (plan 2026-12-16-f4-merge-main M1, R2-7): `GET /returns` by id and by
// order name, `GET /orders` by name (the stock-hold `#RSV-` read-back). Every
// page, each record validated, or a THROWN typed failure — never a partial
// list and never a missing link read as the end. The lifecycle's read-backs
// (F4 R3) look for one record, so a reader that stops early would turn a
// booked collection into a false "absent". Fixtures are synthetic and carry
// every field the read schemas require.

const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, request: http.request } };
});

import { Budget } from "@/lib/budget";
import {
  getAmphoraOrdersByNames,
  getAmphoraReturnsByIds,
  getAmphoraReturnsByOrderName,
  getAmphoraReturnsByOrderNames,
  getAmphoraTickets,
} from "@/lib/server/amphora";
import { AmphoraBudgetExhausted, AmphoraListingUnreadable, AmphoraReadFailed } from "@/lib/server/amphoraListing";

const BASE = "https://api.amphora.test/prod-integrations-api";
const RETURNS = `${BASE}/Shameless/returns`;
const ORDERS = `${BASE}/Shameless/orders`;

const ret = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  order_id: "SHP 13300000000001",
  external_id: "4b6f0a52-0000-4000-8000-000000000001",
  internal_status: "APROVED",
  name: "#313001",
  time: "2026-12-01T09:00:00",
  time_approved: null,
  time_received: null,
  time_processed: null,
  time_carrier_delivered: null,
  carrier: null,
  carrier_number: null,
  carrier_url: null,
  items: [{ sku: "1001", product_id: null, quantity: "1", quantity_received: "0" }],
  ...over,
});
const order = (id: string, name: string) => ({ id, name, internal_status: "PROCESSING_RESERVED_STOCK", unblock_time: "2027-01-07T10:00:00" });
const returnsPage = (records: unknown[], next: string | null) => ({ data: { return_orders: records, next_url: next } });
const ordersPage = (records: unknown[], next: string | null) => ({ data: { orders: records, next_url: next } });
const ctx = (budget = Budget.of(25_000)) => ({ caller: "parcel-refresh" as const, budget });

beforeEach(() => {
  http.request.mockReset();
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", BASE);
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /returns by id", () => {
  it("reads every page and returns every record; the ids go on the first request only, with the key", async () => {
    http.request
      .mockResolvedValueOnce(returnsPage([ret("RET 9")], `${RETURNS}?ids=RET%209,RET%2010&cursor=2`))
      .mockResolvedValueOnce(returnsPage([ret("RET 10")], "/Shameless/returns?ids=RET%209,RET%2010&cursor=3"))
      .mockResolvedValueOnce(returnsPage([], null));
    const read = await getAmphoraReturnsByIds(["RET 9", "RET 10"], ctx());
    expect(read.map((r) => r.id)).toEqual(["RET 9", "RET 10"]);
    expect(http.request.mock.calls.map(([c]) => [c.url, c.params])).toEqual([
      [RETURNS, { ids: "RET 9,RET 10" }],
      [`${RETURNS}?ids=RET%209,RET%2010&cursor=2`, undefined],
      [`${RETURNS}?ids=RET%209,RET%2010&cursor=3`, undefined],
    ]);
    for (const [c] of http.request.mock.calls) expect(c.headers["x-api-key"]).toBe("amphora-key");
  });

  it("a missing next_url on page 1 THROWS AmphoraListingUnreadable — never an answer without the record", async () => {
    http.request.mockResolvedValueOnce({ data: { return_orders: [] } });
    const error = await getAmphoraReturnsByIds(["RET 9"], ctx()).catch((e) => e);
    expect(error).toBeInstanceOf(AmphoraListingUnreadable);
    expect(error.failure).toMatchObject({ kind: "shape", page: 1, caller: "parcel-refresh", resource: "returns", paths: ["next_url"] });
  });

  it("an empty next_url, an unknown body or a record that fails the schema throws; so does a cursor that leaves the host or repeats", async () => {
    const cases: Array<[unknown, string]> = [
      [{ data: { return_orders: [ret("RET 9")], next_url: "" } }, "shape"],
      [{ data: { returns: [ret("RET 9")], next_url: null } }, "shape"],
      [returnsPage([ret("RET 9", { items: undefined })], null), "shape"],
      [returnsPage([ret("RET 9")], "https://elsewhere.test/returns?cursor=2"), "cursor"],
      [returnsPage([ret("RET 9")], RETURNS + "?ids=RET%209"), "cursor"],
    ];
    for (const [answer, kind] of cases) {
      http.request.mockReset();
      http.request.mockResolvedValueOnce(answer);
      const error = await getAmphoraReturnsByIds(["RET 9"], ctx()).catch((e) => e);
      expect(error).toBeInstanceOf(AmphoraListingUnreadable);
      expect(error.failure.kind).toBe(kind);
      expect(http.request).toHaveBeenCalledTimes(1); // the key never went anywhere else
    }
  });

  it("an exhausted budget throws AmphoraBudgetExhausted before any request — a distinct class from unreadable", async () => {
    const error = await getAmphoraReturnsByIds(["RET 9"], ctx(Budget.of(500))).catch((e) => e);
    expect(error).toBeInstanceOf(AmphoraBudgetExhausted);
    expect(error).toBeInstanceOf(AmphoraReadFailed);
    expect(error).not.toBeInstanceOf(AmphoraListingUnreadable);
    expect(error.failure).toMatchObject({ kind: "budget-exhausted", page: 1 });
    expect(http.request).not.toHaveBeenCalled();
  });

  it("the caller's deadline propagates: each request's timeout is what remains, at most 10 s", async () => {
    http.request.mockResolvedValueOnce(returnsPage([ret("RET 9")], null));
    await getAmphoraReturnsByIds(["RET 9"], ctx(Budget.of(4_000, () => 1_000)));
    expect(http.request.mock.calls[0][0]).toMatchObject({ timeout: 4_000, maxRedirects: 0 });
  });

  it("no ids: no request, an empty complete answer; a duplicate or more than 50 is a programming error", async () => {
    expect(await getAmphoraReturnsByIds([], ctx())).toEqual([]);
    await expect(getAmphoraReturnsByIds(["RET 1", "RET 1"], ctx())).rejects.toThrow(/duplicate/);
    await expect(getAmphoraReturnsByIds(Array.from({ length: 51 }, (_, i) => `RET ${i}`), ctx())).rejects.toThrow(/at most 50/);
    expect(http.request).not.toHaveBeenCalled();
  });
});

describe("GET /returns by order name", () => {
  it("one name and several names read every page with order_names", async () => {
    http.request
      .mockResolvedValueOnce(returnsPage([ret("RET 1")], `${RETURNS}?cursor=2`))
      .mockResolvedValueOnce(returnsPage([ret("RET 2")], null));
    expect((await getAmphoraReturnsByOrderName("#313001", ctx())).map((r) => r.id)).toEqual(["RET 1", "RET 2"]);
    expect(http.request.mock.calls[0][0].params).toEqual({ order_names: "#313001" });

    http.request.mockReset();
    http.request.mockResolvedValueOnce(returnsPage([ret("RET 3")], null));
    expect((await getAmphoraReturnsByOrderNames(["#1", "#2"], ctx())).map((r) => r.id)).toEqual(["RET 3"]);
    expect(http.request.mock.calls[0][0].params).toEqual({ order_names: "#1,#2" });
  });
});

describe("GET /orders by name (the #RSV- read-back)", () => {
  it("reads every page of /orders, validated as orders", async () => {
    http.request
      .mockResolvedValueOnce(ordersPage([order("API x-1", "#RSV-1")], `${ORDERS}?cursor=2`))
      .mockResolvedValueOnce(ordersPage([order("API x-2", "#RSV-2")], null));
    const read = await getAmphoraOrdersByNames(["#RSV-1", "#RSV-2"], { caller: "stock-hold-observe", budget: Budget.of(25_000) });
    expect(read.map((o) => [o.id, o.name, o.internal_status])).toEqual([
      ["API x-1", "#RSV-1", "PROCESSING_RESERVED_STOCK"],
      ["API x-2", "#RSV-2", "PROCESSING_RESERVED_STOCK"],
    ]);
    expect(http.request.mock.calls[0][0]).toMatchObject({ url: ORDERS, params: { order_names: "#RSV-1,#RSV-2" } });
  });

  it("a missing next_url or a missing `orders` array throws — never an empty list (the old pager read both as 'no order')", async () => {
    for (const data of [{ orders: [order("API x-1", "#RSV-1")] }, { next_url: null }]) {
      http.request.mockReset();
      http.request.mockResolvedValueOnce({ data });
      const error = await getAmphoraOrdersByNames(["#RSV-1"], { caller: "lifecycle-amphora-reserve", budget: Budget.of(25_000) }).catch((e) => e);
      expect(error).toBeInstanceOf(AmphoraListingUnreadable);
      expect(error.failure).toMatchObject({ kind: "shape", resource: "orders", caller: "lifecycle-amphora-reserve" });
    }
  });
});

describe("R1-A8: tickets/get — an empty list is proof of none, a malformed answer is unreadable", () => {
  it("a 2xx {tickets: []} is no tickets; {tickets: [object]} is returned as read", async () => {
    http.request.mockResolvedValueOnce({ data: { tickets: [] } });
    expect(await getAmphoraTickets("SHP 1")).toEqual([]);
    const t = { gap: "order SHP 1 web", scope: "order", entity_id: "SHP 1", is_closed: false };
    http.request.mockResolvedValueOnce({ data: { tickets: [t] } });
    expect(await getAmphoraTickets("SHP 1")).toEqual([t]);
  });

  it.each([
    ["no body", undefined],
    ["no tickets field", {}],
    ["tickets not a list", { tickets: "none" }],
    ["a non-object entry", { tickets: [null] }],
  ])("%s → throws (never read as 'no tickets', so no ticket is created on it)", async (_label, body) => {
    http.request.mockResolvedValueOnce({ data: body });
    await expect(getAmphoraTickets("SHP 1")).rejects.toThrow(/tickets\/get SHP 1: malformed answer/);
  });
});
