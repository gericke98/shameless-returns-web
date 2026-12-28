// K1 (Codex 283822e): THE `held` rule of the physical writers of a parcel —
// both cancellation paths (the customer's claim, lib/server/submissionScope.ts
// claimForCancellationWithPayments; the registration cancel,
// lib/parcels/ops.ts claimRegistrationCancel) and, cm-plan Q2, the reissue
// (lib/parcels/ops.ts reissue). A held submission is never cancelled or
// re-issued by any of them; each refuses it as `held`.
//
// Held means another owner has it while its outcome is open:
//   - a cancellation command holds it (`holder = 'cancellation'`, set by the
//     command's claim, released only by its rejected/refused transition;
//     cm-plan Q2) — the cancel claims already require `holder IS NULL`, so
//     for them this clause changes nothing; it is what makes reissue refuse;
//   - a method change holds it (its physical sends are in flight, R3-7);
//   - a settlement hold is open, or was settled by hand (FX §#7);
//   - cm-plan N1 R3-a: its parcel's collection ask is being sent, or its
//     send is unknown (released only by the ask's recorded outcome or an
//     operator's resolve-effect) — the parcel-level holder.
// One function, so every physical writer refuses every holder.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { heldByMethodChange } from "@/lib/methodChange/holder";
import { collectionAskInFlight } from "@/lib/collection/predicates";

/** A cancellation command holds the submission (alias `s`): its claim set the hold, and only its own end releases it. */
export const heldByCancellation = (s: SQL) => sql`(${s}.holder IS NOT DISTINCT FROM 'cancellation')`;

/** The submission (alias or table `s`) is held: both cancel paths and reissue refuse it. */
export function cancellationHeld(s: SQL): SQL {
  return sql`(${heldByCancellation(s)}
              OR ${heldByMethodChange(s)}
              OR EXISTS (SELECT 1 FROM settlement_holds h
                          WHERE h.submission_id = ${s}.id
                            AND (h.resolved_at IS NULL OR h.resolution = 'manual'))
              OR EXISTS (SELECT 1 FROM return_shipments hsh
                          WHERE hsh.submission_id = ${s}.id AND hsh.registration_id IS NOT NULL
                            AND ${collectionAskInFlight(sql`hsh.registration_id`)}))`;
}
