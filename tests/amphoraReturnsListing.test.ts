import { beforeEach, describe, expect, it, vi } from "vitest";

// The authoritative Amphora absence read (cancel-stray plan REV 3): every page
// of GET /returns since a stated instant, each record's shape validated, and
// the records bound to ONE order picked by stable ids — Amphora's `order_id`
// ("SHP <shopify order id>"), our `external_id` (the order id), or a record
// whose own id is "SHP <id>". Anything short of a complete, validated read is
// `ok: false`; it never turns into "no records".
//
// Since plan 2026-12-14 (C2) it is an adapter over the complete reader
// (lib/server/amphoraListing.ts, tests/amphoraListing.test.ts) with this
// result contract unchanged: a record that fails the reader's schema refuses.
//
// Not the name-filtered helper (`getAmphoraReturnsByOrderName`): names are not
// ids, `order_names` lags behind writes (#313313), and that helper turns an
// unknown body into [].

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
process.env.AMPHORA_COMPANY_API_URL = "https://api.amphora.test/prod-integrations-api";

const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, request: http.request } };
});

import { amphoraReturnsBoundTo, nextAmphoraPage, readAmphoraReturnsSince } from "@/lib/server/amphoraListing";

const BASE = "https://api.amphora.test/prod-integrations-api";
const ORDER = "13586298732870";
const rec = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  order_id: id,
  external_id: null,
  internal_status: "PENDING",
  name: "#999",
  time: null,
  time_approved: null,
  time_received: null,
  time_processed: null,
  time_carrier_delivered: null,
  carrier: null,
  carrier_number: null,
  carrier_url: null,
  items: [],
  ...over,
});
const page = (records: unknown[], next?: string | null) => ({
  data: next === undefined ? { return_orders: records } : { return_orders: records, next_url: next },
});
const SINCE = new Date("2026-11-01T10:20:30.456Z");

