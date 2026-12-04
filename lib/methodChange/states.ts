// The ONE place that compares `method_changes.state` (drizzle/0025), as
// lib/submissionStates.ts is for submissions. Two of its states share a name
// with a submission state (`awaiting_payment`, `failed`), which the
// submission-states guard cannot tell apart by text, so it allows them only
// here (tests/submissionStatesGuard.test.ts).
//
//   awaiting_payment ─paid─▶ committed ─approve─▶ approved ─ticket─▶ ticket_sent
//      │        │                                                     │ confirm
//      │        └─paid, ineligible─▶ refused_after_payment             ▼
//      ├─expired─▶ expired                     confirmed ─booked email─▶ done
//      ├─pay link definitively not created─▶ failed (pay-link-not-created)
//      └─creation unknown past the key's 24 h─▶ unknown ─operator─▶ awaiting_payment | failed
//   refused (at request) · failed (approve or ticket refused)
//   committed | approved | ticket_sent | confirmed ─parcel reissued / return cancelled─▶ failed (K4)
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";

export const METHOD_CHANGE_STATES = [
  /** Accepted; waiting for the customer to pay the pay link (24 h). Nothing has changed yet. */
  "awaiting_payment",
  /** The pay link's creation may have happened and Stripe can no longer say (its key is past 24 h); an operator resolves it. Nothing has changed yet. */
  "unknown",
  /** The return is now an Amphora collection, with its new money; the approve is under way. */
  "committed",
  /** Amphora approved the return for collection; the pickup date is being asked on its ticket. */
  "approved",
  /** The date was asked on the Amphora ticket; waiting for Amphora to confirm one (`confirm`). */
  "ticket_sent",
  /** A collection date is confirmed on the change's collection request; the parcel's "booked for <date>" email is being sent. */
  "confirmed",
  /** Confirmed, and the customer told (`completion` says how). */
  "done",
  /** Refused at request (`refusal` says why). Nothing changed. */
  "refused",
  /** Paid, but no longer eligible when the payment arrived (`refusal`): the payment is refunded. Nothing changed. */
  "refused_after_payment",
  /** The pay link expired unpaid. Nothing changed. */
  "expired",
  /** It did not go through (`failure` says why); ops are alerted. */
  "failed",
] as const;
export type MethodChangeState = (typeof METHOD_CHANGE_STATES)[number];

/** drizzle/0025 `method_changes.failure`: why a change is `failed`. */
export const CHANGE_FAILURES = [
  /** The approve or the ticket got a definitive "no" after the commit; the collection is arranged by hand. */
  "effect-refused",
  /** The pay link was definitively not created (Stripe refused it); nothing changed and the return may be changed again. */
  "pay-link-not-created",
  /** The parcel the change was arranging a collection for was re-issued as a new parcel; the old booking no longer applies (K4). */
  "target-replaced",
  /** The return was cancelled (by the customer or an operator) while its collection was being arranged or after it was booked (K4). */
  "cancelled",
] as const;
export type ChangeFailure = (typeof CHANGE_FAILURES)[number];

/** drizzle/0025 `method_changes.completion` (cm-plan N1 R2-6): how a `done` change was completed. */
export const CHANGE_COMPLETIONS = [
  /** The parcel's "your collection is booked for <date>" email was sent (or an operator recorded that it was). */
  "notice-sent",
  /** That email was not sent because the customer had already been told of a later step of the parcel's journey. */
  "superseded-by-journey",
  /** The parcel's collection email had already gone out before the date was confirmed (sent before this release): no second email. */
  "already-notified",
] as const;
export type ChangeCompletion = (typeof CHANGE_COMPLETIONS)[number];

type States = readonly MethodChangeState[];
/** drizzle/0025 `method_changes_one_live`: at most one per submission. */
const LIVE: States = ["awaiting_payment", "unknown", "committed", "approved", "ticket_sent", "confirmed"];
/** The lane switched: the commit landed (C4). */
const COMMITTED_OR_LATER: States = ["committed", "approved", "ticket_sent", "confirmed", "done", "failed"];
/** R3-8 item 4: nothing will change it any more. */
const TERMINAL: States = ["done", "refused", "refused_after_payment", "expired", "failed"];
const AWAITING: States = ["awaiting_payment"];
/** Decided, and C4 not yet written or just written (lib/methodChange/commit.ts guards on the wake). */
const JUST_COMMITTED: States = ["committed"];
const TICKET_SENT: States = ["ticket_sent"];
/** The collection is not dated yet: the approve or the ticket is still owed an answer. */
const ARRANGING: States = ["committed", "approved", "ticket_sent"];
const BOOKED: States = ["confirmed", "done"];
/** K4: bound to its frozen target — a reissue or a cancellation of that parcel fails it (cm-plan K record). */
const TARGET_BOUND: States = ["committed", "approved", "ticket_sent", "confirmed"];
/** The approve or the ticket got a definitive "no" after the commit. */
const FAILED: States = ["failed"];

const literals = (states: States) => sql.raw(states.map((s) => `'${s}'`).join(", "));
const stateIn = (mc: SQL, states: States) => sql`${mc}.state IN (${literals(states)})`;

export const changeLive = (mc: SQL) => stateIn(mc, LIVE);
export const changeCommitted = (mc: SQL) => stateIn(mc, COMMITTED_OR_LATER);
export const changeAwaitingPayment = (mc: SQL) => stateIn(mc, AWAITING);
export const changeJustCommitted = (mc: SQL) => stateIn(mc, JUST_COMMITTED);
export const changeTicketSent = (mc: SQL) => stateIn(mc, TICKET_SENT);
export const changeArranging = (mc: SQL) => stateIn(mc, ARRANGING);
const UNKNOWN: States = ["unknown"];
export const changeUnknown = (mc: SQL) => stateIn(mc, UNKNOWN);
export const changeFailed = (mc: SQL) => stateIn(mc, FAILED);
export const changeTargetBound = (mc: SQL) => stateIn(mc, TARGET_BOUND);

const member = (states: States) => (state: string) => (states as readonly string[]).includes(state);
export const isChangeTerminal = member(TERMINAL);
export const isChangeArranging = member(ARRANGING);
export const isChangeBooked = member(BOOKED);
export const isChangeAwaitingPayment = member(AWAITING);
export const isChangeCommitted = member(COMMITTED_OR_LATER);
export const isChangeFailed = member(FAILED);
export const isChangeUnknown = member(UNKNOWN);
