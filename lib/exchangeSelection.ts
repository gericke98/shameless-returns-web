// The exchange picker's selection rules (app/[id]/components/dialogForm.tsx),
// as pure functions of the line, the garment being returned and the catalogue.
//
// The picker used to hold these as effects that wrote state after every
// render (persisted selection → state, "seed the defaults" → state). They are
// values computed from props, so they are computed: once when the dialog opens
// (its content mounts per open, keyed by line), and in the event handler that
// switches a line to an exchange.

import type { Product } from "@/types";
import { isOfferedProduct } from "@/lib/replacementCatalogue";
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
 * What the picker has chosen. One value, because the product shown, the size
 * shown and the variant submitted must never disagree.
 */
export type ExchangeSelection = {
  product: Product | null;
  /** What `setLineSelection` saves as the replacement; "" = nothing chosen. */
  variantId: string;
  size: string;
};

/** `product` at its first offered size, or with nothing chosen when it has none. */
export function selectionIn(product: Product | null): ExchangeSelection {
  const variant = product ? firstOfferedVariant(product) : undefined;
  return variant
    ? { product, variantId: variant.id, size: variant.title }
    : { product, variantId: "", size: "" };
}

type Line = {
  action: string | null;
  variant_title: string;
  new_variant_id: string | null;
  new_variant_title: string | null;
};

/** The garment being returned, when it is a real catalogue product. */
const originalOf = (original: Product | null | undefined) => (original?.id ? original : null);

/**
 * The selection the picker opens on.
 *
 * A persisted replacement is kept while offered; otherwise the first offered
 * size of the same product; otherwise nothing. A persisted id the catalogue no
 * longer has leaves nothing chosen. With nothing persisted, an exchange starts
 * on the original garment at its first offered size, and a return chooses
 * nothing until it is switched to an exchange (`seedExchange`).
 */
export function openingSelection(
  line: Line,
  original: Product | null | undefined,
  catalogue: Product[]
): ExchangeSelection {
  if (line.new_variant_id) {
    const persisted = productOwningVariant(catalogue, line.new_variant_id);
    if (!persisted) return { product: originalOf(original), variantId: "", size: line.variant_title };
    const variant = persisted.variants.edges.find((v) => v.node.id === line.new_variant_id)!.node;
    if (offered(persisted, variant)) {
      return { product: persisted, variantId: variant.id, size: line.new_variant_title || variant.title };
    }
    return selectionIn(persisted);
  }
  if (line.action === ACTIONS.CHANGE) return selectionIn(originalOf(original));
  return { product: originalOf(original), variantId: "", size: line.variant_title };
}

/**
 * The selection after the customer switches the line to an exchange: the
 * original garment at its first offered size, only when nothing is chosen
 * yet. A persisted replacement or anything the customer chose is kept.
 */
export function seedExchange(
  current: ExchangeSelection,
  line: Pick<Line, "new_variant_id">,
  original: Product | null | undefined
): ExchangeSelection {
  if (line.new_variant_id || current.variantId) return current;
  return selectionIn(originalOf(original));
}
