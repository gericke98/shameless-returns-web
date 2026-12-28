// Pure — no database, no cookies, no network. Every rule about when a customer
// may cancel ONE of their returns (a submission, F4-2 R3) lives here, so the
// whole matrix is testable without a session or a carrier. The locked claim
// (lib/server/submissionScope.ts claimForCancellation) enforces the same
// "dispatched" predicate in SQL from the same lists (R4).
//
// The gate matters more than usual: Correos labels cannot be voided (probed
// 2026-08-12, see docs/superpowers/specs/2026-08-12-cancel-return-design.md).
// Nothing downstream can make an unsafe cancellation safe again, so this is
// the only thing standing between a refund and a garment already in transit.
import { sql, type SQL } from "drizzle-orm";
import { isCancellableAccepted, isCancelled } from "./submissionStates";
import type { CarrierMovement } from "./trackingStatus";

export type CancelBlockedReason = "no-return" | "already-settled" | "in-transit" | "carrier-unreadable";

export type CancelDecision = { cancellable: true } | { cancellable: false; reason: CancelBlockedReason };

/** One submission as cancellation reads it: its own state, its parcel's registration, its attempts. */
export type CancellableReturn = {
  state: string;
  /** 'CORREOS' | 'AMPHORA' | 'SELF' — the submission's own lane. */
  method: string;
  /** Settlement has planned operations for it, or a hold an operator decides. */
  settling: boolean;
  /** Its parcel registration's Amphora status (the registration's observed fact). */
  registrationStatus: string | null;
  /**
   * F3: its registration's stored incident (`status_exception`, EXCEPTION*),
   * kept apart from the ranked status since F4-3 §7. An incident means the
   * parcel is in the carrier's or the warehouse's hands: it blocks cancel.
   */
  registrationException: string | null;
  /** R4: an attempt was submitted or verified (lib/trackingAttemptStates.ts). */
  attemptDispatched: boolean;
};

/** Amphora statuses that mean the collection has already happened. Wire
 *  spelling — `APROVED` has one P and is NOT in this list. */
export const MOVED_STATUSES = [
  "TRAVELLING",
  "PROCESSING_WAREHOUSE",
  "RECEIVED",
  "FINISHED",
  "FINISHED_REJECTED",
  "EXCEPTION",
  "EXCEPTION_WAREHOUSE",
] as const;

/**
 * R4 / F3 in SQL: the registration `r` reports the parcel moved — its ranked
 * status in the list, or an incident stored apart from it (same rule as
 * `registrationReportsMoved`).
 */
export const registrationMoved = (r: SQL) =>
  sql`(${r}.status IN (${sql.join(MOVED_STATUSES.map((s) => sql`${s}`), sql`, `)}) OR ${r}.status_exception IS NOT NULL)`;

/** R4 / F3: the registration reports the parcel moved (the SQL above, for the read model). */
export function registrationReportsMoved(ret: Pick<CancellableReturn, "registrationStatus" | "registrationException">): boolean {
  if (ret.registrationException) return true;
  return !!ret.registrationStatus && (MOVED_STATUSES as readonly string[]).includes(ret.registrationStatus);
}

const blocked = (reason: CancelBlockedReason): CancelDecision => ({ cancellable: false, reason });

/**
 * May this submission be cancelled?
 *
 * Settlement is tested before movement so that a return both settled and
 * delivered reports the more final of the two. "Dispatched" (R4, F3) is any
 * of: an attempt submitted, verified or superseded, the registration's status
 * at or past TRAVELLING or an incident stored for it, or Correos movement.
 */
export function cancelEligibility(ret: CancellableReturn | null | undefined, movement: CarrierMovement): CancelDecision {
  if (!ret || isCancelled(ret.state)) return blocked("no-return");
  if (!isCancellableAccepted(ret.state) || ret.settling) return blocked("already-settled");

  if (registrationReportsMoved(ret)) return blocked("in-transit");
  // The customer told us they posted it: presumed in the network, which the
  // movement read cannot see for a non-Correos carrier.
  if (ret.attemptDispatched) return blocked("in-transit");
  // A self-booked return with no tracking has had nothing booked and nothing
  // posted. Decided BEFORE the movement checks: a non-Correos carrier reads
  // `unreadable`, which is right once a parcel is in the network and wrong for
  // a customer who changed their mind on the way to the post office.
  if (ret.method === "SELF") return { cancellable: true };

  if (movement === "moved") return blocked("in-transit");
  if (movement === "unreadable") return blocked("carrier-unreadable");
  return { cancellable: true };
}
