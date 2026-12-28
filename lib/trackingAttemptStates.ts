// The ONE place that compares `tracking_attempts.state` (F4-2 §3, rev 3 Q6),
// as lib/submissionStates.ts is for submissions. An attempt's `superseded`
// shares its name with a submission state, so the submission-states guard
// (tests/submissionStatesGuard.test.ts) allows comparisons only here.
import { sql, type SQL } from "drizzle-orm";

/**
 * Q6: the attempt holds its carrier number — it was verified (and may since
 * have been superseded by Amphora's override) and no audited release freed
 * it. drizzle/0020's partial UNIQUE `tracking_attempts_number_claim_uq` has
 * this predicate (tests/customerPathsMigration.test.ts pins it).
 */
export const NUMBER_CLAIMING_STATES = ["verified", "superseded"] as const;
export const claimsNumber = (t: SQL) => sql`(${t}.state IN ('verified', 'superseded') AND ${t}.number_released_at IS NULL)`;

/** The attempt was verified at some point (it is `verified`, or `superseded` since). */
export const everVerified = (t: SQL) => sql`${t}.state IN ('verified', 'superseded')`;

/**
 * R4: the customer has told us the parcel is posted — an attempt was
 * submitted, or verified at some point (a `superseded` one was verified
 * first, so it counts too). Cancellation treats this as "dispatched", in the
 * page's eligibility and in the locked claim alike.
 */
export const ATTEMPT_DISPATCHED_STATES = ["submitted", "verified", "superseded"] as const;
export const attemptDispatched = (t: SQL) => sql`${t}.state IN ('submitted', 'verified', 'superseded')`;
