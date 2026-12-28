import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The ONE paged Amphora reader (plan 2026-12-14, R1–R9 and T "Reader"; plan
// 2026-12-16-f4-merge-main M1, R2-7, D7-A). Every page or nothing: a read is
// `ok: true` only when every page was read, every record validated and the
// cursor ended on an explicit `next_url: null`. A failure is one of two
// distinct classes: `budget-exhausted` (the caller's total deadline) or
// provider-unreadable (config, http, shape, cursor, inconsistent).
// Fixtures are synthetic, built from the field list of the captured pages
// (no customer data).

/** Amphora's configuration, stubbed per test and restored after it (vi.unstubAllEnvs). */
function stubAmphoraEnv() {
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", "https://api.amphora.test/prod-integrations-api");
}

const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, request: http.request } };
});

import { Budget } from "@/lib/budget";
import {
  AMPHORA_ORDERS,
  AMPHORA_RETURNS,
  AmphoraBudgetExhausted,
  AmphoraListingUnreadable,
  AmphoraReadFailed,
  describeListingFailure,
  isAmphoraInstant,
  readAmphoraListing,
  recordsOrThrow,
  type ListingQuery,
  type ReadOptions,
} from "@/lib/server/amphoraListing";

const BASE = "https://api.amphora.test/prod-integrations-api";
const LIST = `${BASE}/Shameless/returns`;
const NOW = 1_800_000_000_000;
const opts = (over: Partial<ReadOptions> = {}): ReadOptions => ({ caller: "parcel-refresh", budget: Budget.of(25_000), ...over });
const readAmphoraReturns = (query: ListingQuery, o: ReadOptions) => readAmphoraListing(AMPHORA_RETURNS, query, o);

/** A synthetic record with every field the captured pages carry. */
const rec = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  order_id: id.startsWith("SHP ") ? id : "SHP 1",
  external_id: null,
  internal_status: "PENDING",
  name: "#1",
  time: "2026-11-01T10:00:00+00:00",
  time_approved: null,
  time_travelling: null,
  time_carrier_delivered: null,
  time_received: null,
  time_processed: null,
  time_finished: null,
  time_cancelled: null,
  warehouse_id: "10",
  shop_name: "shop.test",
  exchange_order_id: null,
  price_reimbursed: null,
  currency: null,
  ecommerce_tags: [],
  customer_email: "c@example.test",
  customer_phone: "000",
  shipping_address: "Street 1",
  shipping_address2: null,
  shipping_address_city: "City",
  shipping_address_country_code: "FR",
  shipping_address_name: "Name",
  shipping_address_zip: "00000",
  carrier: null,
  carrier_number: null,
  carrier_url: null,
  carrier_instructions: { identificator: "x", category: "y" },
  return_remark: null,
  images: [],
  items: [{ sku: "1001", quantity: "1", quantity_received: "0", product_id: "p1", type: "t", batch_name: null, note: null, price_reimbursed: null, reason: "r" }],
  exchange_items: [],
  ...over,
});
const page = (records: unknown[], next: string | null) => ({ data: { return_orders: records, next_url: next } });
const urls = () => http.request.mock.calls.map(([c]) => c.url);

beforeEach(() => {
  http.request.mockReset();
  vi.restoreAllMocks();
  stubAmphoraEnv();
});
afterEach(() => vi.unstubAllEnvs());

