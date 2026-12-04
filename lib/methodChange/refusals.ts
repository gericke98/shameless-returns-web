// Change-method B2 (plan R3-8 item 3): the CLOSED set of reasons a method
// change is refused. One TypeScript union, exported from this one module; the
// gateway API (B3) documents and answers exactly these, never free text.
//
// Every refusal is persisted with the immutable request, in the transaction
// that decided it (lib/methodChange/request.ts), so replay and polling answer
// it truthfully; a new attempt needs a new command id.
//
// NOT "use server". Pure.

export const METHOD_CHANGE_REFUSALS = [
  // C2 / R2-6: the return itself.
  /** The submission is not accepted (Shopify has not confirmed it, or it ended). */
  "not-accepted",
  /** It is not a self-booked return (already a collection, or a Correos label). */
  "not-self",
  /** Settlement, a cancellation, an operator or another change holds it. */
  "held",
  /** Settlement already admitted money for it: an agreed payout is never re-priced. */
  "settlement-started",
  /** Another change of this return is live (one at a time, C1). */
  "change-in-progress",
  // C2 / R2-8: the parcel.
  /** Its parcel is cancelled, superseded or otherwise not live. */
  "parcel-not-live",
  /** Amphora does not hold a registered return for it yet (create not confirmed). */
  "not-registered",
  /** Its parcel carries another return too: changing one would move both. */
  "shared-parcel",
  /** The parcel, or the Amphora return it holds, changed since the request was read. */
  "membership-changed",
  /** cm-plan N1 R2-2: the parcel already has its one collection request (asked, confirmed, failed or invalidated): never a second ask. */
  "collection-already-requested",
  /** The customer already gave a tracking number: the parcel may be moving. */
  "parcel-moving",
  /** R2-9: a self-ship instructions or reminder email is being sent right now. */
  "self-notice-in-flight",
  /** Amphora's return is not PENDING (approved, cancelled or unknown to Amphora). */
  "amphora-not-pending",
  // R3-8 item 2: the caller's expectations.
  /** The caller's `expectedState` is not the return's state. */
  "state-changed",
  /** The agreement version or the money the caller was shown is not what it is now. */
  "price-changed",
  // R3-8 item 7: the pickup date (Europe/Madrid calendar date).
  /** Fewer than 3 days ahead. */
  "pickup-too-soon",
  /** A Saturday or Sunday. */
  "pickup-weekend",
  /** A pay link needs 4 days: the link lives 24 h and the date must still be 3 days out at commit. */
  "pickup-too-soon-for-pay-link",
] as const;

export type MethodChangeRefusal = (typeof METHOD_CHANGE_REFUSALS)[number];

export const isMethodChangeRefusal = (code: unknown): code is MethodChangeRefusal =>
  (METHOD_CHANGE_REFUSALS as readonly unknown[]).includes(code);

/** Days ahead a pickup must be (Europe/Madrid calendar days), by how the change is paid. */
export const PICKUP_MIN_DAYS = 3;
export const PICKUP_MIN_DAYS_PAY_LINK = 4;

/**
 * R3-8 item 6: the CLOSED set of reasons a `method-change confirm` attempt is
 * refused (lib/methodChange/confirm.ts), persisted on its own attempt row.
 */
export const METHOD_CHANGE_CONFIRM_REFUSALS = [
  /** The change is not waiting for a date (its ticket was not sent, or it is already confirmed, done or failed). */
  "not-awaiting-confirmation",
  /** The change's frozen parcel is no longer this return's live parcel (re-issued or cancelled): a booking on it is not the return's (K4). */
  "target-not-current",
  /** The ticket named is not the one the change's pickup wrote on. */
  "ticket-mismatch",
  /** Amphora does not list that ticket on the change's frozen Amphora order. */
  "ticket-not-on-order",
  /** Amphora lists no message of its own with that stamp on that ticket. */
  "message-not-found",
  /** Amphora lists MORE than one message of its own with that stamp on that ticket: the stamp names none of them (K5). */
  "message-ambiguous",
  /** The date is before today (Europe/Madrid). */
  "date-past",
] as const;

export type MethodChangeConfirmRefusal = (typeof METHOD_CHANGE_CONFIRM_REFUSALS)[number];
