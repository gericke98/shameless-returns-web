// The ONE place that compares `method_changes.state` (drizzle/0025), as
// lib/submissionStates.ts is for submissions. Two of its states share a name
// with a submission state (`awaiting_payment`, `failed`), which the
// submission-states guard cannot tell apart by text, so it allows them only
// here (tests/submissionStatesGuard.test.ts).
//
//   awaiting_payment ─paid─▶ committed ─approve─▶ approved ─ticket─▶ ticket_sent
//      │        │                                                     │ confirm
//      │        └─paid, ineligible─▶ refused_after_payment             ▼
//      └─expired─▶ expired                     confirmed ─booked email─▶ done
//   refused (at request) · failed (approve or ticket refused)
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";

export const METHOD_CHANGE_STATES = [
  /** Accepted; waiting for the customer to pay the pay link (24 h). Nothing has changed yet. */
  "awaiting_payment",
  /** The return is now an Amphora collection, with its new money; the approve is under way. */
  "committed",
  /** Amphora approved the return for collection; the pickup date is being asked on its ticket. */
  "approved",
  /** The date was asked on the Amphora ticket; waiting for Amphora to confirm one (`confirm`). */
  "ticket_sent",
  /** A collection date is confirmed; the customer's "booked" email is being sent. */
  "confirmed",
  /** Confirmed, and the customer told the date. */
  "done",
  /** Refused at request (`refusal` says why). Nothing changed. */
  "refused",
  /** Paid, but no longer eligible when the payment arrived (`refusal`): the payment is refunded. Nothing changed. */
  "refused_after_payment",
  /** The pay link expired unpaid. Nothing changed. */
  "expired",
  /** The approve or the ticket got a definitive "no" after the commit; ops are alerted and arrange it by hand. */
  "failed",
] as const;
export type MethodChangeState = (typeof METHOD_CHANGE_STATES)[number];

type States = readonly MethodChangeState[];
/** drizzle/0025 `method_changes_one_live`: at most one per submission. */
const LIVE: States = ["awaiting_payment", "committed", "approved", "ticket_sent", "confirmed"];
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

const member = (states: States) => (state: string) => (states as readonly string[]).includes(state);
export const isChangeTerminal = member(TERMINAL);
export const isChangeArranging = member(ARRANGING);
export const isChangeBooked = member(BOOKED);
export const isChangeAwaitingPayment = member(AWAITING);
export const isChangeCommitted = member(COMMITTED_OR_LATER);
export const isChangeFailed = member(FAILED);