describe("reader — pages", () => {
  it("reads two pages (absolute link) and three pages (path link); filters go on the first request only", async () => {
    http.request
      .mockResolvedValueOnce(page([rec("SHP 1")], `${LIST}?created_after=2026-11-25T17:39:24`))
      .mockResolvedValueOnce(page([rec("SHP 2")], null));
    const two = await readAmphoraReturns({ kind: "ids", ids: ["SHP 1", "SHP 2"] }, opts());
    expect(two).toMatchObject({ ok: true, pages: 2, rawCount: 2, duplicates: 0 });
    expect(http.request.mock.calls[0][0]).toMatchObject({ url: LIST, params: { ids: "SHP 1,SHP 2" }, maxRedirects: 0 });
    expect(http.request.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
    expect(http.request.mock.calls[0][0].timeout).toBeGreaterThan(0);
    expect(http.request.mock.calls[1][0].params).toBeUndefined();
    expect(urls()[1]).toBe(`${LIST}?created_after=2026-11-25T17:39:24`);

    http.request.mockReset();
    http.request
      .mockResolvedValueOnce(page([rec("SHP 1")], "/Shameless/returns?c=2"))
      .mockResolvedValueOnce(page([rec("SHP 2")], "/Shameless/returns?c=3"))
      .mockResolvedValueOnce(page([rec("SHP 3")], null));
    const three = await readAmphoraReturns({ kind: "names", names: ["#1", "#2"] }, opts());
    expect(three.ok && three.records.map((r) => r.id)).toEqual(["SHP 1", "SHP 2", "SHP 3"]);
    expect(three.ok && Object.fromEntries(three.pageOf)).toEqual({ "SHP 1": 1, "SHP 2": 2, "SHP 3": 3 });
    expect(http.request.mock.calls[0][0].params).toEqual({ order_names: "#1,#2" });
    expect(urls()).toEqual([LIST, `${LIST}?c=2`, `${LIST}?c=3`]);
    expect(http.request.mock.calls.slice(1).every(([c]) => c.params === undefined)).toBe(true);
  });

  it("all sends no filter; since sends created_after in UTC seconds", async () => {
    http.request.mockResolvedValueOnce(page([], null));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toMatchObject({ ok: true, records: [], pages: 1 });
    expect(http.request.mock.calls[0][0].params).toBeUndefined();
    http.request.mockResolvedValueOnce(page([], null));
    await readAmphoraReturns({ kind: "since", at: new Date("2026-11-01T10:20:30.456Z") }, opts());
    expect(http.request.mock.calls[1][0].params).toEqual({ created_after: "2026-11-01T10:20:30" });
  });

  const pageTwoFailures: Array<[string, () => void, string]> = [
    ["a missing link", () => http.request.mockResolvedValueOnce({ data: { return_orders: [rec("SHP 2")] } }), "shape"],
    ["an empty link", () => http.request.mockResolvedValueOnce({ data: { return_orders: [rec("SHP 2")], next_url: "" } }), "shape"],
    ["an HTTP 5xx", () => http.request.mockRejectedValueOnce(Object.assign(new Error("x"), { response: { status: 503, data: { boom: rec("SHP 9") } } })), "http"],
    ["a bad shape", () => http.request.mockResolvedValueOnce(page([{ id: "SHP 2" }], null)), "shape"],
    // Time remained: the provider was too slow — unreadable, not the budget's.
    ["a timeout with time left", () => http.request.mockRejectedValueOnce(Object.assign(new Error("timeout of 1ms exceeded"), { code: "ECONNABORTED" })), "http"],
    ["an abort with time left", () => http.request.mockRejectedValueOnce(Object.assign(new Error("canceled"), { code: "ERR_CANCELED", name: "CanceledError" })), "http"],
  ];
  it.each(pageTwoFailures)("%s on page 2 is ok:false with zero records", async (_, second, kind) => {
    http.request.mockResolvedValueOnce(page([rec("SHP 1")], `${LIST}?c=2`));
    second();
    const read = await readAmphoraReturns({ kind: "all" }, opts());
    expect(read).toEqual({ ok: false, failure: expect.objectContaining({ kind, page: 2, caller: "parcel-refresh", tenant: "Shameless", resource: "returns" }) });
    expect("records" in read).toBe(false);
  });

  it("a budget already too close refuses before any request; one that expires while the page is read refuses the page", async () => {
    expect(await readAmphoraReturns({ kind: "all" }, opts({ budget: Budget.of(500) }))).toMatchObject({
      ok: false,
      failure: { kind: "budget-exhausted", page: 1 },
    });
    expect(http.request).not.toHaveBeenCalled();

    let t = NOW;
    http.request.mockImplementationOnce(async () => {
      t += 30_000; // the page arrives after the deadline
      return page([rec("SHP 1")], null);
    });
    expect(await readAmphoraReturns({ kind: "all" }, opts({ budget: Budget.of(25_000, () => t) }))).toMatchObject({
      ok: false,
      failure: { kind: "budget-exhausted", page: 1 },
    });
  });

  it("a network failure without a status is http with status null and a sanitized code", async () => {
    http.request.mockRejectedValueOnce(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toMatchObject({
      ok: false,
      failure: { kind: "http", status: null, code: "ECONNRESET", path: "/prod-integrations-api/Shameless/returns" },
    });
    http.request.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "weird code; DROP" }));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toMatchObject({ ok: false, failure: { kind: "http", status: null, code: "UNKNOWN" } });
  });

  it("an HTTP failure's detail holds status and path, never the body", async () => {
    http.request.mockRejectedValueOnce(Object.assign(new Error("x"), { response: { status: 500, data: { return_orders: [rec("SHP 1")] } } }));
    const read = await readAmphoraReturns({ kind: "all" }, opts());
    expect(read.ok).toBe(false);
    expect(JSON.stringify(read)).not.toContain("Street 1");
    expect(read).toMatchObject({ failure: { kind: "http", status: 500, path: "/prod-integrations-api/Shameless/returns" } });
  });
});

