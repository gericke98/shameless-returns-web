// The replacement-price rule (lib/replacementPricing.ts) through the one line
// valuation (lib/basket.ts valueLine), from each variant's OWN facts.
//
// Rewritten 2026-12-15 (plan 2026-12-15-original-variant-facts, rev 3 R10):
// the old file asserted the defect as the contract — an order-wide median
// for a line whose original left the catalogue, the list price when nothing
// resolved, and the paid price for an unknown replacement. Each of those is
// now a typed refusal, asserted below.
import { describe, expect, it } from "vitest";
import { factIdsFor, valueLine, valueBasket } from "@/lib/basket";
import { withDirectFacts } from "@/lib/variantFacts";
import { absent, fact, factsOf, orderLine, vgid, CASE_313055, case313055Facts } from "./support/facts";

const cents = (r: ReturnType<typeof valueLine>) => (r.ok ? r.line.replacementCents : r.failure.reason);

// Order #311749, 2026-08-27. Sale prices paid; catalogue back to list.
const F311749 = factsOf(
  fact("55598268973382", "15296978026822", { price: "55.00" }), // crewneck L, bought
  fact("55598268940614", "15296978026822", { price: "55.00" }), // crewneck M, wanted
  fact("54623384437062", "14958568177990", { price: "69.00" }), // pants 42, bought
  fact("54623384404294", "14958568177990", { price: "69.00" }) // pants 40, wanted
);
const franCrewneck = orderLine({ id: 1, productId: "15296978026822", variant: "55598268973382", replacement: "55598268940614", price: "42.75" });
const franPants = orderLine({ id: 2, productId: "14958568177990", variant: "54623384437062", replacement: "54623384404294", price: "47.03" });

describe("same-product swaps cost exactly the returned line total (#311749)", () => {
  it("charges nothing for either size swap", () => {
    expect(cents(valueLine(franCrewneck, F311749))).toBe(4275);
    expect(cents(valueLine(franPants, F311749))).toBe(4703);
    const basket = valueBasket([franCrewneck, franPants], F311749);
    expect(basket.kind === "complete" && basket.netCents).toBe(0);
  });

  it("needs no list price: a same-product swap with the original's price missing stays exact", () => {
    const facts = factsOf(
      fact("55598268973382", "15296978026822", { price: null }),
      fact("55598268940614", "15296978026822", { price: null })
    );
    expect(cents(valueLine(franCrewneck, facts))).toBe(4275);
  });

  it("is unmoved when the list price triples", () => {
    const facts = factsOf(
      fact("55598268973382", "15296978026822", { price: "165.00" }),
      fact("55598268940614", "15296978026822", { price: "165.00" })
    );
    expect(cents(valueLine(franCrewneck, facts))).toBe(4275);
  });

  it("keeps fractional unit prices exact: the line total is rounded once", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 12, price: "50.883333333333336", quantity: 3 });
    const facts = factsOf(fact(11, 1), fact(12, 1));
    const r = valueLine(line, facts);
    expect(r.ok && [r.line.returnedCents, r.line.replacementCents]).toEqual([15265, 15265]);
  });
});

describe("different-product exchanges carry the line's OWN depth", () => {
  it("#313055: the Garnet's own 26.60 / 55.00 prices the Orange at 26.60, not the hoodie's 37.01", () => {
    const c = CASE_313055;
    const garnet = orderLine({ id: 1, productId: c.garnet.product, variant: c.garnet.variant, price: c.garnet.paid, replacement: c.orange.variant });
    const hoodie = orderLine({ id: 2, productId: c.hoodie.product, variant: c.hoodie.variant, price: c.hoodie.paid, action: null });
    expect(cents(valueLine(garnet, case313055Facts()))).toBe(2660);
    const basket = valueBasket([garnet, hoodie], case313055Facts());
    expect(basket.kind === "complete" && basket.netCents).toBe(0);
  });

  it("clamps the depth at 1: a replacement never costs more than its list price", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 21, price: "60.00" });
    const facts = factsOf(fact(11, 1, { price: "50.00" }), fact(21, 2, { price: "40.00" }));
    expect(cents(valueLine(line, facts))).toBe(4000);
  });

  it("rounds the unit to cents once, then multiplies by quantity", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 21, price: "42.75", quantity: 2 });
    const facts = factsOf(fact(11, 1, { price: "55.00" }), fact(21, 2, { price: "69.00" }));
    // 69 × 42.75/55 = 53.6318… → 53.63 per unit.
    expect(cents(valueLine(line, facts))).toBe(5363 * 2);
  });

  it("the same variant on two lines at different paid prices keeps two prices", () => {
    const facts = factsOf(fact(11, 1, { price: "50.00" }), fact(21, 2, { price: "40.00" }));
    const a = orderLine({ id: 1, productId: 1, variant: 11, replacement: 21, price: "25.00" });
    const b = orderLine({ id: 2, productId: 1, variant: 11, replacement: 21, price: "40.00" });
    expect([cents(valueLine(a, facts)), cents(valueLine(b, facts))]).toEqual([2000, 3200]);
  });

  it("bare and GID ids resolve to the same fact", () => {
    const facts = factsOf(fact(11, 1, { price: "50.00" }), fact(21, 2, { price: "40.00" }));
    const bare = orderLine({ productId: 1, variant: 11, replacement: 21, price: "25.00" });
    const gid = { ...bare, variant_id: vgid(11), productId: "gid://shopify/Product/1" } as typeof bare;
    expect(cents(valueLine(gid, facts))).toBe(2000);
    expect(cents(valueLine(bare, facts))).toBe(2000);
  });
});

