// The exchange picker's selection rules (app/[id]/components/dialogForm.tsx),
// as pure functions of the line, the garment being returned and the catalogue.
//
// The picker used to hold these as effects that wrote state after every
// render (persisted selection → state, "seed the defaults" → state). Now:
//   - state holds the customer's INTENT, never a result (`ExchangeIntent`):
//     "the saved variant", "this product, no size chosen yet", "this
//     variant", or "nothing yet";
//   - a size is never chosen FOR the customer: no first-size default. An
//     unchosen size is explicit (`variant: null`), so nothing is priced or
//     submitted until the customer picks one, and a saved or picked size that
//     stops being offered must be chosen again (rev 3 R3);
//   - what is SHOWN and SUBMITTED is resolved from that intent against the
//     CURRENT catalogue on every render (`resolveIntent`): a variant that
//     appears, sells out, restocks or is renamed is followed, and the size
//     shown is always the label of the variant submitted;
//   - the intent is reset from the line when its saved selection changes
//     (`openingIntent`, reconciled during render in dialogForm.tsx), and seeded
//     in the event handler that switches a line to an exchange (`seedExchange`).

import type { Product } from "@/types";
import { isOfferedProduct } from "@/lib/replacementCatalogue";
import { productGid, variantGid } from "@/lib/shopifyIds";
import { ACTIONS } from "@/placeholder";

type Variant = Product["variants"]["edges"][number]["node"];

/**
 * What the picker lets the customer choose: a product the server offers
 * (`isOfferedProduct`, ACTIVE), in a size Shopify's mirror shows in stock.
 * The stock number is a DISPLAY HINT only (FX decision 2): the server checks
 * Amphora at save and at submit and refuses what it cannot ship
 * (`replacement-unavailable`, `stock-unreadable`).
 */
export const offered = (product: Product, variant: { inventoryQuantity: number }) =>
  isOfferedProduct({ productStatus: product.status }) && variant.inventoryQuantity > 0;

/** The product owning a variant, matched by canonical variant GID (a bare saved id and its GID are the same variant). */
export const productOwningVariant = (
  catalogue: Product[],
  variantId: string | null | undefined
): Product | undefined => {
  const wanted = variantGid(variantId);
  return wanted ? catalogue.find((p) => p.variants.edges.some((v) => variantGid(v.node.id) === wanted)) : undefined;
};

/**
 * The products the picker offers from — THE offer authority, one product per
 * product id (plan rev 4.5 F3): the catalogue's (the offer list), else the
 * page-loaded original's (`loaded`: each line's garment as the page read it,
 * once per product, which may be outside the offer list's pages).
 * `resolveIntent` looks products up here, and the wizard projects each
 * variant's offer facts from exactly these products, so a size is priced
 * from the product the picker shows — never from a second read of it that
 * happens to come later in an array.
 */
export function offerProducts(
  catalogue: readonly Product[],
  loaded: ReadonlyArray<Product | null | undefined>
): Product[] {
  const key = (p: Product) => productGid(p.id) ?? p.id;
  const byId = new Map<string, Product>();
  for (const p of catalogue) if (!byId.has(key(p))) byId.set(key(p), p);
  for (const p of loaded) if (p && !byId.has(key(p))) byId.set(key(p), p);
  return Array.from(byId.values());
}

/**
 * What the customer wants, as ids. Never a resolved result: it is resolved
 * against the current catalogue on every render.
 */
export type ExchangeIntent =
  /** The line's saved replacement. */
  | { kind: "persisted"; variantId: string }
  /** This product (a product GID), no size chosen yet. */
  | { kind: "product"; productId: string | null }
  /** This size of this product. */
  | { kind: "picked"; productId: string; variantId: string }
  /** No replacement asked for (a return not yet switched to an exchange). */
  | { kind: "none" };

/**
 * What the picker shows and submits. `variant` is the one variant both the
 * size select shows (its id is the select's value, its title the label) and
 * the form submits; null = no size chosen: the placeholder is shown, nothing
 * is priced, and the exchange cannot be confirmed until one is picked.
 */
export type ExchangeSelection = {
  product: Product | null;
  variant: Variant | null;
};

type Line = {
  /** The product the line was bought as (bare id, `productsorder.product_id`): the original garment's stable identity. */
  productId: string;
  action: string | null;
  new_variant_id: string | null;
};

/**
 * The original garment's identity, from the line itself — never from the id
 * of whatever product object was loaded for it, which may be missing.
 */
const originalId = (line: Pick<Line, "productId">) => productGid(line.productId);

/** The intent the picker opens on, and resets to when the line's saved selection changes. */
export function openingIntent(line: Line): ExchangeIntent {
  if (line.new_variant_id) return { kind: "persisted", variantId: line.new_variant_id };
  if (line.action === ACTIONS.CHANGE) return { kind: "product", productId: originalId(line) };
  return { kind: "none" };
}

/** `variant` while it is offered; otherwise no size: the customer must choose again. */
const offeredOrNone = (product: Product, variant: Variant | undefined): ExchangeSelection => ({
  product,
  variant: variant && offered(product, variant) ? variant : null,
});

/**
 * Resolve an intent against the CURRENT catalogue. A product is looked up by
 * id in `offerProducts(catalogue, [loaded])`: the catalogue's, else `loaded`
 * (the original garment as the page loaded it, null when it was not):
 *   - persisted: the product owning the saved variant (canonical id match);
 *     that variant while offered, else no size — chosen again. Not found:
 *     nothing chosen on the original garment, recovered as soon as the
 *     catalogue has it.
 *   - product: that product, no size chosen.
 *   - picked: that variant while offered, else no size.
 *   - none: nothing chosen on the original garment.
 */
export function resolveIntent(
  intent: ExchangeIntent,
  line: Pick<Line, "productId">,
  loaded: Product | null | undefined,
  catalogue: Product[]
): ExchangeSelection {
  const products = offerProducts(catalogue, [loaded]);
  const byId = (id: string | null) => {
    const wanted = id ? productGid(id) ?? id : null;
    return wanted ? products.find((p) => (productGid(p.id) ?? p.id) === wanted) ?? null : null;
  };
  const originalNow = byId(originalId(line));
  const variantIn = (product: Product, id: string) => {
    const wanted = variantGid(id);
    return wanted ? product.variants.edges.find((v) => variantGid(v.node.id) === wanted)?.node : undefined;
  };

  switch (intent.kind) {
    case "persisted": {
      const owner = productOwningVariant(products, intent.variantId);
      if (!owner) return { product: originalNow, variant: null };
      return offeredOrNone(owner, variantIn(owner, intent.variantId));
    }
    case "product":
      return { product: byId(intent.productId), variant: null };
    case "picked": {
      const product = byId(intent.productId);
      if (!product) return { product: null, variant: null };
      return offeredOrNone(product, variantIn(product, intent.variantId));
    }
    case "none":
      return { product: originalNow, variant: null };
  }
}

/**
 * The intent after the customer switches the line to an exchange: the
 * original garment, no size chosen, when no replacement was asked for yet.
 * A saved replacement or anything the customer chose is kept.
 */
export function seedExchange(current: ExchangeIntent, line: Pick<Line, "productId">): ExchangeIntent {
  return current.kind === "none" ? { kind: "product", productId: originalId(line) } : current;
}