describe("reader — the next-page link is refused unless it is the listing on our origin", () => {
  const refused: Array<[string, string]> = [
    ["another origin", "https://evil.test/prod-integrations-api/Shameless/returns?c=2"],
    ["http, not https", `http://api.amphora.test/prod-integrations-api/Shameless/returns?c=2`],
    ["a wrong tenant", `${BASE}/Other/returns?c=2`],
    ["a wrong path", `${BASE}/Shameless/orders?c=2`],
    ["a path link that drops the tenant", "/returns?c=2"],
    ["credentials", `https://user:pw@api.amphora.test/prod-integrations-api/Shameless/returns?c=2`],
    ["a hash", `${LIST}?c=2#frag`],
    ["an empty hash", `${LIST}?c=2#`],
    ["a relative link", "returns?c=2"],
    ["a protocol-relative link", "//evil.test/prod-integrations-api/Shameless/returns"],
  ];
  it.each(refused)("%s", async (_, next) => {
    http.request.mockResolvedValueOnce(page([rec("SHP 1")], next));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toMatchObject({ ok: false, failure: { kind: "cursor", page: 1 } });
    expect(http.request).toHaveBeenCalledTimes(1); // the key never went anywhere else
  });

  it("a link that repeats the first URL, filters included, is refused", async () => {
    http.request.mockResolvedValueOnce(page([rec("SHP 1")], `${LIST}?created_after=2026-11-01T10:20:30`));
    expect(await readAmphoraReturns({ kind: "since", at: new Date("2026-11-01T10:20:30Z") }, opts())).toMatchObject({
      ok: false,
      failure: { kind: "cursor", detail: expect.stringMatching(/repeats/) },
    });
    http.request.mockReset();
    http.request.mockResolvedValueOnce(page([rec("SHP 1")], `${LIST}?ids=SHP%201,SHP%202`));
    expect(await readAmphoraReturns({ kind: "ids", ids: ["SHP 1", "SHP 2"] }, opts())).toMatchObject({ ok: false, failure: { kind: "cursor" } });
  });

  it("a link that repeats a later page is refused", async () => {
    http.request
      .mockResolvedValueOnce(page([rec("SHP 1")], `${LIST}?c=2`))
      .mockResolvedValueOnce(page([rec("SHP 2")], `${LIST}?c=2`));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toMatchObject({ ok: false, failure: { kind: "cursor", page: 2 } });
  });

  it("a redirect is not followed: the transport is told maxRedirects 0, and a 3xx is an http failure", async () => {
    http.request.mockRejectedValueOnce(Object.assign(new Error("Request failed with status code 302"), { response: { status: 302, data: "" } }));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toMatchObject({ ok: false, failure: { kind: "http", status: 302 } });
    expect(http.request.mock.calls[0][0].maxRedirects).toBe(0);
  });

  it("the configured base must itself be https", async () => {
    const read = await readAmphoraReturns({ kind: "all" }, opts({ config: { base: "http://api.amphora.test/x", tenant: "Shameless", apiKey: "k", shopName: "s" } }));
    expect(read).toMatchObject({ ok: false, failure: { kind: "config" } });
    expect(http.request).not.toHaveBeenCalled();
  });

  it("missing keys are a config failure and nothing is sent", async () => {
    vi.stubEnv("AMPHORA_API_KEY", undefined);
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toMatchObject({ ok: false, failure: { kind: "config", tenant: null } });
    expect(http.request).not.toHaveBeenCalled();
  });

  it("a passed config is used, frozen, for the whole traversal", async () => {
    http.request
      .mockResolvedValueOnce(page([rec("SHP 1")], "https://other.test/base/T/returns?c=2"))
      .mockResolvedValueOnce(page([], null));
    const read = await readAmphoraReturns({ kind: "all" }, opts({ config: { base: "https://other.test/base", tenant: "T", apiKey: "script-key", shopName: "s" } }));
    expect(read.ok).toBe(true);
    expect(urls()).toEqual(["https://other.test/base/T/returns", "https://other.test/base/T/returns?c=2"]);
    expect(http.request.mock.calls.every(([c]) => c.headers["x-api-key"] === "script-key")).toBe(true);
  });
});