describe("a needed fact that is missing is refused, never guessed", () => {
  it("an original absent from Shopify → original-absent (was: the order's median)", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 21, price: "26.60" });
    const r = valueLine(line, factsOf(absent(11), fact(21, 2)));
    expect(r).toMatchObject({ ok: false, failure: { reason: "original-absent", role: "original", variantId: vgid(11) } });
  });

  it("an original never read → original-absent (was: list price, basis none)", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 21, price: "26.60" });
    expect(cents(valueLine(line, factsOf(fact(21, 2))))).toBe("original-absent");
  });

  it("an unknown replacement → replacement-absent (was: priced as paid, a free swap)", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 21, price: "26.60" });
    const r = valueLine(line, factsOf(fact(11, 1), absent(21)));
    expect(r).toMatchObject({ ok: false, failure: { reason: "replacement-absent", role: "replacement", variantId: vgid(21) } });
  });

  it("an exchange with no replacement chosen → replacement-unselected, a missing selection (was: priced as paid)", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: null, price: "26.60" });
    expect(valueLine(line, factsOf(fact(11, 1)))).toMatchObject({
      ok: false,
      failure: { reason: "replacement-unselected", role: "replacement", variantId: null },
    });
  });

  it("a blank or whitespace stored replacement id is malformed identity → invalid-input with the raw id", () => {
    for (const raw of ["", "   "]) {
      const line = { ...orderLine({ productId: 1, variant: 11, price: "26.60" }), new_variant_id: raw } as any;
      const facts = factsOf(fact(11, 1), { kind: "invalid", id: raw });
      expect(valueLine(line, facts)).toMatchObject({
        ok: false,
        failure: { reason: "invalid-input", role: "replacement", variantId: raw },
      });
    }
  });

  it("an original with no stored variant id is malformed identity → invalid-input, not original-absent", () => {
    const line = { ...orderLine({ productId: 1, variant: 11, action: null, price: "26.60" }), variant_id: null } as any;
    expect(valueLine(line, factsOf(fact(11, 1)))).toMatchObject({
      ok: false,
      failure: { reason: "invalid-input", role: "original", variantId: null },
    });
  });

  it("a blank stored original id is read explicitly and refused as invalid-input", () => {
    for (const raw of ["", " "]) {
      const line = { ...orderLine({ productId: 1, variant: 11, action: null, price: "26.60" }), variant_id: raw } as any;
      expect(factIdsFor([line])).toEqual([raw]);
      expect(valueLine(line, factsOf({ kind: "invalid", id: raw }))).toMatchObject({
        ok: false,
        failure: { reason: "invalid-input", role: "original", variantId: raw },
      });
    }
  });

  it("the ids read for an exchange include a blank replacement id, never a missing one", () => {
    const base = orderLine({ productId: 1, variant: 11, price: "26.60" });
    expect(factIdsFor([{ ...base, new_variant_id: "" } as any])).toEqual(["11", ""]);
    expect(factIdsFor([{ ...base, new_variant_id: null } as any])).toEqual(["11"]);
  });

  it("a replacement whose product left ACTIVE → replacement-not-offerable (reselection)", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 21, price: "26.60" });
    expect(cents(valueLine(line, factsOf(fact(11, 1), fact(21, 2, { status: "DRAFT" }))))).toBe("replacement-not-offerable");
  });

  it("a different-product swap needs the original's own price, and the replacement's", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 21, price: "26.60" });
    expect(cents(valueLine(line, factsOf(fact(11, 1, { price: null }), fact(21, 2))))).toBe("original-no-price");
    expect(cents(valueLine(line, factsOf(fact(11, 1), fact(21, 2, { price: null }))))).toBe("replacement-no-price");
  });

  it("a zero list price or a zero paid unit has no depth: no-depth, never free", () => {
    const facts = factsOf(fact(11, 1, { price: "0.00" }), fact(21, 2));
    expect(cents(valueLine(orderLine({ productId: 1, variant: 11, replacement: 21, price: "10.00" }), facts))).toBe("no-depth");
    const zeroPaid = factsOf(fact(11, 1), fact(21, 2));
    expect(cents(valueLine(orderLine({ productId: 1, variant: 11, replacement: 21, price: "0" }), zeroPaid))).toBe("no-depth");
  });

  it("an original owned by another product → ownership-mismatch", () => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 21, price: "26.60" });
    expect(cents(valueLine(line, factsOf(fact(11, 999), fact(21, 2))))).toBe("ownership-mismatch");
  });

  it.each([
    ["a negative price", { price: "-1.00" }],
    ["a non-numeric price", { price: "12abc" }],
    ["an empty price", { price: "" }],
    ["a zero quantity", { quantity: 0 }],
    ["a fractional quantity", { quantity: 1.5 }],
  ])("%s → invalid-input", (_name, o) => {
    const line = orderLine({ productId: 1, variant: 11, replacement: 21, price: "26.60", ...(o as object) });
    expect(cents(valueLine(line, factsOf(fact(11, 1), fact(21, 2))))).toBe("invalid-input");
  });

  it("an invalid replacement id → invalid-input on the replacement", () => {
    const line = { ...orderLine({ productId: 1, variant: 11, price: "26.60" }), new_variant_id: "gid://shopify/Product/2" };
    const r = valueLine(line as never, factsOf(fact(11, 1), { kind: "invalid", id: "gid://shopify/Product/2" }));
    expect(r).toMatchObject({ ok: false, failure: { reason: "invalid-input", role: "replacement" } });
  });
});

