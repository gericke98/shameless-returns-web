// A priced basket and the terms the wizard would show for it, for proposal
// and submit tests (lib/submissionProposal.ts, lib/shownTerms.ts).
import type { ValuedLine } from "@/lib/basket";
import type { FeeLegs } from "@/lib/fees";
import type { PricedBasket } from "@/lib/loadBasket";
import type { ReturnMethod } from "@/lib/returnMethods";
import { tenderFromIsCredit } from "@/lib/selectionTerms";
import { termsFor } from "./agreed";
import { shownTermsOf, type ShownTerms } from "@/lib/shownTerms";

/** A valued line; an exchange's replacement is `gid://shopify/ProductVariant/<9000 + id>` on its row. */
export const valued = (id: number, returnedCents: number, replacementCents = 0, quantity = 1): ValuedLine => ({
  id,
  action: replacementCents ? "CAMBIO" : "DEVOLUCIÓN",
  quantity,
  returnedCents,
  replacementCents,
});

export const replacementGidOf = (id: number) => `gid://shopify/ProductVariant/${9000 + id}`;

/** A complete valuation of `lines`, with an order whose rows carry each line's identity. */
export function pricedBasket(
  lines: ValuedLine[],
  opts: {
    legs?: FeeLegs;
    grams?: number;
    order?: Record<string, unknown>;
    /** Each exchange row's saved replacement; `replacementGidOf` by default. */
    replacementOf?: (id: number) => string;
  } = {}
): PricedBasket {
  const returned = lines.reduce((s, l) => s + l.returnedCents, 0);
  const replacement = lines.reduce((s, l) => s + l.replacementCents, 0);
  return {
    order: {
      shippingCountry: "ES",
      products: lines.map((l) => ({
        id: l.id,
        lineItemId: `li${l.id}`,
        new_variant_id: l.action === "CAMBIO" ? (opts.replacementOf ?? replacementGidOf)(l.id) : null,
        reason: null,
        notes: null,
      })),
      ...opts.order,
    } as unknown as PricedBasket["order"],
    facts: new Map(),
    valuation: {
      kind: "complete",
      hasItems: lines.length > 0,
      results: lines.map((line) => ({ ok: true as const, id: line.id, line, grams: 0 })),
      lines,
      returnPrice: returned / 100,
      exchangePrice: replacement / 100,
      netAmount: (returned - replacement) / 100,
      netCents: returned - replacement,
      grams: opts.grams ?? 500,
    },
    legs: opts.legs ?? ({} as FeeLegs),
  };
}

/**
 * The terms the wizard shows for `loaded` (wizardContext.tsx): the same
 * selectionTerms → shownTermsOf path. With no payout chosen where one is
 * owed there are no terms on screen; the cash terms stand in, since the
 * server refuses `payout-required` before it compares anything.
 */
export function shownFor(loaded: PricedBasket, isCredit: boolean | null, method: ReturnMethod): ShownTerms {
  const terms = termsFor(loaded.valuation, loaded.legs, method, tenderFromIsCredit(isCredit) ?? "refund");
  const rows = new Map(
    ((loaded.order.products ?? []) as Array<{ id: number; new_variant_id: string | null }>).map((r) => [Number(r.id), r])
  );
  return shownTermsOf(terms.agreement!, method, (id) => rows.get(id)?.new_variant_id);
}

/** Terms of a well-formed shape, for tests where what was shown does not matter (the comparison is mocked away or never reached). */
export const SOME_SHOWN_TERMS: ShownTerms = {
  method: "CORREOS",
  tender: "refund",
  returnLegCents: 500,
  outboundLegCents: 0,
  feeCents: 500,
  payoutCents: 2500,
  netCents: 2500,
  lines: [{ productsorderId: 1, action: "DEVOLUCIÓN", quantity: 1, replacementVariantGid: null, returnedCents: 3000, replacementCents: 0 }],
};