describe("reader — duplicates (R7)", () => {
  it("an identical copy collapses, even with its JSON keys in another order (the cursor's inclusive boundary)", async () => {
    const a = rec("SHP 13598211932486", { internal_status: "RECEIVED" });
    const reordered = Object.fromEntries(Object.entries(a).reverse());
    http.request
      .mockResolvedValueOnce(page([rec("SHP 1"), a], `${LIST}?c=2`))
      .mockResolvedValueOnce(page([reordered, rec("SHP 3")], null));
    const read = await readAmphoraReturns({ kind: "all" }, opts());
    expect(read).toMatchObject({ ok: true, rawCount: 4, duplicates: 1 });
    expect(read.ok && read.records.map((r) => r.id)).toEqual(["SHP 1", "SHP 13598211932486", "SHP 3"]);
  });

  const differing: Array<[string, Record<string, unknown>, string]> = [
    ["status", { internal_status: "RECEIVED" }, "internal_status"],
    ["a count", { items: [{ ...rec("x").items[0], quantity_received: "1" }] }, "items.0.quantity_received"],
    ["a stamp", { time_received: "2026-11-02T10:00:00" }, "time_received"],
    ["a binding", { external_id: "1" }, "external_id"],
    ["a nested unknown field", { carrier_instructions: { identificator: "x", category: "z" } }, "carrier_instructions.category"],
  ];
  it.each(differing)("a copy with a differing %s fails the read, naming the id, both pages and the path — no body", async (_, change, path) => {
    http.request
      .mockResolvedValueOnce(page([rec("SHP 7")], `${LIST}?c=2`))
      .mockResolvedValueOnce(page([rec("SHP 7", change)], null));
    const read = await readAmphoraReturns({ kind: "all" }, opts());
    expect(read).toEqual({
      ok: false,
      failure: expect.objectContaining({ kind: "inconsistent", recordId: "SHP 7", pages: [1, 2], paths: [path] }),
    });
    expect(JSON.stringify(read)).not.toMatch(/Street 1|c@example/);
  });

  it("an inconsistency inside one page fails the read", async () => {
    http.request.mockResolvedValueOnce(page([rec("SHP 7"), rec("SHP 7", { internal_status: "FINISHED" })], null));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toMatchObject({ ok: false, failure: { kind: "inconsistent", pages: [1, 1] } });
  });
});

describe("reader — records (R6)", () => {
  const bad: Array<[string, unknown]> = [
    ["an id with surrounding whitespace", rec(" SHP 1")],
    ["an order_id with trailing whitespace", rec("RET 1", { order_id: "SHP 1 " })],
    ["a padded external_id", rec("RET 1", { external_id: "1 " })],
    ["a blank internal_status", rec("RET 1", { internal_status: " " })],
    ["an invalid stamp", rec("RET 1", { time_received: "2026-11-31T10:00:00" })],
    ["a stamp in another form", rec("RET 1", { time_processed: "17/10/2026 09:00" })],
    ["a missing count", rec("RET 1", { items: [{ sku: "1", quantity: "1" }] })],
    ["a negative count", rec("RET 1", { items: [{ sku: "1", quantity: -1, quantity_received: 0 }] })],
    ["an unsafe digit string", rec("RET 1", { items: [{ sku: "1", quantity: "9999999999999999", quantity_received: "0" }] })],
    ["a non-digit count", rec("RET 1", { items: [{ sku: "1", quantity: "1", quantity_received: "n/a" }] })],
    ["a missing items", (() => { const r: any = rec("RET 1"); delete r.items; return r; })()],
    ["a missing order_id", (() => { const r: any = rec("RET 1"); delete r.order_id; return r; })()],
  ];
  it.each(bad)("%s fails the read, with zod paths only", async (_, record) => {
    http.request.mockResolvedValueOnce(page([rec("SHP 1"), record], null));
    const read = await readAmphoraReturns({ kind: "all" }, opts());
    expect(read).toMatchObject({ ok: false, failure: { kind: "shape", page: 1 } });
    if (!read.ok && read.failure.kind === "shape") {
      expect(read.failure.paths.length).toBeGreaterThan(0);
      expect(read.failure.paths.every((p) => p.startsWith("return_orders.1"))).toBe(true);
    }
    expect(JSON.stringify(read)).not.toContain("Street 1");
  });

  it('"0" and 0 counts survive, kept distinct as sent; unknown fields survive at every level', async () => {
    const r = rec("RET 1", {
      items: [
        { sku: "1", product_id: null, quantity: "1", quantity_received: "0", extra: { nested: [1] } },
        { sku: "2", product_id: null, quantity: 1, quantity_received: 0 },
      ],
      surprise: { deep: { deeper: true } },
    });
    http.request.mockResolvedValueOnce(page([r], null));
    const read = await readAmphoraReturns({ kind: "all" }, opts());
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.records[0].items[0].quantity_received).toBe("0");
    expect(read.records[0].items[1].quantity_received).toBe(0);
    expect(read.records[0].items[0].extra).toEqual({ nested: [1] });
    expect(read.records[0].surprise).toEqual({ deep: { deeper: true } });
    expect(read.records[0].carrier_instructions).toEqual({ identificator: "x", category: "y" });
  });

  it("every stamp form seen in the captures is accepted; other time* fields pass through raw", async () => {
    const r = rec("RET 1", {
      time: "2026-07-28T15:16:32.009000+00:00",
      time_approved: "2025-04-15T09:24",
      time_received: "2026-10-17T09:00:00",
      time_processed: "2026-10-17T09:05:00Z",
      time_carrier_delivered: "2026-10-16T18:00:00-05:00",
      time_travelling: "whatever Amphora sends",
    });
    http.request.mockResolvedValueOnce(page([r], null));
    const read = await readAmphoraReturns({ kind: "all" }, opts());
    expect(read.ok && read.records[0].time_travelling).toBe("whatever Amphora sends");
    for (const s of ["2025-04-15T09:24", "2026-07-28T15:16:32.009000+00:00", "2026-07-28T15:16:32.1Z", "2024-02-29T00:00:00"]) {
      expect(isAmphoraInstant(s)).toBe(true);
    }
    for (const s of ["2025-02-29T00:00:00", "2026-13-01T00:00:00", "2026-01-01T24:00:00", "2026-01-01T10:00:00.1234567", "2026-01-01 10:00:00", "2026-01-01T10:00:00+0100"]) {
      expect(isAmphoraInstant(s)).toBe(false);
    }
  });

  it("the #313168 shape: an SHP shadow on page 1 and its RET on page 2 both survive", async () => {
    const order = "13300000000001";
    http.request
      .mockResolvedValueOnce(page([rec(`SHP ${order}`, { order_id: `SHP ${order}` })], `${LIST}?c=2`))
      .mockResolvedValueOnce(page([rec("RET 179000000000000009", { order_id: `SHP ${order}`, external_id: order })], null));
    const read = await readAmphoraReturns({ kind: "all" }, opts());
    expect(read.ok && read.records.map((r) => r.id)).toEqual([`SHP ${order}`, "RET 179000000000000009"]);
  });
});

