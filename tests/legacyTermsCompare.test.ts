// Rev 3 R7: the read-only comparison of legacy baskets, old code vs V2
// (lib/settlement/legacyTermsCompare.ts, driven by scripts/compare-legacy-terms.ts).
import { describe, expect, it } from "vitest";
import { compareLegacyBasket } from "@/lib/settlement/legacyTermsCompare";
import { legacyValuedTerms } from "@/lib/settlement/legacyTerms";
import type { VariantFacts } from "@/lib/variantFacts";
import type { OrderItem } from "@/types";
import { CASE_313055, case313055Facts, fact, factsOf, orderLine, pgid, vgid } from "./support/facts";
import type { Product } from "@/types";

const C = CASE_313055;
const FEES = { "*": [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }] };
const ORDER = { shippingCountry: "Spain", shippingZip: "28013", returnMethod: null } as any;

const offered = (product: number, variant: number, price: string, grams: number | null): Product =>
  ({
    id: pgid(product), title: `P${product}`, status: "ACTIVE", handle: "", description: "",
    images: { edges: [] }, image: { src: "" },
    variants: { edges: [{ node: { id: vgid(variant), title: "M", price, inventoryQuantity: 1, grams } }] },
  }) as unknown as Product;

// The ACTIVE offer list: the DRAFT Garnet is not in it.
const CATALOGUE = [offered(C.hoodie.product, C.hoodie.variant, C.hoodie.list, C.hoodie.grams), offered(C.orange.product, C.orange.variant, C.orange.list, C.orange.grams)];
const garnet = orderLine({ id: 1, productId: C.garnet.product, variant: C.garnet.variant, price: C.garnet.paid, action: "CAMBIO", replacement: C.orange.variant, confirmed: true });
const hoodie = orderLine({ id: 2, productId: C.hoodie.product, variant: C.hoodie.variant, price: C.hoodie.paid, action: null });

/** Admission's own V2 result for an eligible basket (the census passes exactly this). */
const v2 = (basket: OrderItem[], facts: VariantFacts, tender: "refund" | "credit") =>
  legacyValuedTerms(
    ORDER,
    basket as any,
    { tender, fulfillmentOf: new Map(basket.map((r) => [String(r.return_line_item_id), "gid://shopify/FulfillmentLineItem/1"])) },
    { feeTable: async () => FEES, variantFacts: async () => facts }
  );

describe("compareLegacyBasket", () => {
  it("#313055 as a legacy basket: the old code's 3701 (the hoodie's median) next to V2's 2660", async () => {
    const c = compareLegacyBasket({
      order: ORDER, basket: [garnet], all: [garnet, hoodie], catalogue: CATALOGUE,
      feeTable: FEES, tender: "refund", current: await v2([garnet], case313055Facts(), "refund"),
    });
    expect(c.old.bases).toEqual({ 1: "median" });
    expect(c.old.lines).toEqual([{ id: 1, action: "CAMBIO", returnedCents: 2660, replacementCents: 3701 }]);
    // The old code weighed the DRAFT Garnet at the 500 g fallback.
    expect(c.old.grams).toBe(500);
    expect(c.current).toMatchObject({
      ok: true,
      terms: { grams: 450, netCents: -850, lines: [{ id: 1, returnedCents: 2660, replacementCents: 2660 }] },
    });
    expect(c.differs).toBe(true);
  });

  it("a basket V2 cannot value is shown with its hold and EVERY failing line", async () => {
    const ret = { ...hoodie, action: "DEVOLUCIÓN" } as OrderItem;
    const gone = { ...ret, id: 3, variant_id: "99999" } as OrderItem;
    const c = compareLegacyBasket({
      order: ORDER, basket: [ret, gone], all: [ret, gone], catalogue: CATALOGUE,
      feeTable: FEES, tender: "refund",
      current: await v2([ret, gone], factsOf(fact(C.hoodie.variant, C.hoodie.product, { price: C.hoodie.list, grams: null })), "refund"),
    });
    expect(c.current).toEqual({
      ok: false,
      held: "unpriceable:weight-absent",
      failures: [`2:original:weight-absent:${vgid(C.hoodie.variant)}`, `3:original:original-absent:${vgid(99999)}`],
    });
    expect(c.differs).toBe(true);
  });

  it("equal terms are reported as equal (they still go to D4: equal is not evidence of agreement)", async () => {
    const ret = { ...hoodie, action: "DEVOLUCIÓN" } as OrderItem;
    const c = compareLegacyBasket({
      order: ORDER, basket: [ret], all: [ret], catalogue: CATALOGUE,
      feeTable: FEES, tender: "credit",
      current: await v2([ret], factsOf(fact(C.hoodie.variant, C.hoodie.product, { price: C.hoodie.list, grams: C.hoodie.grams })), "credit"),
    });
    expect(c.differs).toBe(false);
    expect(c.current).toMatchObject({ ok: true, terms: { tender: "credit", owedCents: c.old.owedCents } });
  });
});
