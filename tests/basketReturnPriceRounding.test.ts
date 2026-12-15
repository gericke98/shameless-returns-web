import { describe, expect, it } from "vitest";
import { valueBasket } from "@/lib/basket";
import { resolveFee, sameZone, UNBOUNDED_MAX_GRAMS, type CountryBands } from "@/lib/fees";
import { calculatePriceWithDiscount } from "@/utils/order-utils";
import type { OrderItem, OrderLineItem } from "@/types";
import { fact, factsOf } from "./support/facts";

// F1 (final whole-branch review): `returnPrice` (lib/basket.ts) summed
// item.price UNROUNDED, while `exchangePrice` summed replacementPrice's
// already-round2'd output. Task 5 (utils/order-utils.ts's
// calculatePriceWithDiscount) made an unrounded per-unit price reachable:
// `unit - allocated/quantity` for a qty>=3 line whose allocation does not
// divide evenly, and db/repository.ts stores that value verbatim via
// `.toString()`. A same-product size swap on such a line then compared an
// unrounded returnPrice against a rounded exchangePrice, landing netAmount a
// fraction of a cent off zero — enough to flip resolveFee's Rule A
// (`netAmount > 0` => return lane) from the correct exchange lane to the
// return lane, undercharging the outbound leg entirely (EUR 6.00 charged
// instead of EUR 9.50, no outbound leg billed at all).

const vgid = (n: string) => `gid://shopify/ProductVariant/${n}`;

describe("valueBasket returnPrice rounding — the fee-lane flip (F1)", () => {
  it("keeps a same-product swap on the EXCHANGE lane, not the RETURN lane, when a qty>=3 line's discount doesn't divide evenly", () => {
    // Reproduce the exact storage path: Shopify's raw line, discount
    // allocated against the LINE not the unit, run through the real
    // calculatePriceWithDiscount — the same function db/repository.ts feeds
    // straight into `.toString()` when the row is saved.
    const storedPrice = calculatePriceWithDiscount({
      id: "1",
      title: "T",
      price: "55.00",
      variant_id: "V1",
      variant_title: "M",
      quantity: 3,
      action: "CAMBIO",
      discount_allocations: [{ amount: "12.35" }],
      product_id: 1,
    } as OrderLineItem);

    // Genuinely unrounded — this is the value that gets stored verbatim.
    expect(storedPrice).toBeCloseTo(50.883333333333, 10);
    expect(Number.isInteger(storedPrice * 100)).toBe(false);

    // Both sizes of product 1, each with its own facts.
    const facts = factsOf(fact(11, 1), fact(12, 1));

    // A same-product SIZE swap (V1 -> V2, same product P1), stored exactly as
    // productsorder would hold it: `price` is the unrounded per-unit
    // discounted price, `.toString()`'d.
    const item = {
      action: "CAMBIO",
      confirmed: false,
      quantity: 3,
      productId: "1",
      variant_id: "11",
      new_variant_id: vgid("12"),
      price: storedPrice.toString(),
    } as unknown as OrderItem;

    const basket = valueBasket([item], facts);
    if (basket.kind !== "complete") throw new Error("incomplete");

    // A same-product swap must cost exactly what was paid: net owed is zero.
    expect(basket.netAmount).toBeCloseTo(0, 10);
    expect(basket.netAmount).toBe(0);

    const bands: CountryBands = [
      { maxGrams: UNBOUNDED_MAX_GRAMS, returnFeeCents: 600, exchangeFeeCents: 950 },
    ];
    const fee = resolveFee(sameZone(bands), basket);

    // The bug: netAmount landed a fraction of a cent ABOVE zero, so Rule A
    // ("netAmount > 0" => return) picked the return lane (feeCents 600,
    // outboundLegCents 0) instead of the exchange lane below.
    expect(fee.kind).toBe("exchange");
    expect(fee.feeCents).toBe(950);
    expect(fee.outboundLegCents).toBe(350);
    expect(fee.returnLegCents).toBe(600);
  });
});
