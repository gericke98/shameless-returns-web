// Codex code review 283822e K3: "collection booked" is an explicit PARCEL
// fact — `parcel_registrations.collection_confirmed_at / _by /
// collection_evidence` (drizzle/0026) — never inferred from Amphora assigning
// a carrier or a tracking number.
//
// The booking claim is the `milestone:collection` email of a non-CORREOS
// parcel (its copy says "your collection is scheduled",
// lib/lifecycle/providers/parcelNotify.ts). A CORREOS parcel's
// `milestone:collection` reports what Correos tracking observed (the parcel
// was admitted) and claims no booking.
//
// Every consumer reads THIS predicate:
//   - the producer: refresh loads it with the stored facts and decideFacts
//     plans `milestone:collection` only when it holds;
//   - the sender: the milestone's claim guard re-checks it under the claim.
// Writers: a change-owned parcel — ONLY confirmMethodChange (the operator's
// confirmation from Amphora's ticket reply). The normal AMPHORA lane's writer
// is pending Santi's decision (cm-plan N1) and is deliberately not built.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";

/** The parcel (alias `r`, a parcel_registrations row) may be told its collection is booked/observed. */
export function collectionClaimable(r: SQL): SQL {
  return sql`(${r}.collection_confirmed_at IS NOT NULL
              OR NOT EXISTS (SELECT 1 FROM return_shipments csh
                              WHERE csh.registration_id = ${r}.id AND csh.order_id = ${r}.order_id AND csh.method <> 'CORREOS'))`;
}
