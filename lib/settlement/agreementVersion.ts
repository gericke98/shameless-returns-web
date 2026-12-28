// R2-1 (change-method plan rev 2): an accepted submission's agreement is
// VERSIONED by `return_submissions.admission_seq`.
//
// Settlement loads the agreement (submission totals, each line's `pay_cents`
// and `stripe_funded_cents`, the residual) BEFORE it takes any lock, plans its
// operations from those amounts, and admits them with ONE compare-and-set on
// the `admission_seq` it loaded (ledger.ts insertAdmission). So every writer
// that changes the money after acceptance must advance that same sequence in
// the SAME statement as the money: a worker that loaded the old amounts then
// loses its CAS and writes nothing, and its next run reads the new ones.
//
// This is that statement. It rewrites the totals, every line's share and the
// residual from a NEW agreement (lib/agreement.ts buildAgreement over the
// submission's frozen inputs) and bumps `admission_seq`, or raises (RG001) and
// writes nothing:
//   - the submission is not this order's, has a settlement operation (money
//     already admitted is never re-priced), or the agreement's tender differs;
//   - the agreement's lines are not exactly the submission's lines with their
//     frozen quantity and values (a different basket is a different return).
// The caller runs it inside its own transaction, after its locks (R3-5).
// `onlyIf` (change-method C4): a condition the caller's earlier statement in
// the same transaction decided — the rewrite and its assertions apply only
// when it holds, so a refusal that statement persisted is not rolled back.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import type { Agreement } from "@/lib/agreement";

/** The RG001 message prefix the rewrite raises with (the caller reads which guard refused). */
export const AGREEMENT_REWRITE_REFUSED = "agreement-rewrite-refused";

export function rewriteAgreementStatement(sub: { id: string; orderId: string }, a: Agreement, onlyIf: SQL = sql`true`): SQL {
  const lines = a.lines.map((l) => ({
    productsorder_id: l.id,
    quantity: l.quantity,
    returned_cents: l.returnedCents,
    replacement_cents: l.replacementCents,
    pay_cents: l.payCents,
    stripe_funded_cents: l.stripeFundedCents,
  }));
  return sql`
    WITH v AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) AS v(
        productsorder_id integer, quantity integer, returned_cents integer, replacement_cents integer,
        pay_cents integer, stripe_funded_cents integer)
    ),
    s AS (
      UPDATE return_submissions
         SET return_leg_cents = ${a.returnLegCents}, outbound_leg_cents = ${a.outboundLegCents},
             charged_fee_cents = ${a.chargedFeeCents}, returned_value_cents = ${a.returnedValueCents},
             replacement_value_cents = ${a.replacementValueCents}, net_cents = ${a.netCents},
             stripe_charge_cents = ${a.stripeChargeCents}, waived_cents = ${a.waivedCents},
             owed_cents = ${a.owedCents}, residual_cents = ${a.residualCents},
             admission_seq = admission_seq + 1
       WHERE id = ${sub.id} AND order_id = ${sub.orderId}
         AND tender = ${a.tender}
         AND NOT EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = return_submissions.id)
         AND (${onlyIf})
      RETURNING id
    ),
    l AS (
      UPDATE submission_lines sl
         SET pay_cents = v.pay_cents, stripe_funded_cents = v.stripe_funded_cents
        FROM s, v
       WHERE sl.submission_id = s.id AND sl.productsorder_id = v.productsorder_id
         AND sl.quantity = v.quantity AND sl.returned_cents = v.returned_cents
         AND sl.replacement_cents = v.replacement_cents
      RETURNING sl.productsorder_id
    )
    SELECT assert_true(NOT (${onlyIf}) OR (SELECT count(*) FROM s) = 1,
                       ${`${AGREEMENT_REWRITE_REFUSED}:submission:${sub.id}`}),
           assert_true(NOT (${onlyIf})
                         OR ((SELECT count(*) FROM l) = ${lines.length}
                             AND (SELECT count(*) FROM submission_lines x WHERE x.submission_id = ${sub.id}) = ${lines.length}),
                       ${`${AGREEMENT_REWRITE_REFUSED}:lines:${sub.id}`})`;
}
