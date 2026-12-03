import { describe, expect, it } from "vitest";
import {
  countProducts,
  filterGroups,
  groupReturns,
  exchangeBatches,
  settlementKeyOf,
} from "@/lib/dashboardGrouping";
import { ACTIONS } from "@/placeholder";

// The table rendered one row per garment, repeating the order number, customer
// and status once per garment — so a two-garment return read as two unrelated
// returns. Real example from production:
//
//   #310927  OLYMPUS CREWNECK      X-Small  DEVOLUCIÓN
//   #310927  COPENHAGEN CREWNECK   X-Small  DEVOLUCIÓN
//
// Two different garments, one parcel, one customer.

/** By default one submission per order: `sub-<order id>`. */
const order = (id: string, number: string, over: Record<string, string> = {}) => ({
  id,
  submissionId: `sub-${id}`,
  orderNumber: number,
  email: "ana@example.com",
  shippingName: "Ana Ruiz",
  ...over,
});

const product = (id: number, title: string, refunded = false) => ({
  id,
  title,
  refunded,
});

const DELIVERED = { label: "Entregado", phase: "entregado" };
const UNKNOWN = { label: "Sin información", phase: "sin_informacion" };

const ROWS = [
  { order: order("1", "#310927"), product: product(1, "OLYMPUS"), status: DELIVERED },
  { order: order("1", "#310927"), product: product(2, "COPENHAGEN"), status: DELIVERED },
  { order: order("2", "#310897", { shippingName: "Luis Paz", email: "luis@example.com" }), product: product(3, "ARCHIVE JADE"), status: UNKNOWN },
];

const all = () => ({ searchTerm: "", keepProduct: () => true, keepStatus: () => true });

describe("groupReturns", () => {
  it("puts every garment of an order in ONE group", () => {
    const groups = groupReturns(ROWS);

    expect(groups).toHaveLength(2);
    expect(groups[0].order.orderNumber).toBe("#310927");
    expect(groups[0].products.map((p) => p.title)).toEqual(["OLYMPUS", "COPENHAGEN"]);
  });

  it("keeps the order the rows arrived in", () => {
    expect(groupReturns(ROWS).map((g) => g.order.orderNumber)).toEqual([
      "#310927",
      "#310897",
    ]);
  });

  it("F4-2 §4: two submissions of ONE order are two groups (two parcels, two statuses)", () => {
    const rows = [
      { order: order("1", "#310927", { submissionId: "sub-a" }), product: product(1, "A"), status: DELIVERED },
      { order: order("1", "#310927", { submissionId: "sub-b" }), product: product(2, "B"), status: UNKNOWN },
      { order: order("1", "#310927", { submissionId: "sub-a" }), product: product(3, "C"), status: DELIVERED },
    ];
    const groups = groupReturns(rows);
    expect(groups.map((g) => g.order.submissionId)).toEqual(["sub-a", "sub-b"]);
    expect(groups.map((g) => g.products.map((p) => p.title))).toEqual([["A", "C"], ["B"]]);
  });

  it("groups by its explicit id, not by the displayed order number", () => {
    // The number is display data. Grouping on it would merge two customers'
    // returns into one card if it were ever duplicated.
    const rows = [
      { order: order("1", "#310927"), product: product(1, "A"), status: DELIVERED },
      { order: order("2", "#310927", { shippingName: "Someone Else" }), product: product(2, "B"), status: DELIVERED },
    ];

    expect(groupReturns(rows)).toHaveLength(2);
  });

  it("survives an empty list", () => {
    expect(groupReturns([])).toEqual([]);
  });
});

