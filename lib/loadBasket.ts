// Server-only wrapper around lib/basket.ts. Separate file because importing
// db/queries.ts pulls in the Shopify Node adapter and the Neon client, which
// must not be dragged into unit tests or client bundles.
import { getOrderById, readVariantFacts } from "@/db/queries";
import { getFeeTable } from "@/db/fees";
import { factIdsFor, selectedLines, valueBasket, type BasketValuation, type CompleteBasket } from "@/lib/basket";
import { feeLegsForOrder } from "@/lib/feeLegs";
import type { FeeLegs } from "@/lib/fees";
import type { VariantFacts } from "@/lib/variantFacts";
import type { OrderItem } from "@/types";

export type LoadedBasket = {
  order: NonNullable<Awaited<ReturnType<typeof getOrderById>>>;
  /** The exact facts of every selected original and replacement, read once. */
  facts: VariantFacts;
  valuation: BasketValuation;
  /** Both legs from ONE read of the fee table. */
  legs: FeeLegs;
};

/** A loaded basket whose every selected line was valued: the only one money is built from. */
export type PricedBasket = LoadedBasket & { valuation: CompleteBasket };

/**
 * Load an order and value its current selection ONCE (V4): the facts of the
 * selected lines' exact variants — every original and every chosen
 * replacement, read directly, never from the offer list — and one fee table.
 * Null if the order is gone. Throws `VariantFactsUnreadable` when Shopify
 * cannot answer; never a fallback.
 */
export async function loadBasket(orderId: string): Promise<LoadedBasket | null> {
  const order = await getOrderById(orderId);
  if (!order) return null;

  const items = order.products as OrderItem[];
  const facts = await readVariantFacts(factIdsFor(selectedLines(items)));
  const valuation = valueBasket(items, facts);
  const legs = feeLegsForOrder(await getFeeTable(), order);
  return { order, facts, valuation, legs };
}
