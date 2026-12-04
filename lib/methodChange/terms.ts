// Change-method C3 + R2-4: the money of SELF → AMPHORA, re-run from the
// submission's FROZEN agreement inputs — never re-priced.
//
// `buildAgreement` (lib/agreement.ts) over the stored lines (returned and
// replacement cents), the stored legs and tender, with `selfBooked=false`:
// the fee becomes both legs (lib/fees.ts resolveFee: feeCents = return leg +
// outbound leg, in every lane). Deduct vs pay is decided from the two
// agreements' Stripe obligations (R2-4), not from payout units: equal → the
// payouts shrink, in their own tender units; otherwise a pay link for the
// difference.
//
// NOT "use server". Pure.
import { buildAgreement, splitProportionally, STRIPE_MINIMUM_CENTS, type Agreement, type Tender } from "@/lib/agreement";
import type { ValuedLine } from "@/lib/basket";

export type FrozenInputs = {
  tender: Tender;
  returnLegCents: number;
  outboundLegCents: number;
  /** The stored agreement's charged fee and Stripe charge (the old terms). */
  chargedFeeCents: number;
  stripeChargeCents: number;
  waivedCents: number;
  lines: ReadonlyArray<{ id: number; action: string; quantity: number; returnedCents: number; replacementCents: number }>;
};

/** How the collection's difference is settled (R2-4, W-10), decided from the two agreements. */
export const CHANGE_SETTLEMENTS = [
  /** The Stripe charge and the waiver are unchanged: what we owe the customer shrinks by the new fee, in its own tender units. */
  "deduct",
  /** The Stripe charge rises by at least Stripe's minimum (50 cents): the customer pays exactly that by a Checkout link before anything changes. */
  "pay-link",
  /** The rise is under Stripe's minimum, or the new agreement waives more than the old: that amount is waived, never charged. */
  "waived",
] as const;
export type ChangeSettlement = (typeof CHANGE_SETTLEMENTS)[number];

export type ChangeTerms = {
  oldChargedFeeCents: number;
  newChargedFeeCents: number;
  settlement: ChangeSettlement;
  /** pay-link: what the link charges; waived: what is waived on top of the old waiver; deduct: 0. */
  amountCents: number;
  agreement: Agreement;
};

export function changeTerms(f: FrozenInputs): ChangeTerms {
  const lines: ValuedLine[] = [...f.lines]
    .sort((a, b) => a.id - b.id)
    .map((l) => ({ ...l, degraded: false }));
  const agreement = buildAgreement({
    lines,
    returnLegCents: f.returnLegCents,
    outboundLegCents: f.outboundLegCents,
    feeCents: f.returnLegCents + f.outboundLegCents,
    selfBooked: false,
    tender: f.tender,
  });
  const topUp = agreement.stripeChargeCents - f.stripeChargeCents;
  // A collection never costs less than self-shipping: a lower Stripe charge
  // means the stored agreement is not what these inputs give — never guessed.
  if (topUp < 0) {
    throw new Error(`the collection agreement charges ${agreement.stripeChargeCents} < the stored ${f.stripeChargeCents}`);
  }
  const terms = (settlement: ChangeSettlement, amountCents: number, a: Agreement): ChangeTerms => ({
    oldChargedFeeCents: f.chargedFeeCents,
    newChargedFeeCents: a.chargedFeeCents,
    settlement,
    amountCents,
    agreement: a,
  });
  if (topUp >= STRIPE_MINIMUM_CENTS) return terms("pay-link", topUp, agreement);
  if (topUp > 0) {
    // W-10: Stripe cannot take it, so it is waived — the agreement the commit
    // writes keeps the Stripe charge the customer already paid, and its
    // replacements stay funded by that charge (buildAgreement's own split).
    const funded = splitProportionally(f.stripeChargeCents, agreement.lines.map((l) => l.replacementCents));
    return terms("waived", topUp, {
      ...agreement,
      stripeChargeCents: f.stripeChargeCents,
      waivedCents: agreement.waivedCents + topUp,
      lines: agreement.lines.map((l, i) => ({ ...l, stripeFundedCents: funded.shares[i] })),
    });
  }
  // No top-up: the new agreement's own waiver (a shortfall under the minimum) may still grow.
  const moreWaived = agreement.waivedCents - f.waivedCents;
  if (moreWaived > 0) return terms("waived", moreWaived, agreement);
  return terms("deduct", 0, agreement);
}
