// What a CONFIRMED line shows (V5, rev 3 R6, rev 3.1 #2). Pure, client-safe.
//
// A confirmed line is never revalued live: its amount is a historical fact,
// and today's Shopify prices are not evidence of it. It shows:
//   - "agreed": the amounts its portal-accepted submission persisted;
//   - "operator-settled": its submission was built by settlement, not quoted
//     to the customer (provenance 'legacy' — the legacy admission's
//     calculation or Santi's approved amounts — or a 'reconciled' record).
//     Those replacement amounts are accounting constructions, so none is
//     shown as the customer's quote;
//   - "unavailable": no submission holds it (a legacy row not yet admitted).

export type ConfirmedAmount =
  | { readonly kind: "agreed"; readonly returnedCents: number; readonly replacementCents: number }
  | { readonly kind: "operator-settled" }
  | { readonly kind: "unavailable" };

/** One submission line that names the row by its CURRENT Shopify return line. */
export type ConfirmedSubmissionRow = {
  productsorderId: number;
  state: string;
  provenance: string;
  returnedCents: number;
  replacementCents: number;
  /** Santi's approval (settlement_approvals) names this line in this submission. */
  approved: boolean;
};

const RANK: Record<ConfirmedAmount["kind"], number> = { unavailable: 0, "operator-settled": 1, agreed: 2 };

function amountOf(r: ConfirmedSubmissionRow): ConfirmedAmount {
  if (r.state === "accepted" && r.provenance === "agreed") {
    return { kind: "agreed", returnedCents: r.returnedCents, replacementCents: r.replacementCents };
  }
  if (r.state === "reconciled" || r.approved) return { kind: "operator-settled" };
  return { kind: "unavailable" };
}

/** Per productsorder id; a row with no entry is "unavailable". A portal agreement wins, then an operator's settlement. */
export function confirmedAmountsOf(rows: readonly ConfirmedSubmissionRow[]): Record<number, ConfirmedAmount> {
  const out: Record<number, ConfirmedAmount> = {};
  for (const r of rows) {
    const next = amountOf(r);
    const held = out[r.productsorderId];
    if (!held || RANK[next.kind] > RANK[held.kind]) out[r.productsorderId] = next;
  }
  return out;
}

export function confirmedAmountOf(amounts: Readonly<Record<number, ConfirmedAmount>>, productsorderId: number): ConfirmedAmount {
  return amounts[productsorderId] ?? { kind: "unavailable" };
}
