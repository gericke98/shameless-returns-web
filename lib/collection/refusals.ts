// cm-plan N1 R2-5: why confirmCollection refused an attempt — a closed set,
// stored on the attempt (collection_confirmations.refusal) and answered by the
// gateway (docs/api/returns-gateway.md `confirm-refusal`, generated from this
// list). NOT "use server". Pure.

export const COLLECTION_CONFIRM_REFUSALS = [
  /** The collection request is not waiting for a date (its ask was not sent, or it is already confirmed, failed or invalidated). */
  "not-awaiting-confirmation",
  /** The request's frozen parcel is no longer the live parcel (re-issued, cancelled, or its members changed): a booking on it is not the return's (R3-a). */
  "target-not-current",
  /** The ticket named is not the one the request's ask wrote on. */
  "ticket-mismatch",
  /** Amphora does not list that ticket on the request's frozen Amphora order. */
  "ticket-not-on-order",
  /** Amphora lists no message of its own with that stamp on that ticket. */
  "message-not-found",
  /** Amphora lists MORE than one message of its own with that stamp on that ticket: the stamp names none of them (K5). */
  "message-ambiguous",
  /** The date is before today (Europe/Madrid). */
  "date-past",
] as const;

export type CollectionConfirmRefusal = (typeof COLLECTION_CONFIRM_REFUSALS)[number];
