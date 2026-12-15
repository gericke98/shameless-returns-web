// What Shopify says about one exact variant: the facts a valuation reads.
//
// Pure — no db, no env, no network — so the page, the wizard and the server
// all project facts through the SAME mapper (`toVariantFact`).
//
// Facts are not offers. The offer (`getProducts`, ACTIVE products) says what a
// customer may CHOOSE; these say what a variant already bought, or already
// chosen, costs and weighs. Before this module the offer list was also the
// only source of facts, so a garment whose product was set to DRAFT (or past
// product 250, or past variant 50) had no price and no weight, and the
// valuation borrowed another garment's discount and a 500 g guess (#313055).
import { productGid, variantGid } from "@/lib/shopifyIds";
import type { Product } from "@/types";

export type VariantFact =
  /** Shopify returned the variant. Price and weight are each independently
   *  nullable: a refund needs no price, and a missing weight is a refusal,
   *  never a guess. */
  | {
      readonly kind: "found";
      readonly variantGid: string;
      readonly productGid: string;
      /** Shopify product status ("ACTIVE", "DRAFT", "ARCHIVED"). */
      readonly status: string | null;
      readonly priceCents: number | null;
      readonly grams: number | null;
      /** Display only (a saved replacement outside the offer list still has a
       *  name to show). No valuation reads it. */
      readonly productTitle: string | null;
    }
  /** A valid id Shopify answered with null: the variant does not exist. */
  | { readonly kind: "absent"; readonly variantGid: string }
  /** A supplied id that is not a variant id ("", "  ", "abc", a product GID):
   *  never sent to Shopify, never dropped. `id` is exactly what was supplied. */
  | { readonly kind: "invalid"; readonly id: string };

/**
 * Facts keyed by `factKey`: the canonical variant GID, or the raw supplied id
 * when it is invalid. A Map, not an object: an invalid key such as
 * "__proto__" or "toString" is an ordinary entry, never a prototype lookup,
 * and a Map crosses the server → client component boundary as itself.
 */
export type VariantFacts = ReadonlyMap<string, VariantFact>;

/**
 * The key a variant's fact is stored under: its canonical GID, else the raw
 * id exactly as supplied (so "" and "  " stay explicit, distinct entries).
 * Null only when no id was supplied at all (null/undefined): a missing
 * selection, which the caller names — it is not a malformed id.
 */
export function factKey(id: string | number | null | undefined): string | null {
  if (id === null || id === undefined) return null;
  const raw = String(id);
  return variantGid(raw.trim()) ?? raw;
}

/** The fact for `id`, or undefined when none was read for it (or no id was supplied). */
export function factOf(facts: VariantFacts, id: string | number | null | undefined): VariantFact | undefined {
  const key = factKey(id);
  return key === null ? undefined : facts.get(key);
}

/**
 * Normalise a Shopify `Weight` to grams.
 *
 * The field carries its own unit and a merchant can change it in the Shopify
 * admin at any time, so the unit is honoured rather than assumed. An
 * unrecognised unit returns null — "unknown" — instead of a wrong number.
 */
export function toGrams(weight: { value: number; unit: string } | null | undefined): number | null {
  if (!weight || typeof weight.value !== "number") return null;
  switch (weight.unit) {
    case "GRAMS":
      return weight.value;
    case "KILOGRAMS":
      return weight.value * 1000;
    case "POUNDS":
      return weight.value * 453.59237;
    case "OUNCES":
      return weight.value * 28.349523125;
    default:
      return null;
  }
}

/** A Shopify Money string ("55.00") in integer cents; null when it is not a finite, non-negative amount. */
export function priceToCents(price: unknown): number | null {
  if (price === null || price === undefined) return null;
  const text = String(price).trim();
  if (text === "") return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 100);
}

/**
 * THE fact mapper. Both the direct reader (db/queries.ts `readVariantFacts`)
 * and the offer projection (`offerFacts`) build facts with it, so a variant
 * has one shape whichever way it was read. Null when the node is malformed
 * (no variant GID or no product GID): the caller decides what that means.
 */
export function toVariantFact(node: {
  id: unknown;
  price: unknown;
  productId: unknown;
  status: unknown;
  productTitle?: unknown;
  grams: number | null | undefined;
}): Extract<VariantFact, { kind: "found" }> | null {
  const gid = typeof node.id === "string" ? variantGid(node.id) : null;
  const owner = typeof node.productId === "string" ? productGid(node.productId) : null;
  if (!gid || !owner) return null;
  const grams = typeof node.grams === "number" && Number.isFinite(node.grams) ? node.grams : null;
  return {
    kind: "found",
    variantGid: gid,
    productGid: owner,
    status: typeof node.status === "string" ? node.status : null,
    priceCents: priceToCents(node.price),
    grams,
    productTitle: typeof node.productTitle === "string" ? node.productTitle : null,
  };
}

/**
 * The offer list's variants as facts, through the same mapper. The offer query
 * already selects each variant's id, price and weight and its product's id
 * and status (db/queries.ts PRODUCT_FIELDS), so the picker can price every
 * size without a second read (rev 3 R3).
 */
export function offerFacts(products: readonly Product[]): Map<string, VariantFact> {
  const out = new Map<string, VariantFact>();
  for (const product of products) {
    for (const edge of product.variants?.edges ?? []) {
      const fact = toVariantFact({
        id: edge.node.id,
        price: edge.node.price,
        productId: product.id,
        status: product.status,
        productTitle: product.title,
        grams: edge.node.grams,
      });
      if (fact) out.set(fact.variantGid, fact);
    }
  }
  return out;
}

/** The offer projection with every directly-read fact on top: a direct read is the authority for its id (R3). */
export function withDirectFacts(offer: VariantFacts, direct: VariantFacts): VariantFacts {
  return new Map([...offer, ...direct]);
}

/**
 * Shopify could not be read, or answered something that is not an answer
 * (a node never asked for, the same node twice, a malformed node, a list of
 * the wrong length). Never a fact: the customer is told to try again.
 */
export class VariantFactsUnreadable extends Error {
  constructor(detail: string) {
    super(`variant facts unreadable: ${detail}`);
    this.name = "VariantFactsUnreadable";
  }
}
