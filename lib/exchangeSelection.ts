// The exchange picker's selection rules (app/[id]/components/dialogForm.tsx),
// as pure functions of the line, the garment being returned and the catalogue.
//
// The picker used to hold these as effects that wrote state after every
// render (persisted selection → state, "seed the defaults" → state). Now:
//   - state holds only what was CHOSEN, as ids (`ExchangeChoice`);
//   - what is SHOWN and SUBMITTED is derived from that choice and the CURRENT
//     catalogue on every render (`resolveChoice`), so a refreshed catalogue
//     moves a sold-out size the same way the opening rule does, and the size
//     shown is always the variant submitted;
//   - the choice is reset from the line when its persisted selection changes
//     (`openingChoice`, reconciled during render in dialogForm.tsx), and seeded
//     in the event handler that switches a line to an exchange (`seedExchange`).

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
 * What the customer (or the line's persisted selection) chose: ids only.
 * Never a Product object — a refreshed catalogue must be read, not a stale copy.
 */
export type ExchangeChoice = {
  productId: string | null;
  /** The chosen variant; "" = none. */
  variantId: string;
  /** The size label shown while no variant is chosen. */
  label: string;
};

/**
 * What the picker shows and submits, derived from a choice and the current
 * catalogue. One value, because the product shown, the size shown and the
 * variant submitted must never disagree.
 */
export type ExchangeSelection = {
  product: Product | null;
  /** What `setLineSelection` saves as the replacement; "" = nothing chosen. */
  variantId: string;
  size: string;
};

/** `product` at its first offered size, or nothing chosen when it has none. */
export function choiceIn(product: Product | null): ExchangeChoice {
  const variant = product ? firstOfferedVariant(product) : undefined;
  return { productId: product?.id ?? null, variantId: variant?.id ?? "", label: "" };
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
 * The choice the picker opens on, and resets to when the line's persisted
 * selection changes.
 *
 * A persisted replacement is chosen (resolveChoice keeps it while offered,
 * else falls back). A persisted id the catalogue no longer has leaves nothing
 * chosen on the original garment. With nothing persisted, an exchange starts on
 * the original garment at its first offered size, and a return chooses nothing
 * until it is switched to an exchange (`seedExchange`).
 */
export function openingChoice(
  line: Line,
  original: Product | null | undefined,
  catalogue: Product[]
): ExchangeChoice {
  if (line.new_variant_id) {
    const persisted = productOwningVariant(catalogue, line.new_variant_id);
    if (persisted) return { productId: persisted.id, variantId: line.new_variant_id, label: "" };
    return { productId: originalOf(original)?.id ?? null, variantId: "", label: line.variant_title };
  }
  if (line.action === ACTIONS.CHANGE) return choiceIn(originalOf(original));
  return { productId: originalOf(original)?.id ?? null, variantId: "", label: line.variant_title };
}

/**
 * What a choice shows and submits against the CURRENT catalogue: the chosen
 * variant while it is offered (labelled with the line's persisted title when
 * it is the persisted one); otherwise the first offered size of the same
 * product in size order; otherwise nothing.
 */
export function resolveChoice(
  choice: ExchangeChoice,
  line: Pick<Line, "new_variant_id" | "new_variant_title">,
  original: Product | null | undefined,
  catalogue: Product[]
): ExchangeSelection {
  const product = choice.productId
    ? catalogue.find((p) => p.id === choice.productId) ??
      (originalOf(original)?.id === choice.productId ? originalOf(original) : null)
    : null;
  if (!product || !choice.variantId) return { product, variantId: "", size: choice.label };

  const variant = product.variants.edges.find((v) => v.node.id === choice.variantId)?.node;
  if (variant && offered(product, variant)) {
    const persistedTitle = variant.id === line.new_variant_id ? line.new_variant_title : null;
    return { product, variantId: variant.id, size: persistedTitle || variant.title };
  }
  const fallback = firstOfferedVariant(product);
  return fallback
    ? { product, variantId: fallback.id, size: fallback.title }
    : { product, variantId: "", size: "" };
}

/**
 * The choice after the customer switches the line to an exchange: the
 * original garment at its first offered size, only when nothing is chosen
 * (shown) yet. A persisted replacement or anything the customer chose is kept.
 */
export function seedExchange(
  current: ExchangeChoice,
  shown: ExchangeSelection,
  line: Pick<Line, "new_variant_id">,
  original: Product | null | undefined
): ExchangeChoice {
  if (line.new_variant_id || shown.variantId) return current;
  return choiceIn(originalOf(original));
}