describe("the picker prices each size from that size's own variant", () => {
  it("two sizes of one product at different prices quote different amounts", () => {
    const facts = factsOf(fact(11, 1, { price: "50.00" }), fact(21, 2, { price: "40.00" }), fact(22, 2, { price: "60.00" }));
    const line = orderLine({ productId: 1, variant: 11, price: "25.00", replacement: null });
    const quote = (size: number) => cents(valueLine({ ...line, new_variant_id: vgid(size) } as never, facts));
    expect([quote(21), quote(22)]).toEqual([2000, 3000]);
  });
});

// P-B = A with Q1 = A (plan rev 4 W2, rev 4.2 Q1, rev 4.3 #1): a different
// product carries the customer's own discount, measured against TODAY's full
// price of the original (list = max(price, compare-at)), and never stacks it
// on a sale the replacement has today: unit = min(S, halfUp(R·P / (L·Pd))).
describe("P-B = A: the customer's own discount, never stacked on a new sale", () => {
  // Paid 26.60 for a garment listed at 55.00 (#313055's numbers).
  const line = (o: Partial<Parameters<typeof orderLine>[0]> = {}) =>
    orderLine({ productId: 1, variant: 11, replacement: 21, price: "26.60", ...o });

  it("no sale anywhere: the old result (compare-at none, or equal to the price)", () => {
    expect(cents(valueLine(line(), factsOf(fact(11, 1), fact(21, 2))))).toBe(2660);
    const equal = factsOf(fact(11, 1, { compareAt: "55.00" }), fact(21, 2, { compareAt: "55.00" }));
    expect(cents(valueLine(line(), equal))).toBe(2660);
  });

  it("today's sale is cheaper: the replacement's sale price wins", () => {
    const facts = factsOf(fact(11, 1), fact(21, 2, { price: "20.00", compareAt: "55.00" }));
    expect(cents(valueLine(line(), facts))).toBe(2000);
  });

  it("the carried discount is cheaper: it applies to the replacement's FULL price, never on top of its sale", () => {
    // Stacked would be 40.00 × 26.60/55 = 19.35; carried is 55 × 26.60/55 = 26.60 < 40.00.
    const facts = factsOf(fact(11, 1), fact(21, 2, { price: "40.00", compareAt: "55.00" }));
    expect(cents(valueLine(line(), facts))).toBe(2660);
  });

  it("carried discount wins with original on sale: depth is measured against the original's list, not its sale price", () => {
    // Against the sale price the depth would be 26.60/40 and the unit 36.58.
    const facts = factsOf(fact(11, 1, { price: "40.00", compareAt: "55.00" }), fact(21, 2));
    expect(cents(valueLine(line(), facts))).toBe(2660);
  });

  it("both on sale: min(today's 35.00, carried 60 × 27.50/55 = 30.00)", () => {
    const facts = factsOf(fact(11, 1, { price: "40.00", compareAt: "55.00" }), fact(21, 2, { price: "35.00", compareAt: "60.00" }));
    expect(cents(valueLine(line({ price: "27.50" }), facts))).toBe(3000);
  });

  it("a compare-at below the price is the same as none, on either side", () => {
    const facts = factsOf(fact(11, 1, { compareAt: "40.00" }), fact(21, 2, { compareAt: "30.00" }));
    expect(cents(valueLine(line(), facts))).toBe(2660);
  });

  it("depth exactly 1 (and above) gives today's selling price S, never the list", () => {
    const facts = factsOf(fact(11, 1), fact(21, 2, { price: "40.00", compareAt: "60.00" }));
    expect(cents(valueLine(line({ price: "55.00" }), facts))).toBe(4000);
    expect(cents(valueLine(line({ price: "70.00" }), facts))).toBe(4000);
  });

  it("quantity 2 with a sale: the unit is rounded once, then multiplied", () => {
    const facts = factsOf(fact(11, 1), fact(21, 2, { price: "20.00", compareAt: "55.00" }));
    expect(cents(valueLine(line({ quantity: 2 }), facts))).toBe(4000);
    const carried = factsOf(fact(11, 1), fact(21, 2, { price: "69.00", compareAt: "69.00" }));
    // 69 × 26.60/55 = 33.371 → 33.37 per unit.
    expect(cents(valueLine(line({ quantity: 2 }), carried))).toBe(3337 * 2);
  });

  it("an original priced 0 with a positive compare-at is valued against its list", () => {
    const facts = factsOf(fact(11, 1, { price: "0.00", compareAt: "55.00" }), fact(21, 2));
    expect(cents(valueLine(line(), facts))).toBe(2660);
  });

  it("a replacement priced 0 is a catalogue error, never free goods: replacement-no-price", () => {
    const facts = factsOf(fact(11, 1), fact(21, 2, { price: "0.00", compareAt: "55.00" }));
    expect(valueLine(line(), facts)).toMatchObject({
      ok: false,
      failure: { reason: "replacement-no-price", role: "replacement", variantId: vgid(21) },
    });
  });

  it("a compare-at Shopify sent in a form we cannot read refuses the different-product line, naming its side", () => {
    expect(valueLine(line(), factsOf(fact(11, 1), fact(21, 2, { compareAt: "55.005" })))).toMatchObject({
      ok: false,
      failure: { reason: "compare-at-unreadable", role: "replacement", variantId: vgid(21) },
    });
    expect(valueLine(line(), factsOf(fact(11, 1, { compareAt: "abc" }), fact(21, 2)))).toMatchObject({
      ok: false,
      failure: { reason: "compare-at-unreadable", role: "original", variantId: vgid(11) },
    });
  });

  it("an unreadable compare-at refuses neither a refund nor a same-product swap of the same line", () => {
    const facts = factsOf(fact(11, 1, { compareAt: "abc" }), fact(12, 1, { compareAt: "abc" }));
    expect(cents(valueLine(line({ replacement: 12 }), facts))).toBe(2660);
    const refund = valueLine(line({ action: "DEVOLUCIÓN", replacement: null }), facts);
    expect(refund.ok && refund.line.returnedCents).toBe(2660);
  });

  it("refuses in the order replacement-no-price → compare-at (replacement) → original-no-price → compare-at (original) → no-depth", () => {
    const reason = (o: Parameters<typeof fact>[2], r: Parameters<typeof fact>[2], paid = "26.60") =>
      cents(valueLine(line({ price: paid }), factsOf(fact(11, 1, o), fact(21, 2, r))));
    const bad = "abc";
    expect(reason({ price: null, compareAt: bad }, { price: null, compareAt: bad }, "0")).toBe("replacement-no-price");
    expect(reason({ price: null, compareAt: bad }, { compareAt: bad }, "0")).toBe("compare-at-unreadable");
    expect(cents(valueLine(line({ price: "0" }), factsOf(fact(11, 1, { price: null, compareAt: bad }), fact(21, 2, { compareAt: bad })))))
      .toBe("compare-at-unreadable");
    const r1 = valueLine(line({ price: "0" }), factsOf(fact(11, 1, { price: null, compareAt: bad }), fact(21, 2, { compareAt: bad })));
    expect(r1.ok === false && r1.failure.role).toBe("replacement");
    expect(reason({ price: null, compareAt: bad }, {}, "0")).toBe("original-no-price");
    const r2 = valueLine(line({ price: "0" }), factsOf(fact(11, 1, { price: "0.00", compareAt: bad }), fact(21, 2)));
    expect(r2).toMatchObject({ ok: false, failure: { reason: "compare-at-unreadable", role: "original" } });
    expect(reason({ price: "0.00" }, {}, "26.60")).toBe("no-depth");
  });
});

