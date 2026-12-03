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

/** R4 in SQL: the registration `r` reports the parcel moved (same list). */
export const registrationMoved = (r: SQL) =>
  sql`${r}.status IN (${sql.join(MOVED_STATUSES.map((s) => sql`${s}`), sql`, `)})`;

const blocked = (reason: CancelBlockedReason): CancelDecision => ({ cancellable: false, reason });

/**
 * May this submission be cancelled?
 *
 * Settlement is tested before movement so that a return both settled and
 * delivered reports the more final of the two. "Dispatched" (R4) is any of:
 * an attempt submitted or verified, the registration's status at or past
 * TRAVELLING, or Correos movement.
 */
export function cancelEligibility(ret: CancellableReturn | null | undefined, movement: CarrierMovement): CancelDecision {
  if (!ret || isCancelled(ret.state)) return blocked("no-return");
  if (!isCancellableAccepted(ret.state) || ret.settling) return blocked("already-settled");

  if (ret.registrationStatus && (MOVED_STATUSES as readonly string[]).includes(ret.registrationStatus)) {
    return blocked("in-transit");
  }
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
