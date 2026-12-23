// The pickup executors' own selections, named once (plan 2026-12-23-f4-pickup-
// integration.md §5.5, sections 3B/3C). The executor that acts and the
// activation inventory that lists what it would act on read the SAME
// predicate, so the inventory is the executor's selection (or a superset of
// it where the executor adds a timing filter), never a second definition:
//
//   | predicate                 | executor                                              | inventory |
//   |---------------------------|-------------------------------------------------------|-----------|
//   | grantInForce              | pickupStore readPolicy (proposals created approved)   | P1        |
//   | liveOrder                 | pickupStore liveOrderIds (reread); ensureRun, eligible,| P2        |
//   |                           | aged reviews, digest lists (all `open` ⊂ live)        |           |
//   | latestRunOnOrBefore       | pickupReaderStore readerWork (today, or catch-up)     | P3, P4    |
//   | pendingItem               | readerWork's items; the reader's submissions          | P4        |
//   | dispatchedOn              | pickupStore readSendDigest (the evening digest)       | P6        |
//   | sendDigestKey             | the pickup cron's evening digest marker               | P6        |
//   | openReview                | readDigest's reviews; pickup-admin list/review        | P7        |
//
// Partial-index predicates used by ON CONFLICT (`WHERE revoked_at IS NULL`,
// `WHERE resolved_at IS NULL`) stay literal at their statements: inference
// needs the index's own text.
//
// NOT "use server". Imports nothing request-bound.
import { sql, type SQL } from "drizzle-orm";

const col = (alias: SQL | undefined, column: string): SQL => (alias ? sql`${alias}.${sql.raw(column)}` : sql.raw(column));

/** A standing approval in force (pickup_standing_approvals): not revoked. */
export const grantInForce = (sa?: SQL): SQL => sql`${col(sa, "revoked_at")} IS NULL`;

/** An order Amphora may still change and the cron still works on (outbound_orders): unshipped or open. */
export const LIVE_ORDER_STAGES = ["unshipped", "open"] as const;
export const liveOrder = (o?: SQL): SQL => sql`${col(o, "stage")} IN (${sql.raw(LIVE_ORDER_STAGES.map((s) => `'${s}'`).join(", "))})`;

/**
 * The run the reader works on for Madrid date `day` (a `date` SQL value): the
 * latest run on or before it. The work route asks with today from 09:00
 * Madrid and with the previous calendar day before (a Mac that slept catches up).
 */
export const latestRunOnOrBefore = (day: SQL): SQL => sql`(SELECT max(madrid_date) FROM reader_runs WHERE madrid_date <= ${day})`;

/** A run item not yet answered (reader_run_items). */
export const pendingItem = (i?: SQL): SQL => sql`${col(i, "outcome")} = 'pending'`;

/** An attempt dispatched on Madrid date `today` (pickup_attempts): what the evening digest reports. */
export const dispatchedOn = (a: SQL, today: string): SQL =>
  sql`${a}.dispatched_at IS NOT NULL AND (${a}.dispatched_at AT TIME ZONE 'Europe/Madrid')::date = ${today}::date`;

/** The evening digest's durable marker (ops_alerts.dedupe_key): one per Madrid date. */
export const sendDigestKey = (today: string): string => `pickup-sent:${today}`;

/** A review a person has not resolved (parcel_reviews). */
export const openReview = (r?: SQL): SQL => sql`${col(r, "resolved_at")} IS NULL`;