describe("exact money: one parser, one half-up rounding, no float (rev 4.2 Q1, rev 4.3 #1)", () => {
  it("€2.01 at depth ½ is 100.5 cents → 101", () => {
    const facts = factsOf(fact(11, 1, { price: "10.00" }), fact(21, 2, { price: "2.01" }));
    expect(cents(valueLine(orderLine({ productId: 1, variant: 11, replacement: 21, price: "5.00" }), facts))).toBe(101);
  });

  it('a returned "1.005" is 100.5 cents → 101 (float gave 100)', () => {
    const r = valueLine(orderLine({ productId: 1, variant: 11, action: "DEVOLUCIÓN", price: "1.005" }), factsOf(fact(11, 1)));
    expect(r.ok && r.line.returnedCents).toBe(101);
  });

  it('a fractional paid unit "10.005" (1000.5 cents) is exact: returned 1001, depth exactly ½ of 20.01', () => {
    const facts = factsOf(fact(11, 1, { price: "20.01" }), fact(21, 2, { price: "2.01" }));
    const r = valueLine(orderLine({ productId: 1, variant: 11, replacement: 21, price: "10.005" }), facts);
    expect(r.ok && [r.line.returnedCents, r.line.replacementCents]).toEqual([1001, 101]);
  });

  it("100.5 rounds up; 100.4999 (exact P/Pd) rounds down", () => {
    const facts = factsOf(fact(11, 1, { price: "20.00" }), fact(21, 2, { price: "2.00" }));
    const quote = (paid: string) => cents(valueLine(orderLine({ productId: 1, variant: 11, replacement: 21, price: paid }), facts));
    expect(quote("10.05")).toBe(101); // 200 × 1005 / 2000 = 100.5
    expect(quote("10.04999")).toBe(100); // 200 × 1004.999 / 2000 = 100.4999
  });

  it("an amount above an integer column (2^31−1 cents) is invalid-input, never persisted", () => {
    // Paid 0.99 of a €1.00 list; the replacement lists at €20,000,000: 1.98e9 per unit × 2 overflows.
    const facts = factsOf(fact(11, 1, { price: "1.00" }), fact(21, 2, { price: "20000000.00" }));
    const r = valueLine(orderLine({ productId: 1, variant: 11, replacement: 21, price: "0.99", quantity: 2 }), facts);
    expect(r).toMatchObject({ ok: false, failure: { reason: "invalid-input", role: "line" } });
    expect(cents(valueLine(orderLine({ productId: 1, variant: 11, replacement: 21, price: "0.99" }), facts))).toBe(1980000000);
  });
});

describe("a direct read replaces the offer's fact whole (rev 4.1 #4)", () => {
  it("a stale offer compare-at is overridden by the direct read's none", () => {
    const offer = factsOf(fact(21, 2, { price: "40.00", compareAt: "80.00" }));
    const direct = factsOf(fact(11, 1), fact(21, 2, { price: "40.00", compareAt: null }));
    const l = orderLine({ productId: 1, variant: 11, replacement: 21, price: "27.50" });
    // With the stale 80.00 list the carried unit would be 40.00; today's list is 40.00 → 20.00.
    expect(cents(valueLine(l, withDirectFacts(offer, direct)))).toBe(2000);
    expect(cents(valueLine(l, withDirectFacts(direct, offer)))).toBe(4000);
  });
});
