// Basket valuation: ONE pure contract (V2, rev 3 R2) for the portal, the
// server's agreement and legacy admission.
//
// Inputs are the order lines (each by its stable `productsorder.id`) and the
// facts of the exact variants they name (lib/variantFacts.ts), by canonical
// GID. Nothing here reads the offer list, the order median or a default
// weight: a fact that is needed and missing makes that line `unpriceable`
// with a typed reason, and a basket with any such line is `incomplete` and
// exposes NO aggregate money — so no fee, agreement or checkout can be built
// from it.
//
// Pure module: no db, no env, no server-only imports. The DB-backed wrapper is
// lib/loadBasket.ts.
import type { OrderItem } from "@/types";
import { productGid } from "@/lib/shopifyIds";
import { factKey, factOf, type VariantFacts } from "@/lib/variantFacts";
import { replacementCents, type LineFailure } from "@/lib/replacementPricing";
import { decimalCents, roundHalfUp, sumCents, toCents, type CentsFraction } from "@/lib/exactMoney";

/** One basket line, valued in integer cents. */
export type ValuedLine = {
  /** `productsorder.id`, the line's stable identity. */
  readonly id: number;
  readonly action: string;
  readonly quantity: number;
  /** What this line is worth coming back: its whole line total. */
  readonly returnedCents: number;
  /** What its replacement costs, whole line; 0 unless CAMBIO. */
  readonly replacementCents: number;
};

/** One line's own valuation: its value and the parcel weight it adds, or why it has none. */
export type LineValuation =
  | { readonly ok: true; readonly id: number; readonly line: ValuedLine; readonly grams: number }
  | { readonly ok: false; readonly id: number; readonly failure: LineFailure };

/** Every selected line valued: the only shape that carries money. */
export type CompleteBasket = {
  readonly kind: "complete";
  /** Any item selected for return or exchange and not already confirmed. */
  readonly hasItems: boolean;
  readonly results: readonly LineValuation[];
  readonly lines: readonly ValuedLine[];
  readonly returnPrice: number;
  readonly exchangePrice: number;
  readonly netAmount: number;
  /** returned − replacement, in integer cents — the value money decisions use. */
  readonly netCents: number;
  /** Σ original grams × quantity: the parcel the customer ships back. */
  readonly grams: number;
};

/** At least one selected line could not be valued. No totals, on purpose. */
export type IncompleteBasket = {
  readonly kind: "incomplete";
  readonly hasItems: true;
  /** Every selected line's own result: the valued ones keep their values. */
  readonly results: readonly LineValuation[];
  readonly failures: ReadonlyArray<{ readonly id: number; readonly failure: LineFailure }>;
};

export type BasketValuation = CompleteBasket | IncompleteBasket;

/** The lines a customer is choosing now: an action, not yet confirmed. */
export function selectedLines<T extends Pick<OrderItem, "action" | "confirmed">>(items: readonly T[]): T[] {
  return items.filter((item) => item.action && !item.confirmed);
}

/** The variant ids a valuation of `lines` reads: each original, and each exchange's replacement. */
export function factIdsFor(lines: ReadonlyArray<Pick<OrderItem, "variant_id" | "new_variant_id" | "action">>): string[] {
  const ids: string[] = [];
  for (const line of lines) {
    // Every SUPPLIED id is read, blank ones included, so a malformed stored id
    // comes back as an explicit `invalid` fact instead of vanishing.
    if (line.variant_id !== null && line.variant_id !== undefined) ids.push(String(line.variant_id));
    if (line.action === "CAMBIO" && line.new_variant_id !== null && line.new_variant_id !== undefined) {
      ids.push(String(line.new_variant_id));
    }
  }
  return ids;
}

/** Value what the customer is choosing now (`selectedLines`). */
export function valueBasket(items: readonly OrderItem[], facts: VariantFacts): BasketValuation {
  return valueSelection(selectedLines(items), facts);
}

/**
 * Value exactly the lines in `active`. Settlement uses it for rows confirmed
 * before submissions existed (S2 plan, D1): the basket is the rows of one
 * Shopify return. Each line is valued on its own; no sibling is consulted.
 */
export function valueSelection(active: readonly OrderItem[], facts: VariantFacts): BasketValuation {
  const results = active.map((item) => valueLine(item, facts));
  const failures = results.flatMap((r) => (r.ok ? [] : [{ id: r.id, failure: r.failure }]));
  if (failures.length > 0) return { kind: "incomplete", hasItems: true, results, failures };

  const valued = results as Extract<LineValuation, { ok: true }>[];
  const lines = valued.map((r) => r.line);
  // Summed exactly in integer cents (lib/exactMoney.ts `sumCents`), converted
  // once. Every line is exact cents, so a same-product swap nets to exactly 0.
  // A line that fits is no proof its sum does (two €12m lines, rev 4.5 F2): a
  // total that does not fit an integer column refuses the basket, every line
  // named, before any agreement or row can be built from it. Each line keeps
  // its own valuation: it is the sum that has no value.
  const returnedCents = sumCents(lines.map((line) => line.returnedCents));
  const replacementCentsTotal = sumCents(lines.map((line) => line.replacementCents));
  if (returnedCents === null || replacementCentsTotal === null) {
    const failure: LineFailure = { reason: "invalid-input", role: "basket", variantId: null };
    return {
      kind: "incomplete",
      hasItems: true,
      results,
      failures: lines.map((line) => ({ id: line.id, failure })),
    };
  }
  return {
    kind: "complete",
    hasItems: active.length > 0,
    results,
    lines,
    returnPrice: returnedCents / 100,
    exchangePrice: replacementCentsTotal / 100,
    netAmount: (returnedCents - replacementCentsTotal) / 100,
    netCents: returnedCents - replacementCentsTotal,
    grams: valued.reduce((sum, r) => sum + r.grams, 0),
  };
}

