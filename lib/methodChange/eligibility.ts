// Change-method C2 + R2-6 + R2-8 + R2-9 + R3-8 items 2/7: whether a change
// may proceed, as ONE SQL expression evaluated where the answer is decided —
// under the R3-5 locks by the request and by the payment application, and
// lock-free by the preview. It answers the first refusal code that applies
// (lib/methodChange/refusals.ts), or NULL.
//
// Every clause reads Postgres, with the database's clock for the pickup date
// (Europe/Madrid calendar days). The facts Postgres cannot hold are passed in:
// Amphora's answer about the frozen return (read by id before the
// transaction), and whether the caller's expectations match what the
// snapshot gave.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { methodChangeable } from "@/lib/submissionStates";
import { attemptDispatched } from "@/lib/trackingAttemptStates";
import { selfNoticeInFlight } from "./commit";
import { PICKUP_MIN_DAYS, PICKUP_MIN_DAYS_PAY_LINK } from "./refusals";
import { changeLive } from "./states";

export type EligibilityInput = {
  submissionId: string;
  orderId: string;
  /** The frozen target (R2-8); null where the snapshot had none. */
  shipmentId: string | null;
  registrationId: string | null;
  amphoraReturnId: string | null;
  /** The agreement version (`admission_seq`) the money was computed from. */
  agreementVersion: number | null;
  requestedDate: string;
  /** Whether the pickup must allow for a pay link (the request, not the payment application). */
  payLinkLeadTime: boolean;
  /** The change this decision is about, when it already exists (not counted as another live one). */
  self: string | null;
  /** Facts from outside Postgres. */
  amphoraNotPending: boolean;
  stateChanged: boolean;
  moneyMismatch: boolean;
};

/** The Europe/Madrid calendar date today, by the database's clock. */
export const madridToday = sql`(now() AT TIME ZONE 'Europe/Madrid')::date`;

/** `SELECT refusal` for one submission: one row (the submission exists) or none. */
export function refusalQuery(i: EligibilityInput): SQL {
  const date = sql`${i.requestedDate}::date`;
  const self = i.self ? sql`AND mc.id <> ${i.self}::uuid` : sql``;
  return sql`
    SELECT CASE
      WHEN NOT ${methodChangeable(sql`s`)} THEN 'not-accepted'
      WHEN s.return_method <> 'SELF' THEN 'not-self'
      WHEN s.holder IS NOT NULL THEN 'held'
      WHEN EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = s.id) THEN 'settlement-started'
      WHEN EXISTS (SELECT 1 FROM method_changes mc WHERE mc.submission_id = s.id AND ${changeLive(sql`mc`)} ${self})
        THEN 'change-in-progress'
      WHEN sh.id IS NULL OR sh.cancelled_at IS NOT NULL OR r.id IS NULL OR r.state <> 'live' THEN 'parcel-not-live'
      WHEN r.amphora_return_id IS NULL
        OR NOT EXISTS (SELECT 1 FROM shipment_effects e WHERE e.shipment_id = sh.id AND e.kind = 'amphora_create'
                         AND (e.state = 'confirmed' OR (e.state = 'resolved' AND e.resolution = 'confirmed')))
        THEN 'not-registered'
      WHEN EXISTS (SELECT 1 FROM return_shipments o2 WHERE o2.registration_id = r.id AND o2.id <> sh.id) THEN 'shared-parcel'
      WHEN sh.id IS DISTINCT FROM ${i.shipmentId}::uuid OR r.id IS DISTINCT FROM ${i.registrationId}::uuid
        OR r.amphora_return_id IS DISTINCT FROM ${i.amphoraReturnId}::text THEN 'membership-changed'
      -- cm-plan N1 R2-2: one collection request per parcel, ever (whatever its state).
      WHEN EXISTS (SELECT 1 FROM collection_requests cr WHERE cr.registration_id = r.id) THEN 'collection-already-requested'
      WHEN EXISTS (SELECT 1 FROM tracking_attempts t WHERE t.shipment_id = sh.id AND ${attemptDispatched(sql`t`)}) THEN 'parcel-moving'
      WHEN ${selfNoticeInFlight(sql`sh`)} THEN 'self-notice-in-flight'
      WHEN ${i.amphoraNotPending}::boolean THEN 'amphora-not-pending'
      WHEN ${i.stateChanged}::boolean THEN 'state-changed'
      WHEN s.admission_seq IS DISTINCT FROM ${i.agreementVersion}::int OR ${i.moneyMismatch}::boolean THEN 'price-changed'
      WHEN ${date} < ${madridToday} + ${PICKUP_MIN_DAYS}::int THEN 'pickup-too-soon'
      WHEN ${i.payLinkLeadTime}::boolean AND ${date} < ${madridToday} + ${PICKUP_MIN_DAYS_PAY_LINK}::int
        THEN 'pickup-too-soon-for-pay-link'
      WHEN extract(isodow FROM ${date}) IN (6, 7) THEN 'pickup-weekend'
    END AS refusal
      FROM return_submissions s
      LEFT JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
      LEFT JOIN parcel_registrations r ON r.id = sh.registration_id AND r.order_id = s.order_id
     WHERE s.id = ${i.submissionId} AND s.order_id = ${i.orderId}`;
}
