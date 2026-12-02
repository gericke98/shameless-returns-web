import "server-only";
// F4-4a R3-5: the one lock order, everywhere —
//   submission → shipment(s) ORDER BY id → registration → effect / command → ops rows.
// The prefixes for writers that start from a REGISTRATION (the observer, an
// operator command) or from an ADMISSION (a submission and the parcels its
// rows travel in). The lifecycle's own prefix (one submission, its shipment,
// its parcel) is lib/lifecycle/effects.ts `lifecycleLockPrefix`; a
// cancellation's is lib/server/submissionScope.ts `claimForCancellation`.
import { sql, type SQL } from "drizzle-orm";

/**
 * An observer or operator acting on one registration: its live member
 * submissions ORDER BY id, their shipments ORDER BY id, then the registration.
 */
export function registrationLocks(registrationId: string): SQL[] {
  return [
    sql`SELECT s.id FROM return_submissions s
         WHERE s.id IN (SELECT sh.submission_id FROM return_shipments sh WHERE sh.registration_id = ${registrationId})
         ORDER BY s.id FOR UPDATE`,
    sql`SELECT sh.id FROM return_shipments sh
         WHERE sh.registration_id = ${registrationId}
         ORDER BY sh.id FOR UPDATE`,
    sql`SELECT r.id FROM parcel_registrations r WHERE r.id = ${registrationId} FOR UPDATE`,
  ];
}

/**
 * An admission: the submission (whose CAS row it updates), its shipment(s),
 * then the LIVE parcels its admitted rows travel in, ORDER BY id — before the
 * reservations those rows take (the capacity trigger re-takes the same
 * registration lock, already held).
 */
export function admissionLocks(submissionId: string, pos: readonly number[]): SQL[] {
  const ids = sql`${`{${pos.map((p) => Number(p)).join(",")}}`}::int[]`;
  return [
    sql`SELECT s.id FROM return_submissions s WHERE s.id = ${submissionId} FOR UPDATE`,
    sql`SELECT sh.id FROM return_shipments sh WHERE sh.submission_id = ${submissionId} ORDER BY sh.id FOR UPDATE`,
    sql`SELECT r.id FROM parcel_registrations r
         WHERE r.id IN (SELECT l.registration_id FROM parcel_lines l
                         WHERE l.productsorder_id = ANY (${ids}) AND l.registration_state = 'live')
         ORDER BY r.id FOR UPDATE`,
  ];
}
