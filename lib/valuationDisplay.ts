// How the portal words a line it cannot value, and names a replacement.
// Pure, client-safe; every surface uses these, so they cannot disagree.
import type { Dictionary } from "@/lib/i18n";
import type { UnpriceableReason } from "@/lib/replacementPricing";
import { productOwningVariant } from "@/lib/exchangeSelection";
import { factOf, type VariantFacts } from "@/lib/variantFacts";
import type { OrderItem, Product } from "@/types";
import { lineTotalCents, valueLine, type LineValuation } from "@/lib/basket";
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

/** Where a card's amounts come from. */
export type LineAmountProvenance =
  /** A confirmed line's portal agreement: what was persisted for it. */
  | "agreed"
  /** A confirmed line a person settled: no amount is shown as a quote. */
  | "operator-settled"
  /** A confirmed line whose terms an operator approved (W4), not settled yet: no amount is shown. */
  | "operator-approved"
  /** A confirmed line with nothing the customer was quoted on record. */
  | "unavailable"
  /** A confirmed line whose record names no single owner: no amount is chosen. */
  | "ambiguous"
  /** A selected line: the wizard's one valuation. */
  | "valued"
  /** A selected line the valuation refused. */
  | "unpriceable"
  /** A line not selected: what the order says was paid for it. */
  | "paid";

export type LineAmountView = {
  /** The line's returned value (whole line, cents); null when none may be shown. */
  readonly returnedCents: number | null;
  /** The replacement's amount (whole line, cents); null unless an exchange with one to show. */
  readonly replacementCents: number | null;
  readonly provenance: LineAmountProvenance;
  /** Why an amount is missing: unpriceable, settled by an operator, or not on record. */
  readonly note: string | null;
};

/**
 * What a line's card shows, both amounts and where they come from. A
 * confirmed line shows its persisted amounts or the reason there are none
 * (R6, rev 3.1 #2) — never the stored unit price and never a live
 * revaluation, whatever the catalogue holds today. A selected line shows its
 * own valuation or the reason it has none; a line not selected shows what
 * was paid for it (price × quantity, rounded once).
 */
export function lineAmountView(
  t: Dictionary,
  line: { confirmed: boolean | null; action: string | null; price: string | number | null; quantity: unknown },
  valuation: LineValuation | undefined,
  confirmed: ConfirmedAmount
): LineAmountView {
  const exchange = line.action === "CAMBIO";
  if (line.confirmed) {
    if (confirmed.kind === "agreed") {
      return {
        returnedCents: confirmed.returnedCents,
        replacementCents: exchange ? confirmed.replacementCents : null,
        provenance: "agreed",
        note: null,
      };
    }
    if (confirmed.kind === "operator-settled") {
      return { returnedCents: null, replacementCents: null, provenance: "operator-settled", note: t.valuation.settledByOperator };
    }
    // Operator-approved terms not settled yet (W4, rev 4.3 #7) and ambiguous
    // ownership show no amount; the customer is told none is on record.
    return { returnedCents: null, replacementCents: null, provenance: confirmed.kind, note: t.valuation.amountUnavailable };
  }
  if (!valuation) {
    return { returnedCents: lineTotalCents(line.price, line.quantity), replacementCents: null, provenance: "paid", note: null };
  }
  if (!valuation.ok) {
    return {
      returnedCents: null,
      replacementCents: null,
      provenance: "unpriceable",
      note: unpriceableNote(t, valuation.failure.reason),
    };
  }
  return {
    returnedCents: valuation.line.returnedCents,
    replacementCents: exchange ? valuation.line.replacementCents : null,
    provenance: "valued",
    note: null,
  };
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
