// The ONE place outside the engine's own claim/outcome statements that
// compares `shipment_effects.state` values a submission state shares a name
// with (`superseded`, F4-3 R8), as lib/trackingAttemptStates.ts is for
// attempts: the submission-states guard (tests/submissionStatesGuard.test.ts)
// cannot tell them apart by text, so it allows them only here.
import { sql, type SQL } from "drizzle-orm";

/**
 * R8: an effect that will never be sent by the engine — `superseded` (its
 * parcel left `live`, or T8's override) or `historical` (sent before the
 * lifecycle, converted at cutover).
 */
export const neverSendsAgain = (state: string) => state === "superseded" || state === "historical";

/** The effect still counts for its key: anything but `superseded`. */
export const effectNotSuperseded = (e: SQL) => sql`${e}.state <> 'superseded'`;
