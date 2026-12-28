import "server-only";
// The order's live returns as the order page and the customer's cancel read
// them (F4-2 §4, R3, R4): one entry per submission that owns its lines, with
// its shipment's parcel registration (status, locator, carrier) and whether
// any of its tracking attempts says the parcel was posted. Nothing here reads
// the legacy `orders.return_method / locator / return_status` columns.
import { sql, type SQL } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { ownsItsLines } from "@/lib/submissionStates";
import { attemptDispatched } from "@/lib/trackingAttemptStates";
import type { CancellableReturn } from "@/lib/cancelEligibility";
import type { VerifiedSubmission } from "@/lib/server/identity";

export type LiveReturn = CancellableReturn & {
  submissionId: string;
  locator: string | null;
  carrier: string | null;
  carrierUrl: string | null;
};

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

function select(where: SQL) {
  return sql`
    SELECT s.id, s.state, s.return_method, r.status, r.status_exception, r.locator, r.carrier, r.carrier_url,
           (EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = s.id)
            OR EXISTS (SELECT 1 FROM settlement_holds h
                        WHERE h.submission_id = s.id AND (h.resolved_at IS NULL OR h.resolution = 'manual'))) AS settling,
           EXISTS (SELECT 1 FROM tracking_attempts t WHERE t.shipment_id = sh.id AND ${attemptDispatched(sql`t`)}) AS posted
      FROM return_submissions s
      LEFT JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
      LEFT JOIN parcel_registrations r ON r.id = sh.registration_id
     WHERE ${where}
     ORDER BY s.created_at, s.id`;
}

const toLive = (r: any): LiveReturn => ({
  submissionId: String(r.id),
  state: String(r.state),
  method: String(r.return_method),
  settling: r.settling === true,
  registrationStatus: r.status ? String(r.status) : null,
  registrationException: r.status_exception ? String(r.status_exception) : null,
  attemptDispatched: r.posted === true,
  locator: r.locator ? String(r.locator) : null,
  carrier: r.carrier ? String(r.carrier) : null,
  carrierUrl: r.carrier_url ? String(r.carrier_url) : null,
});

/** Every live return of the order, oldest first. The page's caller checked the session. */
export async function liveReturnsOf(orderId: string): Promise<LiveReturn[]> {
  return rowsOf(await readQuery(select(sql`s.order_id = ${orderId} AND ${ownsItsLines(sql`s`)}`))).map(toLive);
}

/** The named submission, as a cancel reads it (bound to its order). Null when it owns no lines. */
export async function liveReturnOf(sub: VerifiedSubmission): Promise<LiveReturn | null> {
  const [row] = rowsOf(
    await readQuery(select(sql`s.id = ${sub.id} AND s.order_id = ${sub.orderId} AND ${ownsItsLines(sql`s`)}`))
  );
  return row ? toLive(row) : null;
}
