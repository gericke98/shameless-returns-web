// The basket valuation (lib/basket.ts) over the exact variants' own facts.
//
// Rewritten 2026-12-15 (plan 2026-12-15-original-variant-facts, rev 3 R10):
// the old file asserted that a variant missing from the ACTIVE catalogue
// weighed 500 g and that its basket was merely "degraded". A missing weight
// is now `weight-absent`, the basket is `incomplete`, and it carries no money.
import { describe, expect, it } from "vitest";
import { valueBasket, valueSelection, type BasketValuation } from "@/lib/basket";
import { agreed } from "./support/agreed";
import { resolveFee, sameZone, UNBOUNDED_MAX_GRAMS } from "@/lib/fees";
import { absent, fact, factsOf, orderLine, CASE_313055, case313055Facts } from "./support/facts";

const complete = (b: BasketValuation) => {
  if (b.kind !== "complete") throw new Error(`incomplete: ${JSON.stringify(b.failures)}`);
  return b;
};

describe("parcel weight: every selected ORIGINAL's own grams × quantity", () => {
  it("a DRAFT 900 g garment × 2 weighs 1800 g, for a refund too", () => {
    const facts = factsOf(fact(11, 1, { status: "DRAFT", grams: 900 }));
    const refund = orderLine({ productId: 1, variant: 11, price: "30.00", quantity: 2, action: "DEVOLUCIÓN" });
    expect(complete(valueBasket([refund], facts)).grams).toBe(1800);
  });

  it("weighs the originals, never the replacements", () => {
    const facts = factsOf(fact(11, 1, { grams: 300 }), fact(21, 2, { grams: 2000 }));
    const swap = orderLine({ productId: 1, variant: 11, replacement: 21, price: "30.00" });
    expect(complete(valueBasket([swap], facts)).grams).toBe(300);
  });

  it("a missing weight is weight-absent: no grams, no total, no fee (was: 500 g)", () => {
    const facts = factsOf(fact(11, 1, { grams: null }));
    const refund = orderLine({ id: 7, productId: 1, variant: 11, price: "30.00", action: "DEVOLUCIÓN" });
    const basket = valueBasket([refund], facts);
    expect(basket).toMatchObject({ kind: "incomplete", failures: [{ id: 7, failure: { reason: "weight-absent" } }] });
    expect("grams" in basket).toBe(false);
    expect("netCents" in basket).toBe(false);
  });

  it("a zero or negative weight is weight-absent too", () => {
    for (const grams of [0, -5]) {
      const facts = factsOf(fact(11, 1, { grams }));
      const b = valueBasket([orderLine({ productId: 1, variant: 11, price: "30.00", action: "DEVOLUCIÓN" })], facts);
      expect(b.kind).toBe("incomplete");
    }
  });

  it("an original absent from Shopify is refused for a refund too", () => {
    const b = valueBasket([orderLine({ productId: 1, variant: 11, price: "30.00", action: "DEVOLUCIÓN" })], factsOf(absent(11)));
    expect(b).toMatchObject({ kind: "incomplete", failures: [{ failure: { reason: "original-absent" } }] });
  });

  it("the 1000/1001 g tariff boundary is decided by the real weight", () => {
    const bands = [
      { maxGrams: 1000, returnFeeCents: 500, exchangeFeeCents: 850 },
      { maxGrams: UNBOUNDED_MAX_GRAMS, returnFeeCents: 900, exchangeFeeCents: 1300 },
    ];
    const at = (grams: number) =>
      resolveFee(
        sameZone(bands),
        complete(valueBasket([orderLine({ productId: 1, variant: 11, price: "30.00", quantity: 2, action: "DEVOLUCIÓN" })], factsOf(fact(11, 1, { grams: grams / 2 }))))
      ).feeCents;
    expect([at(1000), at(1002)]).toEqual([500, 900]);
  });
});

describe("a missing price leaves a refund and a proven same-product swap available", () => {
  const facts = factsOf(fact(11, 1, { price: null, grams: 400 }), fact(12, 1, { price: null }));
  it("a refund", () => {
    const b = complete(valueBasket([orderLine({ productId: 1, variant: 11, price: "30.00", action: "DEVOLUCIÓN" })], facts));
    expect([b.netCents, b.grams]).toEqual([3000, 400]);
  });
  it("a same-product swap", () => {
    const b = complete(valueBasket([orderLine({ productId: 1, variant: 11, replacement: 12, price: "30.00" })], facts));
    expect(b.netCents).toBe(0);
  });
});

