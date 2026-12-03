import "server-only";
// Change-method R3-8 item 1: the returns of one order, for the gateway —
// read-only, by the order's Shopify id only (never by order name), ids and
// state only.
//
//   submissionId     the submission (every one the dashboard lists: proposals
//                    that were replaced or expired unpaid are not returns)
//   method           its lane (return_submissions.return_method)
//   state            its state (lib/submissionStates.ts)
//   amphoraReturnId  the Amphora return its parcel holds (the registration's,
//                    F4-4a), null before Amphora registered it
//   amphoraOrderId   the Amphora ORDER that return belongs to (R3-5), as a
//                    method change of this submission froze it from Amphora's
//                    own record of THAT return id; null when no change ever
//                    read it. Never derived from the order id.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { LaneMethod } from "@/lib/lifecycle/lanes";
import { dashboardMember, type SubmissionState } from "@/lib/submissionStates";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type OrderReturn = {
  submissionId: string;
  method: LaneMethod;
  state: SubmissionState;
  amphoraReturnId: string | null;
  amphoraOrderId: string | null;
};

/** `orderId`: the bare Shopify order id our rows store (lib/shopifyIds.ts orderIdOfGid). */
export async function returnsOfOrder(orderId: string): Promise<OrderReturn[]> {
  // amphoraOrderId: one Amphora order per Amphora return id. Two different
  // values frozen for the same return id would be a contradiction — the
  // scalar subquery then fails the read loudly instead of choosing one.
  const rows = rowsOf(
    await readQuery(sql`
      SELECT s.id, s.return_method, s.state, r.amphora_return_id,
             (SELECT DISTINCT mc.amphora_order_id FROM method_changes mc
               WHERE mc.submission_id = s.id AND mc.order_id = s.order_id
                 AND mc.amphora_return_id = r.amphora_return_id AND mc.amphora_order_id IS NOT NULL) AS amphora_order_id
        FROM return_submissions s
        LEFT JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
        LEFT JOIN parcel_registrations r ON r.id = sh.registration_id AND r.order_id = s.order_id
       WHERE s.order_id = ${orderId} AND ${dashboardMember(sql`s`)}
       ORDER BY s.created_at, s.id`)
  );
  return rows.map((r) => ({
    submissionId: String(r.id),
    method: String(r.return_method) as LaneMethod,
    state: String(r.state) as SubmissionState,
    amphoraReturnId: r.amphora_return_id ? String(r.amphora_return_id) : null,
    amphoraOrderId: r.amphora_order_id ? String(r.amphora_order_id) : null,
  }));
}
