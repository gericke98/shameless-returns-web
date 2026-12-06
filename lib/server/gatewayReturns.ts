import "server-only";
// Change-method R3-8 item 1: the returns of one order, for the gateway —
// read-only, by the order's Shopify id only (never by order name), ids and
// state only. Also the one body of a method-change command as the gateway
// answers it (`commandBody`, cm-plan G2 R2-2).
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
//   collection       cm-plan N1: the collection request of the submission's
//                    LIVE parcel, or null. Bound by stable ids only:
//                    submission → its shipment (while it travels: not
//                    cancelled) → that shipment's registration (while live) →
//                    the request on that registration. Never by order name or
//                    order id. At most one, by the schema, so nothing is
//                    picked: return_shipments.submission_id is UNIQUE, the
//                    shipment names ONE registration (registration_id NOT
//                    NULL), and collection_requests.registration_id is UNIQUE
//                    (one request per parcel, ever). Submissions sharing a
//                    parcel share its one request.
//                    {requestId, state, askTicketId (the ticket its ask wrote
//                    on; null until the ask is confirmed), amphoraOrderId (the
//                    request's frozen Amphora order), confirmedDate (only
//                    while `confirmed`), owner}.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { CollectionRequestOwner, CollectionRequestState } from "@/lib/collection/states";
import type { CommandView } from "@/lib/methodChange/command";
import type { LaneMethod } from "@/lib/lifecycle/lanes";
import { dashboardMember, type SubmissionState } from "@/lib/submissionStates";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type OrderReturn = {
  submissionId: string;
  method: LaneMethod;
  state: SubmissionState;
  amphoraReturnId: string | null;
  amphoraOrderId: string | null;
  collection: OrderReturnCollection | null;
};

export type OrderReturnCollection = {
  requestId: string;
  state: CollectionRequestState;
  askTicketId: string | null;
  amphoraOrderId: string;
  confirmedDate: string | null;
  owner: CollectionRequestOwner;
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
                 AND mc.amphora_return_id = r.amphora_return_id AND mc.amphora_order_id IS NOT NULL) AS amphora_order_id,
             c.id AS collection_request_id, c.state AS collection_state, c.ticket_id AS collection_ticket_id,
             c.amphora_order_id AS collection_amphora_order_id, c.owner AS collection_owner,
             CASE WHEN c.state = 'confirmed' THEN to_char(c.confirmed_date, 'YYYY-MM-DD') END AS collection_confirmed_date
        FROM return_submissions s
        LEFT JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
        LEFT JOIN parcel_registrations r ON r.id = sh.registration_id AND r.order_id = s.order_id
        LEFT JOIN collection_requests c
               ON c.registration_id = r.id AND c.order_id = s.order_id AND r.state = 'live' AND sh.cancelled_at IS NULL
       WHERE s.order_id = ${orderId} AND ${dashboardMember(sql`s`)}
       ORDER BY s.created_at, s.id`)
  );
  return rows.map((r) => ({
    submissionId: String(r.id),
    method: String(r.return_method) as LaneMethod,
    state: String(r.state) as SubmissionState,
    amphoraReturnId: r.amphora_return_id ? String(r.amphora_return_id) : null,
    amphoraOrderId: r.amphora_order_id ? String(r.amphora_order_id) : null,
    collection: collectionOf(r),
  }));
}

/** The request's answer, built field by field from its own columns (nothing else rides along). */
function collectionOf(r: any): OrderReturnCollection | null {
  if (!r.collection_request_id) return null;
  return {
    requestId: String(r.collection_request_id),
    state: String(r.collection_state) as CollectionRequestState,
    askTicketId: r.collection_ticket_id ? String(r.collection_ticket_id) : null,
    amphoraOrderId: String(r.collection_amphora_order_id),
    confirmedDate: r.collection_confirmed_date ? String(r.collection_confirmed_date) : null,
    owner: String(r.collection_owner) as CollectionRequestOwner,
  };
}

/**
 * A method-change command as the gateway answers it (GET
 * /api/returns/commands/{id}, and a fence that finds the command decided,
 * cm-plan G2 R2-2): the ONE body mapper, field by field from the command's view.
 */
export function commandBody(c: CommandView) {
  return {
    commandId: c.id,
    submissionId: c.submissionId,
    request: c.request,
    state: c.state,
    terminal: c.terminal,
    refusal: c.refusal,
    failure: c.failure,
    error: c.error,
    settlement: c.settlement,
    amountCents: c.amountCents,
    payUrl: c.payUrl,
    payExpiresAt: c.payExpiresAt,
    collectionRequestId: c.collectionRequestId,
    askTicketId: c.askTicketId,
    confirmedDate: c.confirmedDate,
    completion: c.completion,
    effects: c.effects,
    effectUnknown: c.effectUnknown,
  };
}
export type CommandBody = ReturnType<typeof commandBody>;