describe("one line never depends on another (sibling independence, #313055)", () => {
  const c = CASE_313055;
  const garnet = orderLine({ id: 1, productId: c.garnet.product, variant: c.garnet.variant, price: c.garnet.paid, replacement: c.orange.variant });
  const hoodie = (o: { price?: string; action?: string | null; confirmed?: boolean } = {}) =>
    orderLine({ id: 2, productId: c.hoodie.product, variant: c.hoodie.variant, price: o.price ?? c.hoodie.paid, action: o.action === undefined ? "DEVOLUCIÓN" : o.action, confirmed: o.confirmed });
  const garnetValue = (items: ReturnType<typeof orderLine>[]) => {
    const r = complete(valueBasket(items, case313055Facts())).results.find((x) => x.id === 1)!;
    return r.ok ? r.line : null;
  };

  it("removing, reordering, repricing or confirming the hoodie leaves the Garnet identical", () => {
    const alone = garnetValue([garnet]);
    expect(alone).toEqual({ id: 1, action: "CAMBIO", quantity: 1, returnedCents: 2660, replacementCents: 2660 });
    expect(garnetValue([garnet, hoodie()])).toEqual(alone);
    expect(garnetValue([hoodie(), garnet])).toEqual(alone);
    expect(garnetValue([garnet, hoodie({ price: "10.00" })])).toEqual(alone);
    expect(garnetValue([garnet, hoodie({ confirmed: true })])).toEqual(alone);
    expect(garnetValue([garnet, hoodie({ action: null })])).toEqual(alone);
  });

  it("an unpriceable sibling refuses its own line; the Garnet keeps its value", () => {
    const facts = factsOf(...[...case313055Facts().values()].filter((f) => f.kind === "found" && f.variantGid.endsWith(String(c.hoodie.variant)) === false));
    const b = valueBasket([garnet, hoodie()], facts);
    expect(b.kind).toBe("incomplete");
    expect(b.results.find((r) => r.id === 1)).toMatchObject({ ok: true, line: { replacementCents: 2660 } });
    expect(b.results.find((r) => r.id === 2)).toMatchObject({ ok: false, failure: { reason: "original-absent" } });
  });
});

describe("line totals: quantity 2 costs twice quantity 1", () => {
  const facts = factsOf(fact(11, 1, { price: "59.90" }), fact(31, 3, { price: "55.00" }), fact(41, 4, { price: "69.00" }));
  const basketWith = (quantity: number) => [
    orderLine({ id: 1, productId: 1, variant: 11, action: "DEVOLUCIÓN", price: "29.95", quantity }),
    orderLine({ id: 2, productId: 3, variant: 31, replacement: 41, price: "42.75", quantity }),
  ];

  it("doubles every line's money, and the agreement built on it", () => {
    const one = complete(valueBasket(basketWith(1), facts));
    const two = complete(valueBasket(basketWith(2), facts));
    expect(two.lines.map((l) => l.returnedCents)).toEqual([5990, 8550]);
    expect(two.lines[1].replacementCents).toBe(2 * one.lines[1].replacementCents);
    expect(two.lines[1].replacementCents).toBeGreaterThan(0);

    const agreement = agreed({ lines: two.lines, returnLegCents: 500, outboundLegCents: 350, feeCents: 850, selfBooked: false, tender: "refund" });
    expect(agreement.returnedValueCents).toBe(5990 + 8550);
    expect(agreement.netCents).toBe(5990 + 8550 - two.lines[1].replacementCents - 850);
  });
});

describe("a basket total that does not fit an integer column (rev 4.5 F2)", () => {
  it("two valid €12m lines: each line keeps its value, the basket is invalid-input on every line, no total", () => {
    const facts = factsOf(fact(11, 1), fact(21, 2));
    const lines = [
      orderLine({ id: 1, productId: 1, variant: 11, action: "DEVOLUCIÓN", price: "12000000.00" }),
      orderLine({ id: 2, productId: 2, variant: 21, action: "DEVOLUCIÓN", price: "12000000.00" }),
    ];
    const b = valueBasket(lines, facts);
    const failure = { reason: "invalid-input", role: "basket", variantId: null };
    expect(b).toMatchObject({ kind: "incomplete", failures: [{ id: 1, failure }, { id: 2, failure }] });
    expect(b.results.every((r) => r.ok)).toBe(true);
    expect("netCents" in b).toBe(false);
  });

  it("the largest total that fits is kept exactly", () => {
    const facts = factsOf(fact(11, 1), fact(21, 2));
    const b = complete(
      valueBasket(
        [
          orderLine({ id: 1, productId: 1, variant: 11, action: "DEVOLUCIÓN", price: "21474836.00" }),
          orderLine({ id: 2, productId: 2, variant: 21, action: "DEVOLUCIÓN", price: "0.47" }),
        ],
        facts
      )
    );
    expect(b.netCents).toBe(2147483647);
  });
});

describe("valueSelection values exactly the lines it is given", () => {
  it("ignores lines it was not handed", () => {
    const facts = factsOf(fact(11, 1));
    const b = complete(valueSelection([orderLine({ productId: 1, variant: 11, price: "30.00", action: "DEVOLUCIÓN" })], facts));
    expect(b.lines).toHaveLength(1);
  });
  it("an empty selection is complete with no items and weighs nothing", () => {
    expect(valueSelection([], new Map())).toMatchObject({ kind: "complete", hasItems: false, grams: 0, netCents: 0 });
  });
});
