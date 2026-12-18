// The customer's agreement for one submission, in integer cents.
//
// Pure: no db, no env. The portal total, the Stripe charge and the stored
// agreement are all read from this one function, so what the customer is shown,
// what Stripe takes and what settlement later owes cannot drift apart. Before
// it, three call sites each re-derived "fee, then ×1.15", and settlement
// derived a fourth answer of its own.
import type { ValuedLine } from "@/lib/basket";
import { allocateCents, percentCents, sumCents } from "@/lib/exactMoney";

/** Stripe refuses a EUR charge below this, so a smaller shortfall is waived. */
export const STRIPE_MINIMUM_CENTS = 50;

/** Store credit is paid at 115% of the cash value. */
const CREDIT_PERCENT = 115;

export type Tender = "refund" | "credit";

export type AgreementLine = ValuedLine & {
  /** This line's share of what we owe the customer, in tender cents. */
  readonly payCents: number;
  /** This line's share of what Stripe charged; CAMBIO lines only. */
  readonly stripeFundedCents: number;
};

export type Agreement = {
  readonly tender: Tender;
  readonly returnLegCents: number;
  readonly outboundLegCents: number;
  /** The fee actually taken: a self-booked return pays the outbound leg only. */
  readonly chargedFeeCents: number;
  readonly returnedValueCents: number;
  readonly replacementValueCents: number;
  /** returned − replacement − charged fee. Positive: we owe the customer. */
  readonly netCents: number;
  readonly stripeChargeCents: number;
  /** A shortfall under Stripe's minimum, not collected. */
  readonly waivedCents: number;
  /** What we owe, in tender cents (credit already at 115%). */
  readonly owedCents: number;
  /**
   * owed − Σ line pay. 0 for every agreement built since rev 4.5 (F6: the
   * exact allocation gives out every cent); a submission persisted before it
   * may still hold one, which settlement pays (lib/settlement/plan.ts).
   */
  readonly residualCents: number;
  readonly lines: readonly AgreementLine[];
};

/**
 * Cash cents → store-credit cents at 115%, rounded half up, exact
 * (lib/exactMoney.ts `percentCents`). Null when the credit does not fit an
 * integer column (plan rev 4.5 F2): the agreement is then refused.
 */
export function creditTotal(netCents: number): number | null {
  return percentCents(netCents, CREDIT_PERCENT);
}

/** Why no agreement exists: an amount it would hold does not fit an integer column (plan rev 4.5 F2). */
export type AgreementRefusal = { readonly ok: false; readonly reason: "invalid-input" };

export type AgreementOutcome = { readonly ok: true; readonly agreement: Agreement } | AgreementRefusal;

/**
 * The customer's agreement, every amount through the exact-money layer
 * (lib/exactMoney.ts): the totals are checked sums, credit is an exact
 * percentage, and owed and Stripe-funded cents are allocated exactly to the
 * lines by their stable ids (plan rev 4.5 F6) — every cent given out, so the
 * submission keeps no residual of its own. `invalid-input` when any amount
 * does not fit the integer columns it is stored in.
 */
export function buildAgreement(input: {
  lines: readonly ValuedLine[];
  returnLegCents: number;
  outboundLegCents: number;
  /** resolveFee's feeCents: both legs, before the self-booked subtraction. */
  feeCents: number;
  selfBooked: boolean;
  tender: Tender;
}): AgreementOutcome {
  const refused: AgreementRefusal = { ok: false, reason: "invalid-input" };
  const { lines, tender } = input;
  const chargedFeeCents = input.selfBooked ? input.outboundLegCents : input.feeCents;
  const returnedValueCents = sumCents(lines.map((l) => l.returnedCents));
  const replacementValueCents = sumCents(lines.map((l) => l.replacementCents));
  // What leaves the customer's side of the ledger: replacements and the fee.
  const costCents = replacementValueCents === null ? null : sumCents([replacementValueCents, chargedFeeCents]);
  if (returnedValueCents === null || replacementValueCents === null || costCents === null) return refused;
  // Both operands fit an integer column, so their difference is exact in a double.
  const netCents = returnedValueCents - costCents;

  const shortfall = netCents < 0 ? -netCents : 0;
  const stripeChargeCents = shortfall >= STRIPE_MINIMUM_CENTS ? shortfall : 0;
  const waivedCents = shortfall - stripeChargeCents;

  const owedCents = netCents > 0 ? (tender === "credit" ? creditTotal(netCents) : netCents) : 0;
  if (owedCents === null) return refused;

  // Owed money is shared by EVERY returned line, exchanged ones included: a
  // cheaper swap is owed its difference (Santi, 30 Oct).
  const pay = allocateCents(
    owedCents,
    lines.map((l) => ({ id: l.id, weight: l.returnedCents }))
  );
  // What Stripe took funds the replacements, in proportion to their price.
  // A charge on a basket with no replacement funds none (`unallocated`).
  const funded = allocateCents(
    stripeChargeCents,
    lines.map((l) => ({ id: l.id, weight: l.replacementCents }))
  );
  if (pay === null || funded === null) return refused;

  return {
    ok: true,
    agreement: {
      tender,
      returnLegCents: input.returnLegCents,
      outboundLegCents: input.outboundLegCents,
      chargedFeeCents,
      returnedValueCents,
      replacementValueCents,
      netCents,
      stripeChargeCents,
      waivedCents,
      owedCents,
      // 0 whenever anything is owed: owed > 0 needs Σ returned > 0.
      residualCents: pay.unallocated,
      lines: lines.map((line) => ({
        ...line,
        payCents: pay.shares.get(line.id)!,
        stripeFundedCents: funded.shares.get(line.id)!,
      })),
    },
  };
}

/**
 * The single number the portal shows as the total, in euros: what the
 * customer gets back (in tender units) when positive, what they PAY when
 * negative — the real Stripe charge (plan rev 4.1 #5), so a 1–49 c shortfall
 * the server waives (`waivedCents`) shows the free path it will take, not a
 * charge that never happens. Accounting net is unchanged. Credit applies only
 * to money coming BACK — it never inflates a charge, which the old
 * `totalPrice * 1.15` did on a negative total.
 */
export function shownTotalEuros(agreement: Agreement): number {
  if (agreement.netCents > 0) return agreement.owedCents / 100;
  return agreement.stripeChargeCents === 0 ? 0 : -agreement.stripeChargeCents / 100;
}
