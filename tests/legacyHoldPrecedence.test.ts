// Hold precedence (plan Rev 3.2 — build notes): STRUCTURAL holds come before
// VALUATION holds, in every entry point that shares `legacyEligibility`.
// When a basket fails both ways at once, the hold names the structural
// failure and valuation is never reached (the facts reader is not even
// called).
//
// Each case puts the valuation failure on line 1 and the missing return line
// on line 2, so a per-line or valuation-first order would name line 1.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fact, factsOf } from "./support/facts";
import { VariantFactsUnreadable, type VariantFacts } from "@/lib/variantFacts";

vi.mock("@/lib/settlement/facts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settlement/facts")>()),
  // The return names ONLY return line 1: line 2's return line is missing.
  readReturnFacts: async () => ({
    ok: true,
    value: {
      orderGid: "gid://shopify/Order/100",
      fulfillmentByReturnLine: new Map([["gid://shopify/ReturnLineItem/1", "gid://shopify/FulfillmentLineItem/1"]]),
    },
  }),
}));

const RETURN = "gid://shopify/Return/9";
const row = (id: number, over: Record<string, unknown> = {}) =>
  ({
    id,
    orderId: "100",
    lineItemId: String(700 + id),
    productId: "1",
    title: "t",
    variant_title: "M",
    variant_id: "11",
    price: "50.00",
    quantity: 1,
    changed: false,
    action: "DEVOLUCIÓN",
    confirmed: true,
    return_id: RETURN,
    return_line_item_id: `gid://shopify/ReturnLineItem/${id}`,
    refunded: false,
    credit: false,
    reason: null,
    notes: null,
    new_variant_id: null,
    ...over,
  }) as any;

const order = { id: "100", shipping_country: "Spain", returnMethod: "CORREOS" } as any;
const reads: string[][] = [];
const depsWith = (facts: () => VariantFacts) => ({
  feeTable: async () => ({ "*": [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }] }) as any,
  variantFacts: async (ids: string[]) => {
    reads.push(ids);
    return facts();
  },
});

beforeEach(() => {
  reads.length = 0;
});

describe("structural holds come before valuation holds", () => {
  it("missing return line + an unpriceable line → return-line-missing, facts never read", async () => {
    const { legacyTerms } = await import("@/lib/settlement/legacyTerms");
    // Line 1's original (variant 13) is not in Shopify: unpriceable on its own.
    const basket = [row(1, { variant_id: "13" }), row(2)];
    const deps = depsWith(() => factsOf(fact(11, 1, { price: "60.00", grams: 400 })));
    expect(await legacyTerms(order, basket, deps)).toEqual({ ok: false, held: "return-line-missing:2" });
    expect(reads).toEqual([]);
  });

  it("missing return line + unreadable facts → return-line-missing, facts never read", async () => {
    const { legacyTerms } = await import("@/lib/settlement/legacyTerms");
    const deps = depsWith(() => {
      throw new VariantFactsUnreadable("transport: 502");
    });
    expect(await legacyTerms(order, [row(1), row(2)], deps)).toEqual({ ok: false, held: "return-line-missing:2" });
    expect(reads).toEqual([]);
  });

  it("an invalid explicit amount + missing return line → return-line-missing, not invalid-input", async () => {
    const { approvedTerms } = await import("@/lib/settlement/legacyTerms");
    // Line 1's stored price is not a number: invalid-input:1 on its own.
    const basket = [row(1, { price: "abc" }), row(2)];
    const approvals = [
      { productsorderId: 1, amountCents: 1000 },
      { productsorderId: 2, amountCents: 1000 },
    ];
    expect(await approvedTerms(basket, approvals)).toEqual({ ok: false, held: "return-line-missing:2" });
  });

  it("a missing approval + missing return line → return-line-missing, not not-approved", async () => {
    const { approvedTerms } = await import("@/lib/settlement/legacyTerms");
    // No approval for line 1: not-approved:1 on its own.
    expect(await approvedTerms([row(1), row(2)], [{ productsorderId: 2, amountCents: 1000 }])).toEqual({
      ok: false,
      held: "return-line-missing:2",
    });
  });

  it("control: with every return line present, the valuation holds surface", async () => {
    const { approvedTerms } = await import("@/lib/settlement/legacyTerms");
    const one = [row(1, { price: "abc" })];
    expect(await approvedTerms(one, [{ productsorderId: 1, amountCents: 1000 }])).toEqual({
      ok: false,
      held: "invalid-input:1",
    });
    expect(await approvedTerms([row(1)], [])).toEqual({ ok: false, held: "not-approved:1" });
  });
});