describe("reader — filters (R1)", () => {
  it("an empty list is a complete empty read with no HTTP call", async () => {
    const empty = { ok: true, records: [], pages: 0, rawCount: 0, duplicates: 0 };
    expect(await readAmphoraReturns({ kind: "ids", ids: [] }, opts())).toMatchObject(empty);
    expect(await readAmphoraReturns({ kind: "names", names: [] }, opts())).toMatchObject(empty);
    expect(http.request).not.toHaveBeenCalled();
  });

  const thrown: Array<[string, ListingQuery]> = [
    ["an invalid Date", { kind: "since", at: new Date("nope") }],
    ["a mixed filter", { kind: "ids", ids: ["SHP 1"], names: ["#1"] } as any],
    ["an unknown kind", { kind: "everything" } as any],
    ["a duplicate value", { kind: "ids", ids: ["SHP 1", "SHP 1"] }],
    ["a blank value", { kind: "names", names: [" "] }],
    ["a whitespace-padded value", { kind: "names", names: ["#1 "] }],
    ["a value with a comma", { kind: "ids", ids: ["SHP 1,SHP 2"] }],
    ["more than 50 values", { kind: "ids", ids: Array.from({ length: 51 }, (_, i) => `SHP ${i}`) }],
  ];
  it.each(thrown)("%s throws (a programming error) and sends nothing", async (_, query) => {
    await expect(readAmphoraReturns(query, opts())).rejects.toThrow(/readAmphoraListing/);
    expect(http.request).not.toHaveBeenCalled();
  });

  it("exactly 50 values are sent", async () => {
    http.request.mockResolvedValueOnce(page([], null));
    const ids = Array.from({ length: 50 }, (_, i) => `SHP ${i}`);
    expect(await readAmphoraReturns({ kind: "ids", ids }, opts())).toMatchObject({ ok: true });
  });
});

// ── Review F8 (Codex 2026-12-14): required-nullable keys, the approved id
// grammar, raw-copy dedupe; test gap 2: a deadline that expires DURING parsing.

describe("reader — required-nullable keys (R6)", () => {
  const recordKeys = ["name", "time", "time_approved", "time_received", "time_processed", "time_carrier_delivered", "carrier", "carrier_number", "carrier_url"];
  it.each(recordKeys)("a record without the key %s is a shape failure; with it null, it reads", async (key) => {
    const missing: Record<string, unknown> = rec("RET 1");
    delete missing[key];
    http.request.mockResolvedValueOnce(page([missing], null));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toEqual({
      ok: false,
      failure: expect.objectContaining({ kind: "shape", paths: [`return_orders.0.${key}`] }),
    });
    http.request.mockResolvedValueOnce(page([rec("RET 1", { [key]: null })], null));
    expect((await readAmphoraReturns({ kind: "all" }, opts())).ok).toBe(true);
  });

  it.each(["sku", "product_id"])("an item without the key %s is a shape failure", async (key) => {
    const item: Record<string, unknown> = { sku: "1", product_id: "p1", quantity: "1", quantity_received: "1" };
    delete item[key];
    http.request.mockResolvedValueOnce(page([rec("RET 1", { items: [item] })], null));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toEqual({
      ok: false,
      failure: expect.objectContaining({ kind: "shape", paths: [`return_orders.0.items.0.${key}`] }),
    });
  });

  it.each([["a line feed", "RET 1\n2"], ["a carriage return", "RET 1\r2"], ["a line separator", "RET 1 2"]])(
    "an id with %s inside is a shape failure (the approved /^\\S(.*\\S)?$/)",
    async (_, id) => {
      http.request.mockResolvedValueOnce(page([rec(id)], null));
      expect(await readAmphoraReturns({ kind: "all" }, opts())).toEqual({
        ok: false,
        failure: expect.objectContaining({ kind: "shape", paths: ["return_orders.0.id"] }),
      });
    }
  );
});

