import "server-only";
// The persisted amounts of an order's confirmed lines, for display (rev 3 R6).
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { confirmedAmountsOf, type ConfirmedAmount } from "@/lib/confirmedAmounts";

/**
 * Joined by order, submission, `productsorder_id` AND the row's current
 * Shopify return line item (the identity lib/server/submissionScope.ts
 * `rowNotHeldBySettlement` uses): a row cancelled and confirmed again shows
 * the submission of its CURRENT return, never the cancelled one's.
 * Only submissions that stand (accepted, or a reconciliation record).
 * `approved` is explicit approval membership (lib/settlement/ledger.ts
 * `approvalsOf`): the only evidence an operator settled a legacy line.
 */
/** A read for display, behind the page's own access check (like getOrderById). */
export async function readConfirmedAmounts(orderId: string): Promise<Record<number, ConfirmedAmount>> {
  const result = await readQuery(sql`
    SELECT sl.productsorder_id, s.id::text AS submission_id, s.state, s.provenance, sl.returned_cents, sl.replacement_cents,
           EXISTS (SELECT 1 FROM settlement_approvals a
                    WHERE a.submission_id = s.id AND a.productsorder_id = sl.productsorder_id) AS approved
      FROM submission_lines sl
      JOIN return_submissions s ON s.id = sl.submission_id
      JOIN productsorder p ON p.id = sl.productsorder_id
     WHERE s.order_id = ${orderId}
       AND p.order_id = ${orderId}
       AND p.confirmed IS TRUE
       AND sl.return_line_item_id IS NOT NULL
       AND sl.return_line_item_id = p.return_line_item_id
       AND s.state IN ('accepted', 'reconciled')
     ORDER BY sl.productsorder_id`);
  return confirmedAmountsOf(
    (result.rows ?? []).map((r: any) => ({
      productsorderId: Number(r.productsorder_id),
      submissionId: String(r.submission_id),
      state: String(r.state),
      provenance: String(r.provenance),
      returnedCents: Number(r.returned_cents),
      replacementCents: Number(r.replacement_cents),
      approved: r.approved === true || r.approved === "t",
    }))
  );
}
