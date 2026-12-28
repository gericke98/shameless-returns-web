// What a CONFIRMED line shows (V5, rev 3 R6, rev 3.1 #2). Pure, client-safe.
//
// A confirmed line is never revalued live: its amount is a historical fact,
// and today's Shopify prices are not evidence of it. Its record is the
// standing submissions that name the row by its CURRENT Shopify return line
// (lib/server/confirmedAmounts.ts), each with its own id. It shows:
//   - "agreed": its ONE accepted owner is a portal agreement
//     (provenance 'agreed'): the amounts that agreement persisted;
//   - "operator-settled": a person settled it — its one accepted owner is a
//     legacy submission Santi explicitly approved this line in
//     (settlement_approvals, lib/settlement/ledger.ts `approvalsOf`), and/or a
//     reconciliation record (state 'reconciled') names it;
//   - "operator-approved": its one accepted owner is a legacy submission
//     whose terms an operator APPROVED for this line (W4,
//     legacy_terms_approvals, plan rev 4.3 #7) and the line is not settled
//     yet: no amount is shown (the stated amount is not a customer quote);
//     once the ledger settles the line it shows "operator-settled";
//   - "unavailable": nothing the customer was quoted is on record — no
//     submission names it, or only settlement's AUTOMATIC legacy calculation
//     does (provenance 'legacy', no approval), which is an accounting
//     construction, not a quote and not an operator's decision;
//   - "ambiguous": the record does not establish one owner — two accepted
//     submissions name the row (the invariant lib/settlement/ledger.ts
//     `submissionOfRow` refuses), or its sources say different things (a
//     portal agreement and a reconciliation record). No amount is shown and
//     none is chosen: never by rank, never by the order rows were read in.

import { isReconciledState, isSettlementEligible } from "@/lib/submissionStates";

export type ConfirmedAmount =
  | { readonly kind: "agreed"; readonly returnedCents: number; readonly replacementCents: number }
  | { readonly kind: "operator-settled" }
  | { readonly kind: "operator-approved" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "ambiguous" };

/** One submission line that names the row by its CURRENT Shopify return line. */
export type ConfirmedSubmissionRow = {
  productsorderId: number;
  /** The submission's id: its identity, kept so ownership is decided by it. */
  submissionId: string;
  state: string;
  provenance: string;
  returnedCents: number;
  replacementCents: number;
  /** Santi's approval (settlement_approvals) names this line in this submission. */
  approved: boolean;
  /** An operator's approval of this line's terms (W4, legacy_terms_approvals) in this submission. */
  termsApproved: boolean;
  /** The submission line is settled (`settled_at`). */
  settled: boolean;
};

/** One row's record → what it shows. */
function resolve(rows: readonly ConfirmedSubmissionRow[]): ConfirmedAmount {
  const accepted = new Map<string, ConfirmedSubmissionRow>();
  let reconciled = false;
  for (const r of rows) {
    if (isSettlementEligible(r.state)) accepted.set(r.submissionId, r);
    else if (isReconciledState(r.state)) reconciled = true;
  }
  if (accepted.size > 1) return { kind: "ambiguous" };

  // What each source says, then whether they all say the same thing.
  const verdicts: ConfirmedAmount[] = [];
  const owner = Array.from(accepted.values())[0];
  if (owner) {
    if (owner.provenance === "agreed") {
      verdicts.push({ kind: "agreed", returnedCents: owner.returnedCents, replacementCents: owner.replacementCents });
    } else if (owner.approved) {
      verdicts.push({ kind: "operator-settled" });
    } else if (owner.termsApproved) {
      verdicts.push({ kind: owner.settled ? "operator-settled" : "operator-approved" });
    } else {
      verdicts.push({ kind: "unavailable" });
    }
  }
  if (reconciled) verdicts.push({ kind: "operator-settled" });
  if (verdicts.length === 0) return { kind: "unavailable" };
  return verdicts.every((v) => v.kind === verdicts[0].kind) ? verdicts[0] : { kind: "ambiguous" };
}

/** Per productsorder id; a row with no entry is "unavailable". */
export function confirmedAmountsOf(rows: readonly ConfirmedSubmissionRow[]): Record<number, ConfirmedAmount> {
  const byRow = new Map<number, ConfirmedSubmissionRow[]>();
  for (const r of rows) byRow.set(r.productsorderId, [...(byRow.get(r.productsorderId) ?? []), r]);
  const out: Record<number, ConfirmedAmount> = {};
  for (const [id, record] of byRow) out[id] = resolve(record);
  return out;
}

export function confirmedAmountOf(amounts: Readonly<Record<number, ConfirmedAmount>>, productsorderId: number): ConfirmedAmount {
  return amounts[productsorderId] ?? { kind: "unavailable" };
}
