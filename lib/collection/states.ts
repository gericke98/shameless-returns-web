// cm-plan N1 REV 2: a collection request's state and owner — closed sets,
// exactly drizzle/0027's CHECKs on `collection_requests` (pinned by
// tests/gatewayReturnsRoute.test.ts), answered by the gateway
// (docs/api/returns-gateway.md `collection-state` / `collection-owner`,
// generated from these lists). NOT "use server". Pure.

export const COLLECTION_REQUEST_STATES = [
  /** Planned; the date has not been asked on Amphora's ticket yet. */
  "planned",
  /** The date was asked on the Amphora order's ticket (`askTicketId`); waiting for Amphora's reply to be confirmed (`confirm`). */
  "asked",
  /** A collection date is confirmed (`confirmedDate`); the parcel's "booked for <date>" email follows. */
  "confirmed",
  /** Before its ask was sent, the ask got a definitive "no" or its method change failed: no date was asked; ops are alerted. */
  "failed",
  /** The parcel was re-issued or cancelled after the request was made: it no longer applies. */
  "invalidated",
] as const;
export type CollectionRequestState = (typeof COLLECTION_REQUEST_STATES)[number];

export const COLLECTION_REQUEST_OWNERS = [
  /** The AMPHORA lane's own collection (its Amphora return was approved for collection); the ask asks Amphora for the date it booked. */
  "normal",
  /** A method change's collection (`POST …/change-method`); the ask asks for the change's `pickupDate`. */
  "method_change",
] as const;
export type CollectionRequestOwner = (typeof COLLECTION_REQUEST_OWNERS)[number];
