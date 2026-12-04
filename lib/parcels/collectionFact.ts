// cm-plan N1 (K3 superseded): "collection booked" is the PARCEL's collection
// request, `confirmed` (collection_requests, drizzle/0027) — written only by
// confirmCollection from Amphora's ticket reply, for a normal AMPHORA-lane
// parcel and a method change alike — never inferred from Amphora assigning a
// carrier or a tracking number.
//
// The booking claim is the `milestone:collection` email of a non-CORREOS
// parcel ("your collection is booked for <date>",
// lib/lifecycle/providers/parcelNotify.ts). A CORREOS parcel's
// `milestone:collection` reports what Correos tracking observed (the parcel
// was admitted) and claims no booking.
//
// Every consumer reads THIS predicate:
//   - the producers (refresh's decideFacts, the Correos producer): a
//     non-CORREOS parcel's notice already exists — the request planner
//     inserted it (R3-b) — so they insert nothing new for it;
//   - the sender: a notice no request owns re-checks it under the claim (a
//     request's notice is bound to its own confirmation, parcelNotify.ts).
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";

/** The parcel (alias `r`, a parcel_registrations row) may be told its collection is booked/observed. */
export function collectionClaimable(r: SQL): SQL {
  return sql`(EXISTS (SELECT 1 FROM collection_requests cf
                       WHERE cf.registration_id = ${r}.id AND cf.order_id = ${r}.order_id AND cf.state = 'confirmed')
              OR NOT EXISTS (SELECT 1 FROM return_shipments csh
                              WHERE csh.registration_id = ${r}.id AND csh.order_id = ${r}.order_id AND csh.method <> 'CORREOS'))`;
}
