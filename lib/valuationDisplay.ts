// How the portal words a line it cannot value, and names a replacement.
// Pure, client-safe; every surface uses these, so they cannot disagree.
import type { Dictionary } from "@/lib/i18n";
import type { UnpriceableReason } from "@/lib/replacementPricing";
import { productOwningVariant } from "@/lib/exchangeSelection";
import { factOf, type VariantFacts } from "@/lib/variantFacts";
import type { OrderItem, Product } from "@/types";
import { valueLine, type LineValuation } from "@/lib/basket";
import type { ConfirmedAmount } from "@/lib/confirmedAmounts";

/**
 * A replacement that is gone, no longer offered or not chosen can simply be chosen again
 * (D1); any other missing fact needs a person, so the customer is asked to
 * write in. Refunds included: the copy names the item, not an exchange.
 */
export function unpriceableNote(t: Dictionary, reason: UnpriceableReason): string {
  return reason === "replacement-absent" || reason === "replacement-not-offerable" || reason === "replacement-unselected"
    ? t.valuation.lineReselect
    : t.valuation.lineUnpriceable;
}

/**
 * The product a saved replacement belongs to, for its image and title: the
 * offer list's product when it is there; otherwise only the title its direct
 * facts carry (a replacement past the offer list's page limits, R6).
 */
export function replacementDisplay(
  catalogue: Product[],
  facts: VariantFacts,
  variantId: string | null | undefined
): { product: Product | null; title: string | null; productGid: string | null } {
  const product = productOwningVariant(catalogue, variantId) ?? null;
  if (product) return { product, title: product.title, productGid: product.id };
  const fact = factOf(facts, variantId);
  return fact?.kind === "found"
    ? { product: null, title: fact.productTitle, productGid: fact.productGid }
    : { product: null, title: null, productGid: null };
}

/**
 * What a line's card shows for its replacement: a confirmed line its persisted
 * amount or the reason there is none (R6, rev 3.1 #2), never a live revaluation;
 * a selected line its own valuation or the reason it has none.
 */
export function lineAmountView(
  t: Dictionary,
  line: { confirmed: boolean | null; action: string | null },
  valuation: LineValuation | undefined,
  confirmed: ConfirmedAmount
): { replacementCents: number | null; note: string | null } {
  if (line.confirmed) {
    if (confirmed.kind === "agreed") return { replacementCents: confirmed.replacementCents, note: null };
    return {
      replacementCents: null,
      note: confirmed.kind === "operator-settled" ? t.valuation.settledByOperator : t.valuation.amountUnavailable,
    };
  }
  if (!valuation) return { replacementCents: null, note: null };
  if (!valuation.ok) return { replacementCents: null, note: unpriceableNote(t, valuation.failure.reason) };
  return { replacementCents: line.action === "CAMBIO" ? valuation.line.replacementCents : null, note: null };
}

/**
 * The picker's price for ONE size: this line exchanged for that exact variant,
 * valued from the facts exactly as the submit will be (V3, R3). No size, no price.
 */
export function sizePriceView(
  t: Dictionary,
  line: OrderItem,
  variantId: string | null | undefined,
  facts: VariantFacts
): { replacementCents: number | null; note: string | null } {
  if (!variantId) return { replacementCents: null, note: null };
  const valued = valueLine({ ...line, action: "CAMBIO", new_variant_id: variantId }, facts);
  if (!valued.ok) return { replacementCents: null, note: unpriceableNote(t, valued.failure.reason) };
  return { replacementCents: valued.line.replacementCents, note: null };
}
