// Change-method R3-7 (revised, B1 record): the change HOLDS its submission —
// the sole member of its parcel (C2), so holding it holds the parcel —
// while its physical sends (the approve, the pickup ticket) are in flight.
// C4 sets `holder = 'method_change', holder_method_change = <id>`
// (lib/methodChange/commit.ts). Reissue, registration cancellation, the
// customer's cancel claim and settlement admission refuse it (`held`).
//
// It is released ONLY here, by the transaction that records the terminal
// outcome that makes BOTH sends final (lib/methodChange/outcomes.ts): the
// pickup's confirmation (its prerequisite is the approve's), or a definitive
// "no" on either (the other is then superseded in the same statement) —
// written by the effect's sender, by the engine's refusal, or by an
// operator's `resolve-effect`. An `unknown` keeps it held.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";

/** Release the submission this change holds, while `condition` holds. Names the change, never "whoever holds". */
export function holderReleaseStatement(changeId: string, condition: SQL, returning: "RETURNING id" | "" = ""): SQL {
  return sql`UPDATE return_submissions SET holder = NULL, holder_method_change = NULL, holder_since = NULL
              WHERE holder = 'method_change' AND holder_method_change = ${changeId}::uuid AND ${condition}
              ${sql.raw(returning)}`;
}

/** A method change holds this submission (alias `s`): every physical writer refuses `held`. */
export const heldByMethodChange = (s: SQL) => sql`(${s}.holder IS NOT DISTINCT FROM 'method_change')`;
