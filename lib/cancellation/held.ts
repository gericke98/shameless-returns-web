// K1 (Codex 283822e): THE `held` rule of both cancellation paths — the
// customer's claim (lib/server/submissionScope.ts
// claimForCancellationWithPayments) and the registration cancel
// (lib/parcels/ops.ts claimRegistrationCancel). A held submission is never
// cancelled by either; each refuses it as `held`.
//
// Held means another owner has it while its outcome is open:
//   - a method change holds it (its physical sends are in flight, R3-7);
//   - a settlement hold is open, or was settled by hand (FX §#7).
// One function, so a further holder (e.g. a registration-level one) is added
// here once and both paths refuse it.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { heldByMethodChange } from "@/lib/methodChange/holder";

/** The submission (alias or table `s`) is held: both cancel paths refuse it. */
export function cancellationHeld(s: SQL): SQL {
  return sql`(${heldByMethodChange(s)}
              OR EXISTS (SELECT 1 FROM settlement_holds h
                          WHERE h.submission_id = ${s}.id
                            AND (h.resolved_at IS NULL OR h.resolution = 'manual')))`;
}