describe("readAmphoraReturnsSince", () => {
  beforeEach(() => http.request.mockReset());

  it("zero records: a complete read that is empty (the only absence)", async () => {
    http.request.mockResolvedValueOnce(page([], null));
    const read = await readAmphoraReturnsSince(SINCE);
    expect(read).toEqual({ ok: true, records: [], pages: 1, createdAfter: "2026-11-01T10:20:30" });
    const [call] = http.request.mock.calls[0];
    expect(call).toMatchObject({ method: "GET", url: `${BASE}/Shameless/returns`, params: { created_after: "2026-11-01T10:20:30" } });
    expect(call.headers["x-api-key"]).toBe("amphora-key");
    expect(amphoraReturnsBoundTo(read.ok ? read.records : [], ORDER)).toEqual([]);
  });

  it("follows every page (absolute and base-relative next_url) and finds a record bound on page two", async () => {
    http.request
      .mockResolvedValueOnce(page([rec("SHP 1"), rec("RET 2", { order_id: "SHP 1", external_id: "1" })], `${BASE}/Shameless/returns?cursor=2`))
      .mockResolvedValueOnce(page([rec("RET 3", { order_id: `SHP ${ORDER}`, external_id: ORDER })], "/Shameless/returns?cursor=3"))
      .mockResolvedValueOnce(page([rec("CHN 4", { order_id: "SHP 7", external_id: "manual-7" })], null));
    const read = await readAmphoraReturnsSince(SINCE);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.pages).toBe(3);
    expect(read.records.map((r) => r.id)).toEqual(["SHP 1", "RET 2", "RET 3", "CHN 4"]);
    expect(http.request.mock.calls.map(([c]) => c.url)).toEqual([
      `${BASE}/Shameless/returns`,
      `${BASE}/Shameless/returns?cursor=2`,
      `${BASE}/Shameless/returns?cursor=3`,
    ]);
    expect(amphoraReturnsBoundTo(read.records, ORDER).map((r) => r.id)).toEqual(["RET 3"]);
  });

  it("binding is by stable ids only: Amphora's order_id, our external_id, or an SHP id — never the name", () => {
    const records = [
      rec(`SHP ${ORDER}`), // Amphora's own Shopify-channel record (external_id null)
      rec("RET 1", { order_id: `SHP ${ORDER}` }),
      rec("RET 2", { order_id: "SHP 5", external_id: ORDER }),
      rec("RET 3", { order_id: "SHP 5", external_id: "5", name: "#313313" }),
      rec(`SHP ${ORDER}9`), // a different order whose id merely starts the same
    ];
    expect(amphoraReturnsBoundTo(records, ORDER).map((r) => r.id)).toEqual([`SHP ${ORDER}`, "RET 1", "RET 2"]);
  });

  it("an HTTP error on any page is unreadable, never absence", async () => {
    http.request.mockRejectedValueOnce(Object.assign(new Error("Request failed with status code 500"), { response: { status: 500 } }));
    expect(await readAmphoraReturnsSince(SINCE)).toMatchObject({ ok: false, reason: expect.stringMatching(/500/) });

    http.request.mockReset();
    http.request
      .mockResolvedValueOnce(page([rec("SHP 1")], `${BASE}/Shameless/returns?cursor=2`))
      .mockRejectedValueOnce(new Error("socket hang up"));
    expect(await readAmphoraReturnsSince(SINCE)).toMatchObject({ ok: false, reason: expect.stringMatching(/page 2: http no status/) });
  });

  it("completion is ONLY an explicit next_url: null — a missing or empty next_url is unreadable, on any page", async () => {
    for (const last of [{ return_orders: [] }, { return_orders: [], next_url: "" }]) {
      http.request.mockReset();
      http.request.mockResolvedValueOnce({ data: last });
      expect(await readAmphoraReturnsSince(SINCE)).toMatchObject({ ok: false, reason: expect.stringMatching(/next_url/) });

      http.request.mockReset();
      http.request.mockResolvedValueOnce(page([rec("SHP 1")], `${BASE}/Shameless/returns?cursor=2`)).mockResolvedValueOnce({ data: last });
      expect(await readAmphoraReturnsSince(SINCE)).toMatchObject({ ok: false, reason: expect.stringMatching(/page 2.*next_url/) });
    }
  });

  it("an unknown shape is unreadable: no return_orders, a record without order_id, a non-string next_url", async () => {
    for (const body of [
      { returns: [rec("SHP 1")], next_url: null }, // the old helper's fallback key: not the spec's
      {},
      { return_orders: [{ id: "RET 1", external_id: null, internal_status: "PENDING" }], next_url: null },
      { return_orders: [rec("")], next_url: null },
      { return_orders: [rec("SHP 1", { external_id: 5 })], next_url: null },
      { return_orders: [rec("SHP 1")], next_url: 42 },
      "<html>gateway</html>",
    ]) {
      http.request.mockReset();
      http.request.mockResolvedValueOnce({ data: body });
      expect(await readAmphoraReturnsSince(SINCE)).toMatchObject({ ok: false, reason: expect.any(String) });
    }
  });

  it("incomplete pagination is unreadable: a repeated cursor, another host, an unknown next_url shape", async () => {
    const again = `${BASE}/Shameless/returns?cursor=2`;
    http.request.mockResolvedValueOnce(page([rec("SHP 1")], again)).mockResolvedValueOnce(page([rec("SHP 2")], again));
    expect(await readAmphoraReturnsSince(SINCE)).toMatchObject({ ok: false, reason: expect.stringMatching(/cursor: next_url repeats/) });

    http.request.mockReset();
    http.request.mockResolvedValueOnce(page([rec("SHP 1")], "https://elsewhere.test/returns?cursor=2"));
    expect(await readAmphoraReturnsSince(SINCE)).toMatchObject({ ok: false, reason: expect.stringMatching(/leaves/) });
    expect(http.request).toHaveBeenCalledTimes(1); // the key never went to the other host

    http.request.mockReset();
    http.request.mockResolvedValueOnce(page([rec("SHP 1")], "returns?cursor=2"));
    expect(await readAmphoraReturnsSince(SINCE)).toMatchObject({ ok: false, reason: expect.stringMatching(/cursor: next_url is neither/) });
  });

  it("no Amphora keys in this environment is unreadable, and nothing is sent", async () => {
    const saved = process.env.AMPHORA_API_KEY;
    delete process.env.AMPHORA_API_KEY;
    try {
      expect(await readAmphoraReturnsSince(SINCE)).toMatchObject({ ok: false });
      expect(http.request).not.toHaveBeenCalled();
    } finally {
      process.env.AMPHORA_API_KEY = saved;
    }
  });

  it("nextAmphoraPage: a path resolves under the base, an https URL at the listing path is kept, anything else is refused", () => {
    const cfg = { base: BASE, tenant: "Shameless" };
    expect(nextAmphoraPage(cfg, "/Shameless/returns?cursor=2")).toEqual({ ok: true, url: `${BASE}/Shameless/returns?cursor=2` });
    expect(nextAmphoraPage(cfg, `${BASE}/Shameless/returns?cursor=2`)).toEqual({ ok: true, url: `${BASE}/Shameless/returns?cursor=2` });
    expect(nextAmphoraPage(cfg, "returns?cursor=2")).toMatchObject({ ok: false });
    expect(nextAmphoraPage(cfg, "https://evil.test/x")).toMatchObject({ ok: false, detail: expect.stringMatching(/leaves/) });
  });
});
