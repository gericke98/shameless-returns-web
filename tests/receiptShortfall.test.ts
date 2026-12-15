import { describe, expect, it } from "vitest";
import { shortfallsBySku, type ShortfallLine } from "@/lib/receiptShortfall";

// One Amphora return = one pool. Per SKU: supply = received − settled,
// demand = pending; short when demand > supply. `unknown` is neither short nor
// fine: callers must not act on it either way.

const line = (over: Partial<ShortfallLine> = {}): ShortfallLine => ({
  variant_id: "v1", quantity: 1, refunded: false, confirmed: true, sku: "A", ...over,
});
const item = (sku: string, received: number | string) => ({ sku, quantity_received: received });

describe("shortfallsBySku", () => {
  it("is ok when every declared unit was counted in", () => {
    expect(shortfallsBySku([line()], [item("A", "1")])).toEqual({ status: "ok" });
  });

  it("#312246: two-line exchange, one garment kept", () => {
    // Real counts: 20240800 = 0, 20252901 = 1.
    const v = shortfallsBySku(
      [line({ variant_id: "v1", sku: "20240800" }), line({ variant_id: "v2", sku: "20252901" })],
      [item("20240800", "0"), item("20252901", "1")]
    );

    expect(v).toEqual({ status: "short", skus: [{ sku: "20240800", declared: 1, received: 0 }] });
  });

  it("single line with 0 received is short", () => {
    expect(shortfallsBySku([line()], [item("A", "0")])).toEqual({
      status: "short", skus: [{ sku: "A", declared: 1, received: 0 }],
    });
  });

  it("a SKU missing from the Amphora items counts as 0 received", () => {
    expect(shortfallsBySku([line()], [item("B", "1")]).status).toBe("short");
  });

  it("pools same-SKU lines: two lines, one unit received, is short by the aggregate", () => {
    expect(shortfallsBySku([line({ id: "1" } as any), line()], [item("A", "1")])).toEqual({
      status: "short", skus: [{ sku: "A", declared: 2, received: 1 }],
    });
  });

  it("sums duplicate SKU entries in the Amphora items", () => {
    expect(shortfallsBySku([line({ quantity: 2 })], [item("A", "1"), item("A", "1")])).toEqual({
      status: "ok",
    });
  });

  it("quantity 2 with 1 received is short", () => {
    expect(shortfallsBySku([line({ quantity: 2 })], [item("A", 1)])).toEqual({
      status: "short", skus: [{ sku: "A", declared: 2, received: 1 }],
    });
  });

  it("a settled sibling consumes its unit: the pending line is short", () => {
    const v = shortfallsBySku([line({ refunded: true }), line()], [item("A", "1")]);

    expect(v).toEqual({ status: "short", skus: [{ sku: "A", declared: 2, received: 1 }] });
  });

  it("is ok when everything of a short SKU is already settled — nothing left to hold", () => {
    expect(shortfallsBySku([line({ refunded: true })], [item("A", "0")])).toEqual({ status: "ok" });
  });

  it("ignores unconfirmed lines entirely", () => {
    expect(shortfallsBySku([line({ confirmed: false, sku: null })], [])).toEqual({ status: "ok" });
  });

  it("is unknown, not short, on a NaN count for a SKU we need", () => {
    expect(shortfallsBySku([line()], [item("A", "n/a")])).toEqual({
      status: "unknown", reason: "unreadable-count:A",
    });
  });

  it("ignores a NaN count on a SKU that is not ours", () => {
    expect(shortfallsBySku([line()], [item("A", "1"), item("Z", "??")])).toEqual({ status: "ok" });
  });

  it("is unknown when any confirmed line's SKU is unresolved, settled ones included", () => {
    expect(shortfallsBySku([line({ refunded: true, sku: null, variant_id: "v9" }), line()], [item("A", "1")]))
      .toEqual({ status: "unknown", reason: "unresolved-sku:v9" });
  });

  it("is unknown on an unreadable line quantity", () => {
    expect(shortfallsBySku([line({ quantity: NaN })], [item("A", "1")]).status).toBe("unknown");
  });

  it("is unknown on a confirmed quantity of 0 — zero demand must not skip the count check", () => {
    // Codex repro: qty-0 line + "n/a" received. The old gate held; zero demand
    // skipped validation and settled.
    expect(shortfallsBySku([line({ quantity: 0 })], [item("A", "n/a")])).toEqual({
      status: "unknown", reason: "unreadable-quantity:v1",
    });
  });

  it("is unknown on a fractional quantity", () => {
    expect(shortfallsBySku([line({ quantity: 1.5 })], [item("A", "2")]).status).toBe("unknown");
  });

  it("treats a missing, null or blank count as unreadable, never as an explicit 0", () => {
    for (const blank of [null, undefined, "", "  "]) {
      expect(shortfallsBySku([line()], [{ sku: "A", quantity_received: blank as any }]).status).toBe(
        "unknown"
      );
    }
  });

  it("a missing count beside a real one cannot read as ok (Codex repro)", () => {
    expect(
      shortfallsBySku([line({ quantity: 2 })], [item("A", "1"), { sku: "A", quantity_received: null as any }])
    ).toEqual({ status: "unknown", reason: "unreadable-count:A" });
  });

  it("an explicit \"0\" is still a real count", () => {
    expect(shortfallsBySku([line()], [item("A", "0")]).status).toBe("short");
  });
});

