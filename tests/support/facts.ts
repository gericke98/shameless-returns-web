// Variant facts and order lines for valuation tests (lib/variantFacts.ts,
// lib/basket.ts). Ids are numeric, as Shopify's are.
import { toCompareAt, type VariantFact, type VariantFacts } from "@/lib/variantFacts";
import { shopifyMoneyCents } from "@/lib/exactMoney";
import type { OrderItem } from "@/types";

export const vgid = (n: string | number) => `gid://shopify/ProductVariant/${n}`;
export const pgid = (n: string | number) => `gid://shopify/Product/${n}`;

/** A found variant: price in euros (string, as Shopify sends it), grams, status. */
export function fact(
  variant: string | number,
  product: string | number,
  opts: {
    price?: string | null;
    grams?: number | null;
    status?: string;
    title?: string;
    /** Shopify's compareAtPrice as sent: a Money string, or null (none, the default). */
    compareAt?: string | null;
  } = {}
): Extract<VariantFact, { kind: "found" }> {
  const price = opts.price === undefined ? "55.00" : opts.price;
  return {
    kind: "found",
    variantGid: vgid(variant),
    productGid: pgid(product),
    status: opts.status ?? "ACTIVE",
    priceCents: price === null ? null : shopifyMoneyCents(price),
    compareAt: toCompareAt(opts.compareAt === undefined ? null : opts.compareAt),
    grams: opts.grams === undefined ? 400 : opts.grams,
    productTitle: opts.title ?? `Product ${product}`,
  };
}

export const absent = (variant: string | number): VariantFact => ({ kind: "absent", variantGid: vgid(variant) });

/** Facts keyed the way readVariantFacts keys them. */
export function factsOf(...facts: VariantFact[]): VariantFacts {
  const out = new Map<string, VariantFact>();
  for (const f of facts) out.set(f.kind === "invalid" ? f.id : f.variantGid, f);
  return out;
}

let nextId = 1;
/** A productsorder row with only what valuation reads; `variant_id` bare as stored. */
export function orderLine(o: {
  id?: number;
  productId: string | number;
  variant: string | number;
  price: string;
  quantity?: number;
  action?: string | null;
  replacement?: string | number | null;
  confirmed?: boolean;
}): OrderItem {
  return {
    id: o.id ?? nextId++,
    productId: String(o.productId),
    variant_id: String(o.variant),
    price: o.price,
    quantity: o.quantity ?? 1,
    action: o.action === undefined ? "CAMBIO" : o.action,
    new_variant_id: o.replacement === null || o.replacement === undefined ? null : vgid(o.replacement),
    confirmed: o.confirmed ?? false,
  } as unknown as OrderItem;
}

/**
 * Order #313055 (Álvaro), synthetic ids with the real numbers: Garnet
 * Crewneck L (product now DRAFT, list 55.00, paid 26.60), Block Grey Zipper
 * Hoodie L (ACTIVE, list 72.00, paid 48.45); he exchanges the Garnet for the
 * Orange Crewneck M (ACTIVE, 55.00).
 */
export const CASE_313055 = {
  orderId: "13300000313055",
  garnet: { product: 9100, variant: 91001, list: "55.00", paid: "26.60", grams: 450 },
  hoodie: { product: 9200, variant: 92001, list: "72.00", paid: "48.45", grams: 700 },
  orange: { product: 9300, variant: 93002, list: "55.00", grams: 450 },
};

export function case313055Facts(): VariantFacts {
  const c = CASE_313055;
  return factsOf(
    fact(c.garnet.variant, c.garnet.product, { price: c.garnet.list, grams: c.garnet.grams, status: "DRAFT", title: "Garnet Crewneck" }),
    fact(c.hoodie.variant, c.hoodie.product, { price: c.hoodie.list, grams: c.hoodie.grams, title: "Block Grey Zipper Hoodie" }),
    fact(c.orange.variant, c.orange.product, { price: c.orange.list, grams: c.orange.grams, title: "Orange Crewneck" })
  );
}
