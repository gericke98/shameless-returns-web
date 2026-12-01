// The exchange picker's selection rules (app/[id]/components/dialogForm.tsx),
// as pure functions of the line, the garment being returned and the catalogue.
//
// The picker used to hold these as effects that wrote state after every
// render (persisted selection → state, "seed the defaults" → state). Now:
//   - state holds the customer's INTENT, never a result (`ExchangeIntent`):
//     "the saved variant", "the first offered size of this product", "this
//     variant", or "nothing yet";
//   - what is SHOWN and SUBMITTED is resolved from that intent against the
//     CURRENT catalogue on every render (`resolveIntent`): a variant that
//     appears, sells out, restocks or is renamed is followed, and the size
//     shown is always the label of the variant submitted;
//   - the intent is reset from the line when its saved selection changes
//     (`openingIntent`, reconciled during render in dialogForm.tsx), and seeded
//     in the event handler that switches a line to an exchange (`seedExchange`).

import type { Product } from "@/types";
import { isOfferedProduct } from "@/lib/replacementCatalogue";
import { productGid } from "@/lib/shopifyIds";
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

/** Size names as Shopify spells them, smallest first. */
const SIZE_ORDER = [
  "X-Small", "XS", "Extra Small",
  "Small", "S",
  "Medium", "M",
  "Large", "L",
  "Extra large", "XL", "Extra Large",
  "XXL", "2XL", "Double Extra Large",
  "XXXL", "3XL", "Triple Extra Large",
];

/** The first offered variant in size order; sizes not in SIZE_ORDER come after, in catalogue order. */
export function firstOfferedVariant(product: Product): Variant | undefined {
  const rank = (title: string) => {
    const i = SIZE_ORDER.indexOf(title);
    return i === -1 ? Number.POSITIVE_INFINITY : i;
  };
  return [...product.variants.edges]
    .sort((a, b) => {
      const [ra, rb] = [rank(a.node.title), rank(b.node.title)];
      return ra === rb ? 0 : ra < rb ? -1 : 1;
    })
    .find((v) => offered(product, v.node))?.node;
}

/** The catalogue product owning a variant id (exact id match), if any. */
export const productOwningVariant = (
  catalogue: Product[],
  variantId: string | null | undefined
): Product | undefined =>
  variantId ? catalogue.find((p) => p.variants.edges.some((v) => v.node.id === variantId)) : undefined;

/**
 * What the customer wants, as ids. Never a resolved result: it is resolved
 * against the current catalogue on every render.
 */
export type ExchangeIntent =
  /** The line's saved replacement. */
  | { kind: "persisted"; variantId: string }
  /** The first offered size of this product (a product GID), whatever is offered right now. */
  | { kind: "auto"; productId: string | null }
  /** This size of this product. */
  | { kind: "picked"; productId: string; variantId: string }
  /** No replacement asked for (a return not yet switched to an exchange). */
  | { kind: "none" };

/**
 * What the picker shows and submits. `variant` is the one variant both the
 * size select shows (its id is the select's value, its title the label) and
 * the form submits; null = nothing: the placeholder is shown, "" submitted.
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
  if (line.action === ACTIONS.CHANGE) return { kind: "auto", productId: originalId(line) };
  return { kind: "none" };
}

/** `variant` while it is offered, else the first offered size of `product` in size order, else nothing. */
const offeredOrFirst = (product: Product, variant: Variant | undefined): ExchangeSelection => ({
  product,
  variant: variant && offered(product, variant) ? variant : firstOfferedVariant(product) ?? null,
});

/**
 * Resolve an intent against the CURRENT catalogue. A product is looked up by
 * id in the catalogue, then in `loaded` (the original garment as the page
 * loaded it, null when it was not) when the ids match:
 *   - persisted: the product owning the saved variant; that variant while
 *     offered, else the fallback. Not found: nothing chosen on the original
 *     garment — and recovered as soon as the catalogue has it.
 *   - auto: the first offered size of the product, re-resolved, so a restock
 *     (or the product arriving in refreshed props) fills it.
 *   - picked: that variant while offered, else the fallback.
 *   - none: nothing chosen on the original garment.
 */
export function resolveIntent(
  intent: ExchangeIntent,
  line: Pick<Line, "productId">,
  loaded: Product | null | undefined,
  catalogue: Product[]
): ExchangeSelection {
  const byId = (id: string | null) =>
    id ? catalogue.find((p) => p.id === id) ?? (loaded?.id === id ? loaded : null) : null;
  const originalNow = byId(originalId(line));
  const variantIn = (product: Product, id: string) =>
    product.variants.edges.find((v) => v.node.id === id)?.node;

  switch (intent.kind) {
    case "persisted": {
      const owner =
        productOwningVariant(catalogue, intent.variantId) ??
        productOwningVariant(originalNow ? [originalNow] : [], intent.variantId);
      if (!owner) return { product: originalNow, variant: null };
      return offeredOrFirst(owner, variantIn(owner, intent.variantId));
    }
    case "auto": {
      const product = byId(intent.productId);
      return { product, variant: product ? firstOfferedVariant(product) ?? null : null };
    }
    case "picked": {
      const product = byId(intent.productId);
      if (!product) return { product: null, variant: null };
      return offeredOrFirst(product, variantIn(product, intent.variantId));
    }
    case "none":
      return { product: originalNow, variant: null };
  }
}

/**
 * The intent after the customer switches the line to an exchange: the first
 * offered size of the original garment when no replacement was asked for yet.
 * A saved replacement or anything the customer chose is kept.
 */
export function seedExchange(current: ExchangeIntent, line: Pick<Line, "productId">): ExchangeIntent {
  return current.kind === "none" ? { kind: "auto", productId: originalId(line) } : current;
}