// Plan 2026-12-14, R9: while something is still owed, the warehouse's item
// list must be readable as a whole. A received item with no SKU used to be
// dropped from the pool, turning missing supply into zero: `short` on
// evidence the warehouse never gave. Now it is `unknown` (hold, no case).
describe("receipt evidence (R9)", () => {
  it("a received item with a null SKU makes the verdict unknown, never short", () => {
    const v = shortfallsBySku([line()], [{ sku: null, quantity_received: "1" }]);
    expect(v).toEqual({ status: "unknown", reason: "received-item-without-sku" });
  });

  it("a blank SKU beside a readable one is unknown too", () => {
    expect(shortfallsBySku([line()], [item("A", "0"), { sku: "  ", quantity_received: "1" }])).toEqual({
      status: "unknown",
      reason: "received-item-without-sku",
    });
  });

  it("an empty item list is unknown, never short", () => {
    expect(shortfallsBySku([line()], [])).toEqual({ status: "unknown", reason: "no-received-items" });
    expect(shortfallsBySku([line()], undefined)).toEqual({ status: "unknown", reason: "no-received-items" });
  });

  it("nothing owed needs no count evidence", () => {
    expect(shortfallsBySku([line({ refunded: true })], [])).toEqual({ status: "ok" });
  });

  it("observeReturnReceipt: a null SKU holds as unknown; settled and Shopify-closed are unchanged", async () => {
    const { observeReturnReceipt } = await import("@/lib/receiptObservation");
    const ret = {
      internal_status: "RECEIVED",
      time_processed: "2026-10-17T09:05:00",
      items: [{ sku: null, quantity_received: "0" }],
    };
    const l = { ...line(), return_id: "gid://shopify/Return/1" };
    expect(observeReturnReceipt({ lines: [l], amphora: ret, shopifyReturnStatus: { "gid://shopify/Return/1": "OPEN" } })).toEqual({
      kind: "unknown",
      reason: "received-item-without-sku",
    });
    expect(observeReturnReceipt({ lines: [{ ...l, refunded: true }], amphora: ret, shopifyReturnStatus: {} })).toEqual({ kind: "settled" });
    expect(
      observeReturnReceipt({ lines: [l], amphora: ret, shopifyReturnStatus: { "gid://shopify/Return/1": "CLOSED" } })
    ).toEqual({ kind: "closed-in-shopify" });
  });
});
