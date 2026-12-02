// Preconditions a lifecycle step and lifecycle recovery must read the SAME way
// (T7 §3). SQL only, over aliases the caller names.
//
// NOT "use server". Imports nothing request-bound.
import { sql, type SQL } from "drizzle-orm";

/**
 * B10: Correos gave us this shipment's label PDF — a `return_labels` row of the
 * shipment `sh`'s parcel (F4-4a R3-8: labels belong to the registration), filed
 * by this shipment, of its order. Used by the `labelStored` step before
 * `notify:label`, and by recovery, which leaves a CORREOS shipment whose label
 * is confirmed-and-applied but not on file to a human until one is stored.
 */
export const labelOnFile = (sh: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM return_labels l
               WHERE l.registration_id = ${sh}.registration_id AND l.shipment_id = ${sh}.id
                 AND l.order_id = ${sh}.order_id)`;