describe("filterGroups", () => {
  const groups = groupReturns(ROWS);

  it("matches the search against order number, email and name", () => {
    expect(filterGroups(groups, { ...all(), searchTerm: "310897" })).toHaveLength(1);
    expect(filterGroups(groups, { ...all(), searchTerm: "luis@" })).toHaveLength(1);
    expect(filterGroups(groups, { ...all(), searchTerm: "ana ruiz" })).toHaveLength(1);
  });

  it("ignores case and surrounding whitespace in the search", () => {
    expect(filterGroups(groups, { ...all(), searchTerm: "  ANA RUIZ  " })).toHaveLength(1);
  });

  it("keeps whole groups by shipping status", () => {
    const delivered = filterGroups(groups, {
      ...all(),
      keepStatus: (s: any) => s.phase === "entregado",
    });
    expect(delivered.map((g) => g.order.orderNumber)).toEqual(["#310927"]);
  });

  it("filters garments INSIDE a group", () => {
    const rows = [
      { order: order("1", "#310927"), product: product(1, "OLYMPUS", true), status: DELIVERED },
      { order: order("1", "#310927"), product: product(2, "COPENHAGEN", false), status: DELIVERED },
    ];
    const result = filterGroups(groupReturns(rows), {
      ...all(),
      keepProduct: (p: any) => !p.refunded,
    });

    expect(result).toHaveLength(1);
    expect(result[0].products.map((p) => p.title)).toEqual(["COPENHAGEN"]);
  });

  it("drops a group whose garments were all filtered out", () => {
    // An order header with nothing under it reads as a data fault.
    const result = filterGroups(groups, { ...all(), keepProduct: () => false });
    expect(result).toEqual([]);
  });

  it("returns everything when nothing is filtered", () => {
    expect(filterGroups(groups, all())).toHaveLength(2);
  });
});

describe("countProducts", () => {
  it("counts garments across groups, not groups", () => {
    // Pagination counts ORDERS; without this the page size looks like it
    // silently dropped rows.
    expect(countProducts(groupReturns(ROWS))).toBe(3);
  });

  it("is zero for no groups", () => {
    expect(countProducts([])).toBe(0);
  });
});

describe("exchangeBatches — one settlement action per SUBMISSION (finding 10)", () => {
  const line = (id: number, action: string, settlementKey = "submission:A", refunded = false) => ({
    id,
    action,
    refunded,
    settlementKey,
  });

  it("collects one submission's exchange lines into one action", () => {
    const products = [line(1, ACTIONS.CHANGE), line(2, ACTIONS.CHANGE)];
    expect(exchangeBatches(products, ACTIONS.CHANGE)).toEqual([
      { settlementKey: "submission:A", lines: products },
    ]);
  });

  it("two submissions on ONE order are two actions, each with its own garments", () => {
    const products = [
      line(1, ACTIONS.CHANGE, "submission:A"),
      line(2, ACTIONS.CHANGE, "submission:B"),
      line(3, ACTIONS.CHANGE, "submission:A"),
    ];
    expect(exchangeBatches(products, ACTIONS.CHANGE).map((b) => [b.settlementKey, b.lines.map((l) => l.id)])).toEqual([
      ["submission:A", [1, 3]],
      ["submission:B", [2]],
    ]);
  });

  it("excludes returns — each is refunded for its own amount", () => {
    expect(exchangeBatches([line(1, ACTIONS.CHANGE), line(2, ACTIONS.RETURN)], ACTIONS.CHANGE)[0].lines).toHaveLength(1);
  });

  it("excludes exchanges that are already settled", () => {
    const products = [line(1, ACTIONS.CHANGE, "submission:A", true), line(2, ACTIONS.CHANGE)];
    expect(exchangeBatches(products, ACTIONS.CHANGE)[0].lines.map((l) => l.id)).toEqual([2]);
  });

  it("matches the accented DEVOLUCION constant, not a lookalike string", () => {
    expect(ACTIONS.RETURN).toBe("DEVOLUCI\u00d3N");
    expect(exchangeBatches([line(1, "DEVOLUCION")], ACTIONS.CHANGE)).toEqual([]);
  });
});

describe("settlementKeyOf", () => {
  it("is the accepted submission the row belongs to", () => {
    expect(settlementKeyOf({ id: 1, return_id: "gid://shopify/Return/1" }, new Map([[1, "s-1"]]))).toBe("submission:s-1");
  });

  it("for a row no submission covers yet, is its Shopify return — what a click records as one legacy submission", () => {
    expect(settlementKeyOf({ id: 1, return_id: "gid://shopify/Return/1" }, new Map())).toBe("return:gid://shopify/Return/1");
  });
});
