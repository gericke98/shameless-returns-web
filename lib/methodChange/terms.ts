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
import { buildAgreement, type Agreement, type Tender } from "@/lib/agreement";
import type { ValuedLine } from "@/lib/basket";

export type FrozenInputs = {
  tender: Tender;
  returnLegCents: number;
  outboundLegCents: number;
  /** The stored agreement's charged fee and Stripe charge (the old terms). */
  chargedFeeCents: number;
  stripeChargeCents: number;
  lines: ReadonlyArray<{ id: number; action: string; quantity: number; returnedCents: number; replacementCents: number }>;
};

/** How the collection's difference is settled (R2-4), decided from the two agreements' Stripe charges. */
export const CHANGE_SETTLEMENTS = [
  /** The Stripe charge is unchanged: what we owe the customer shrinks by the new fee, in its own tender units. */
  "deduct",
  /** The Stripe charge rises: the customer pays the difference by a Stripe Checkout link before anything changes. */
  "pay-link",
] as const;
export type ChangeSettlement = (typeof CHANGE_SETTLEMENTS)[number];

export type ChangeTerms = {
  oldChargedFeeCents: number;
  newChargedFeeCents: number;
  settlement: ChangeSettlement;
  /** What the pay link charges; 0 for a deduction. */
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
  const rise = agreement.stripeChargeCents - f.stripeChargeCents;
  // A collection never costs less than self-shipping: a lower Stripe charge
  // means the stored agreement is not what these inputs give — never guessed.
  if (rise < 0) {
    throw new Error(`the collection agreement charges ${agreement.stripeChargeCents} < the stored ${f.stripeChargeCents}`);
  }
  return {
    oldChargedFeeCents: f.chargedFeeCents,
    newChargedFeeCents: agreement.chargedFeeCents,
    settlement: rise === 0 ? "deduct" : "pay-link",
    amountCents: rise,
    agreement,
  };
}