describe("reader — dedupe on the raw record (R7)", () => {
  // JSON.parse makes `__proto__` an own data key, as axios does for a body.
  const withProto = (value: unknown) => JSON.parse(JSON.stringify({ ...rec("RET 1") }).replace(/^\{/, `{"__proto__":${JSON.stringify(value)},`));

  it("two copies that differ only in an own __proto__ key are inconsistent, never collapsed", async () => {
    http.request.mockResolvedValueOnce(page([withProto({ a: 1 }), withProto({ a: 2 })], null));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toEqual({
      ok: false,
      failure: expect.objectContaining({ kind: "inconsistent", recordId: "RET 1", paths: ["__proto__.a"] }),
    });
  });

  it("the record returned is the raw one, every own key included", async () => {
    http.request.mockResolvedValueOnce(page([withProto({ a: 1 })], null));
    const read = await readAmphoraReturns({ kind: "all" }, opts());
    expect(read.ok && Object.prototype.hasOwnProperty.call(read.records[0], "__proto__")).toBe(true);
  });
});

describe("reader — deadline during parsing (R4)", () => {
  it("a clock that passes the deadline while the page's records are validated refuses the page", async () => {
    let t = NOW;
    const slow = rec("RET 1");
    // Validating this record takes the run past its deadline: the request
    // itself returned in time.
    Object.defineProperty(slow, "internal_status", {
      enumerable: true,
      get() {
        t = NOW + 30_000;
        return "PENDING";
      },
    });
    http.request.mockResolvedValueOnce(page([slow], null));
    expect(await readAmphoraReturns({ kind: "all" }, opts({ budget: Budget.of(25_000, () => t) }))).toMatchObject({
      ok: false,
      failure: { kind: "budget-exhausted", page: 1 },
    });
  });
});

// ── Plan 2026-12-16-f4-merge-main R2-7 / D7-A: the caller's total deadline,
// the two failure classes, the per-resource contract and the caller identity.

describe("reader — the caller's TOTAL deadline (R2-7)", () => {
  it("each request's timeout is derived from what remains of the total, at most one call's share (10 s)", async () => {
    let t = NOW;
    const budget = Budget.of(14_000, () => t);
    http.request
      .mockImplementationOnce(async () => {
        t += 6_000; // page 1 took 6 s of the 14
        return page([rec("SHP 1")], `${LIST}?c=2`);
      })
      .mockResolvedValueOnce(page([rec("SHP 2")], null));
    const read = await readAmphoraReturns({ kind: "all" }, opts({ budget }));
    expect(read).toMatchObject({ ok: true, pages: 2 });
    // Page 1: min(14 s left, 10 s). Page 2: the 8 s that remain.
    expect(http.request.mock.calls.map(([c]) => c.timeout)).toEqual([10_000, 8_000]);
    expect(http.request.mock.calls.every(([c]) => c.signal instanceof AbortSignal)).toBe(true);
  });

  it("the budget is spent across pages: a later page that would start with under 1 s left is budget-exhausted, with zero records", async () => {
    let t = NOW;
    http.request.mockImplementationOnce(async () => {
      t += 24_500;
      return page([rec("SHP 1")], `${LIST}?c=2`);
    });
    const read = await readAmphoraReturns({ kind: "all" }, opts({ budget: Budget.of(25_000, () => t) }));
    expect(read).toEqual({ ok: false, failure: expect.objectContaining({ kind: "budget-exhausted", page: 2 }) });
    expect(http.request).toHaveBeenCalledTimes(1);
  });
});

describe("reader — budget-exhausted and provider-unreadable are distinct (R2-7)", () => {
  it("a timeout that ran into the caller's deadline is budget-exhausted; the same timeout with time left is the provider's (http)", async () => {
    let t = NOW;
    // 8 s left: the request's timeout IS the caller's deadline (under the 10 s call cap), and it ran into it.
    http.request.mockImplementationOnce(async () => {
      t += 8_000;
      throw Object.assign(new Error("timeout of 8000ms exceeded"), { code: "ECONNABORTED" });
    });
    expect(await readAmphoraReturns({ kind: "all" }, opts({ budget: Budget.of(8_000, () => t) }))).toEqual({
      ok: false,
      failure: expect.objectContaining({ kind: "budget-exhausted", page: 1 }),
    });

    // Time left beyond the 10 s cap: the cap set the timeout, so a time-out is the provider's — even if
    // the clock has since moved close to the deadline (D8-A: decided by which limit set it, not by what is left).
    let u = NOW;
    http.request.mockImplementationOnce(async () => {
      u += 10_000;
      throw Object.assign(new Error("timeout of 10000ms exceeded"), { code: "ECONNABORTED" });
    });
    expect(await readAmphoraReturns({ kind: "all" }, opts({ budget: Budget.of(10_500, () => u) }))).toEqual({
      ok: false,
      failure: expect.objectContaining({ kind: "http", status: null, code: "ECONNABORTED", detail: expect.stringMatching(/no answer within/) }),
    });
  });

  it("recordsOrThrow throws one class per failure class, both AmphoraReadFailed, each carrying its typed failure", async () => {
    expect(() => recordsOrThrow(fail("budget-exhausted"))).toThrow(AmphoraBudgetExhausted);
    expect(() => recordsOrThrow(fail("shape"))).toThrow(AmphoraListingUnreadable);
    for (const kind of ["budget-exhausted", "config", "http", "shape", "cursor", "inconsistent"] as const) {
      let caught: unknown;
      try {
        recordsOrThrow(fail(kind));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AmphoraReadFailed);
      expect((caught as AmphoraReadFailed).failure.kind).toBe(kind);
      expect(caught instanceof AmphoraBudgetExhausted).toBe(kind === "budget-exhausted");
    }
    expect(recordsOrThrow({ ok: true, records: [1], pages: 1, rawCount: 1, duplicates: 0, pageOf: new Map() })).toEqual([1]);
  });
});

/** A failed read of one kind (only the fields the classes read). */
const fail = (kind: string) =>
  ({ ok: false, failure: { kind, page: 1, detail: "d", tenant: "Shameless", caller: "parcel-refresh", resource: "returns", status: null, code: null, path: "/x", paths: [], recordId: "x", pages: [1, 1] } }) as any;

describe("reader — the /orders resource (M1: the #RSV- read-back)", () => {
  const ORDERS = `${BASE}/Shameless/orders`;
  const order = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    name: "#RSV-1",
    internal_status: "PROCESSING_RESERVED_STOCK",
    warehouse_id: "10",
    time: "2026-12-07T10:00:00",
    price: 0,
    currency: "EUR",
    unblock_time: "2027-01-07T10:00:00",
    ...over,
  });
  const ordersPage = (records: unknown[], next: string | null) => ({ data: { orders: records, next_url: next } });
  const readOrders = (query: ListingQuery, o: ReadOptions = opts({ caller: "stock-hold-observe" })) => readAmphoraListing(AMPHORA_ORDERS, query, o);

  it("reads every page of /orders by name; the filter goes on the first request only; records keep every field", async () => {
    http.request
      .mockResolvedValueOnce(ordersPage([order("API a-1")], `${ORDERS}?order_names=%23RSV-1&c=2`))
      .mockResolvedValueOnce(ordersPage([order("API a-2", { name: "#RSV-2" })], null));
    const read = await readOrders({ kind: "names", names: ["#RSV-1", "#RSV-2"] });
    expect(read).toMatchObject({ ok: true, pages: 2, rawCount: 2 });
    expect(read.ok && read.records.map((r) => [r.id, r.name, r.unblock_time])).toEqual([
      ["API a-1", "#RSV-1", "2027-01-07T10:00:00"],
      ["API a-2", "#RSV-2", "2027-01-07T10:00:00"],
    ]);
    expect(http.request.mock.calls[0][0]).toMatchObject({ url: ORDERS, params: { order_names: "#RSV-1,#RSV-2" }, maxRedirects: 0 });
    expect(http.request.mock.calls[1][0].params).toBeUndefined();
  });

  it("a missing next_url, a returns-shaped page or a record without its status is unreadable (shape), never an empty answer", async () => {
    http.request.mockResolvedValueOnce({ data: { orders: [order("API a-1")] } });
    expect(await readOrders({ kind: "names", names: ["#RSV-1"] })).toMatchObject({ ok: false, failure: { kind: "shape", resource: "orders" } });
    http.request.mockResolvedValueOnce(page([rec("SHP 1")], null));
    expect(await readOrders({ kind: "names", names: ["#RSV-1"] })).toMatchObject({ ok: false, failure: { kind: "shape", paths: ["orders"] } });
    const noStatus: Record<string, unknown> = order("API a-1");
    delete noStatus.internal_status;
    http.request.mockResolvedValueOnce(ordersPage([noStatus], null));
    expect(await readOrders({ kind: "names", names: ["#RSV-1"] })).toMatchObject({
      ok: false,
      failure: { kind: "shape", paths: ["orders.0.internal_status"] },
    });
  });

  it("a nullable name reads; two different records with one id are inconsistent (identity is unique)", async () => {
    http.request.mockResolvedValueOnce(ordersPage([order("API a-1", { name: null })], null));
    expect((await readOrders({ kind: "names", names: ["#RSV-1"] })).ok).toBe(true);
    http.request.mockResolvedValueOnce(ordersPage([order("API a-1"), order("API a-1", { internal_status: "CANCELLED" })], null));
    expect(await readOrders({ kind: "names", names: ["#RSV-1"] })).toMatchObject({
      ok: false,
      failure: { kind: "inconsistent", recordId: "API a-1", paths: ["internal_status"] },
    });
  });

  it("a next_url to another resource is not this listing's next page (cursor), and the key goes nowhere", async () => {
    http.request.mockResolvedValueOnce(ordersPage([order("API a-1")], `${LIST}?c=2`));
    expect(await readOrders({ kind: "names", names: ["#RSV-1"] })).toMatchObject({
      ok: false,
      failure: { kind: "cursor", resource: "orders", detail: expect.stringMatching(/\/Shameless\/orders/) },
    });
    expect(http.request).toHaveBeenCalledTimes(1);
    http.request.mockReset();
    http.request.mockResolvedValueOnce(page([rec("SHP 1")], `${ORDERS}?c=2`));
    expect(await readAmphoraReturns({ kind: "all" }, opts())).toMatchObject({ ok: false, failure: { kind: "cursor", resource: "returns" } });
  });

  it("an all query on /orders is not a filter this resource takes: a programming error, nothing sent", async () => {
    await expect(readOrders({ kind: "all" })).rejects.toThrow(/\/orders takes no/);
    expect(http.request).not.toHaveBeenCalled();
  });

  it("since and ids are /orders filters (pickup discovery and its reread), each on the first request only", async () => {
    http.request.mockResolvedValueOnce(ordersPage([order("API a-1")], null));
    expect((await readOrders({ kind: "since", at: new Date("2026-12-01T00:00:00Z") }, opts({ caller: "pickup-discovery" }))).ok).toBe(true);
    expect(http.request.mock.calls[0][0].params).toEqual({ created_after: "2026-12-01T00:00:00" });
    http.request.mockResolvedValueOnce(ordersPage([order("API a-1")], null));
    expect((await readOrders({ kind: "ids", ids: ["API a-1", "SHP 2"] }, opts({ caller: "pickup-reread" }))).ok).toBe(true);
    expect(http.request.mock.calls[1][0].params).toEqual({ ids: "API a-1,SHP 2" });
  });

  it("pickup's outbound facts are validated when sent: an Amphora instant or null, a string or null; an absent key reads", async () => {
    http.request.mockResolvedValueOnce(ordersPage([order("API a-1", { time_shipping: "2026-12-19T10:00:00", carrier: "GLS", carrier_number: "1", carrier_url: null })], null));
    expect((await readOrders({ kind: "names", names: ["#RSV-1"] })).ok).toBe(true);
    for (const [field, bad] of [["time", "soon"], ["time_shipping", "2026-13-01T00:00:00"], ["carrier", 7], ["carrier_url", false]] as const) {
      http.request.mockResolvedValueOnce(ordersPage([order("API a-1", { [field]: bad })], null));
      expect(await readOrders({ kind: "names", names: ["#RSV-1"] })).toMatchObject({
        ok: false,
        failure: { kind: "shape", paths: [`orders.0.${field}`] },
      });
    }
  });
});

describe("reader — caller identity (D7-A)", () => {
  it("every failure names its caller, resource and tenant; the description says which listing failed", async () => {
    http.request.mockRejectedValueOnce(Object.assign(new Error("x"), { response: { status: 503 } }));
    const read = await readAmphoraListing(AMPHORA_ORDERS, { kind: "names", names: ["#RSV-9"] }, opts({ caller: "lifecycle-amphora-reserve" }));
    expect(read).toEqual({
      ok: false,
      failure: expect.objectContaining({ caller: "lifecycle-amphora-reserve", resource: "orders", tenant: "Shameless", kind: "http", status: 503 }),
    });
    expect(!read.ok && describeListingFailure(read.failure)).toBe(
      "GET /orders page 1: http 503 on /prod-integrations-api/Shameless/orders [lifecycle-amphora-reserve, tenant Shameless]"
    );
  });
});