/**
 * The paid unit price `productsorder.price` stores, as an exact fraction of a
 * cent (`P / Pd`): "26.6" → 2660/1, "10.005" → 2001/2 (1000.5 cents). THE
 * parser for stored paid units (plan rev 4.2 Q1, rev 4.3 #1) — every amount
 * derived from a paid unit starts here. Null when it is not a finite,
 * non-negative decimal: the line is `invalid-input`, never coerced.
 */
export function paidUnitFraction(price: string | number | null | undefined): CentsFraction | null {
  const parsed = decimalCents(price);
  return parsed ? { n: parsed.n, d: parsed.d } : null;
}

/** A quantity a line can be valued at: an integer of at least 1 (rev 3.1 #1). */
export function validQuantity(quantity: unknown): number | null {
  const q = Number(quantity);
  return Number.isInteger(q) && q >= 1 ? q : null;
}

/**
 * A stored line's exact total in cents: `price` is the UNROUNDED per-unit
 * price, so the total is rounded once, half-up, from the exact price ×
 * quantity — never the unit first (3101 cents over 2 units is stored
 * "15.505": 3101, not 3102; "1.005" × 1 is 101, where a float gives 100).
 * Null when the price or the quantity is not valid (never coerced to 0 or 1),
 * or when the total does not fit an integer column.
 */
export function lineTotalCents(price: string | number | null | undefined, quantity: unknown): number | null {
  const unit = paidUnitFraction(price);
  const q = validQuantity(quantity);
  if (unit === null || q === null) return null;
  return toCents(roundHalfUp(unit.n * BigInt(q), unit.d));
}

/**
 * Value one line from its own facts.
 *
 * 1. Returned value: the stored paid line total (`lineTotalCents`), exact.
 * 2. The original variant must be found, owned by the line's product (by
 *    explicit GID, rev 3 R2) and weigh something: the parcel weight is every
 *    selected original's grams × quantity, for refunds too.
 * 3. An exchange prices its replacement with `replacementCents`.
 */
export function valueLine(item: OrderItem, facts: VariantFacts): LineValuation {
  const id = Number((item as { id: unknown }).id);
  const refuse = (failure: LineFailure): LineValuation => ({ ok: false, id, failure });

  const quantity = validQuantity(item.quantity);
  const paidUnit = paidUnitFraction(item.price);
  const returnedCents = lineTotalCents(item.price, item.quantity);
  const lineProduct = productGid(item.productId);
  if (quantity === null || paidUnit === null || returnedCents === null || lineProduct === null) {
    return refuse({ reason: "invalid-input", role: "line", variantId: null });
  }

  const originalId = factKey(item.variant_id);
  // A stored order line always names its variant: none is malformed stored
  // identity, not a missing fact.
  if (originalId === null) return refuse({ reason: "invalid-input", role: "original", variantId: null });
  const original = factOf(facts, item.variant_id);
  if (original?.kind === "invalid") return refuse({ reason: "invalid-input", role: "original", variantId: originalId });
  if (!original || original.kind === "absent") {
    return refuse({ reason: "original-absent", role: "original", variantId: originalId });
  }
  if (original.productGid !== lineProduct) {
    return refuse({ reason: "ownership-mismatch", role: "original", variantId: original.variantGid });
  }
  if (original.grams === null || !Number.isFinite(original.grams) || original.grams <= 0) {
    return refuse({ reason: "weight-absent", role: "original", variantId: original.variantGid });
  }
  const grams = original.grams * quantity;

  if (item.action !== "CAMBIO") {
    return {
      ok: true,
      id,
      grams,
      line: { id, action: String(item.action), quantity, returnedCents, replacementCents: 0 },
    };
  }

  const priced = replacementCents({
    lineProductGid: lineProduct,
    paidUnit,
    quantity,
    returnedCents,
    original,
    replacementId: factKey(item.new_variant_id),
    replacement: factOf(facts, item.new_variant_id),
  });
  if (!priced.ok) return refuse(priced.failure);
  return {
    ok: true,
    id,
    grams,
    line: { id, action: "CAMBIO", quantity, returnedCents, replacementCents: priced.cents },
  };
}
