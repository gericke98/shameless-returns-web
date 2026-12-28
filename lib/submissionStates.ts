// The ONE place that compares `return_submissions.state` (F4 plan rev 4 R2,
// F4-1 breakdown B3).
//
// Every reader asks a question — "may settlement run on it?", "does it own its
// lines?" — and the answer is a set of states. Written as raw comparisons
// scattered through the code, a new state (drizzle/0017 added `processing`
// and `failed`) silently matches every negative predicate (`state <>
// 'cancelled'`) and silently misses every positive one, and nobody can see
// which readers changed meaning. Here each question is named once, as a SQL
// predicate over a submission alias and as a TypeScript function over a state
// string; tests/submissionStatesGuard.test.ts fails on a raw comparison
// anywhere else. Writers (`SET state = …`, INSERT values) stay where they are.
//
// The R2 matrix (states each question answers yes for):
//
//   | question                          | states                                            |
//   |-----------------------------------|---------------------------------------------------|
//   | OWN  owns its lines               | processing, accepted, failed                      |
//   | HOLD holds its lines (one holder) | awaiting_payment + OWN                            |
//   | CONF may be confirmed (Shopify)   | processing (by the lifecycle only)                |
//   | PAID payment taken                | processing, accepted, failed, cancelled w/ intent |
//   | SETTLE settlement-eligible        | accepted                                          |
//   | CANCEL customer may cancel        | accepted (F4-2 adds processing; not here)         |
//   | DASH dashboard member             | every state except superseded, abandoned          |
//   | PORTAL keeps access past window   | every state except superseded, abandoned          |
//
// Plus the questions today's readers ask that R2 does not name, each kept
// exactly as the reader asked it (documented at its definition).
//
// The literals are inlined (never bind parameters), from the constant list
// below only: the SQL text stays what it was, and a partial index on a state
// (`WHERE state = 'processing'`) still matches.
//
// NOT "use server". Imports nothing request-bound.
import { sql, type SQL } from "drizzle-orm";

/** Every state, exactly as drizzle/0017's `return_submissions_state_check` lists them. */
export const SUBMISSION_STATES = [
  /** Proposed; waiting for the customer's payment. */
  "awaiting_payment",
  /** Agreed; its Shopify return is being created. */
  "processing",
  /** Its Shopify return exists. */
  "accepted",
  /** Its Shopify return was refused; a human decides. */
  "failed",
  /** A proposal replaced by a newer one. */
  "superseded",
  /** A proposal never paid. */
  "abandoned",
  /** Cancelled. */
  "cancelled",
  /** A reconciliation record of a return settled outside the portal. */
  "reconciled",
  /** A reconciliation record that was voided. */
  "voided",
] as const;

export type SubmissionState = (typeof SUBMISSION_STATES)[number];

type States = readonly SubmissionState[];

const OWN: States = ["processing", "accepted", "failed"];
const CONF: States = ["processing"];
const PAID_WITHOUT_INTENT: States = ["processing", "accepted", "failed"];
const CANCELLED: States = ["cancelled"];
/** F4-1 T9.4 (R1-8): its Shopify return was refused; money by hand, lines released only by the audited release (F4-2). */
const FAILED: States = ["failed"];
const SETTLE: States = ["accepted"];
const DISCARDED: States = ["superseded", "abandoned"];
const AWAITING: States = ["awaiting_payment"];
const RECORD: States = ["reconciled", "voided"];
const RECONCILED: States = ["reconciled"];
const VOIDED: States = ["voided"];
const CANCELLABLE: States = ["accepted"];
const CANCELLATION_UNFINISHED: States = ["processing", "accepted"];
const ACCEPTED_OR_RECONCILED: States = ["accepted", "reconciled"];
const TRACKING: States = ["accepted"];
/** Change-method C2 / R2-6: Shopify confirmed it (the lifecycle's `processing` is past). */
const METHOD_CHANGEABLE: States = ["accepted"];
/** F4 cutover B6 (D10-A): main's stray census reads accepted submissions (main lib/operator/strayEligibility.ts lacksReturnIdentity). */
const STRAY_CENSUS: States = ["accepted"];
/** F4 R1: the lifecycle may still send effects for it (confirm while processing, the rest once accepted). */
const LIFECYCLE_ACTIVE: States = ["processing", "accepted"];
/** B3: owns its lines by productsorder_id — no Shopify return line item exists yet. */
const OWN_BY_ROW: States = ["processing", "failed"];
/** B3: owns its lines by the Shopify return line item it carries. */
const OWN_BY_RETURN_LINE: States = ["accepted"];
/**
 * F4-1 T6: a Stripe redelivery of the session that took this submission past
 * the pre-payment fence — every state except `awaiting_payment` and the
 * discarded proposals (`superseded`, `abandoned`). Listed, not computed, so a
 * new state is a decision here (tests/lifecycleIntent.test.ts pins the list
 * against SUBMISSION_STATES).
 */
const PAST_PAYMENT_FENCE: States = ["processing", "accepted", "failed", "cancelled", "reconciled", "voided"];
/**
 * F4-2 R5/Q2: a submit command that reached intent — its replay answers
 * `/success?submission=<id>`. Every other state but `awaiting_payment` is a
 * spent command (`command-spent`): the wizard mints a new one.
 */
const COMMAND_SUBMITTED: States = ["processing", "accepted", "failed"];
/** F4-1 T6: intent is recorded and the Shopify return is not — a redelivery (re)starts its run. */
const AWAITS_LIFECYCLE: States = ["processing"];
/**
 * F4-1 T9.1: the states whose submission HOLDS its lines — a proposal that may
 * still be paid, and every submission that owns them. drizzle/0017's partial
 * UNIQUE `submission_lines_one_holder` allows one such submission per
 * productsorder line; tests/returnLifecycleMigration.test.ts compares that
 * index's predicate with this list.
 */
export const HOLDS_LINES: States = [...AWAITING, ...OWN];

// ── SQL ────────────────────────────────────────────────────────────────────

const literals = (states: States) => sql.raw(states.map((s) => `'${s}'`).join(", "));
const stateIn = (s: SQL, states: States) => sql`${s}.state IN (${literals(states)})`;
const stateNotIn = (s: SQL, states: States) => sql`${s}.state NOT IN (${literals(states)})`;

/** OWN: the submission owns its lines (no edit, no legacy, no other submission). */
export const ownsItsLines = (s: SQL) => stateIn(s, OWN);

/** HOLD: the submission holds its lines (the one-holder index's predicate). */
export const holdsItsLines = (s: SQL) => stateIn(s, HOLDS_LINES);

/** CONF: the lifecycle may create its Shopify return. */
export const mayBeConfirmed = (s: SQL) => stateIn(s, CONF);

/** PAID: a payment was taken for it (a Stripe redelivery is a no-op). A
 *  cancelled submission counts only when it stored the PaymentIntent it took. */
export const paymentTaken = (s: SQL) =>
  sql`(${stateIn(s, PAID_WITHOUT_INTENT)} OR (${stateIn(s, CANCELLED)} AND ${s}.stripe_payment_intent IS NOT NULL))`;

/** SETTLE: settlement may admit, plan, hold, demand and pay it. */
export const settlementEligible = (s: SQL) => stateIn(s, SETTLE);

/** DASH: the dashboard lists it (no legacy fallback): every state except the
 *  proposals that were replaced or expired unpaid. */
export const dashboardMember = (s: SQL) => stateNotIn(s, DISCARDED);

/**
 * PORTAL (plan 2026-12-16 R2-10, lookup): a return the customer started keeps
 * portal access after the return window closes (tracking, status, cancel) —
 * every submission but a DISCARDED proposal (`superseded`, `abandoned`): one
 * that was replaced or expired unpaid was never a return, and opens nothing.
 * A proposal still awaiting payment keeps access: its agreement was made
 * inside the window and its Checkout may still be paid.
 */
export const keepsPortalAccess = (s: SQL) => stateNotIn(s, DISCARDED);

/** The pre-payment fence: proposing (supersede), attaching the Stripe
 *  session, accepting, and the 25 h abandonment act only on this state. */
export const awaitingPayment = (s: SQL) => stateIn(s, AWAITING);

/** S3: a reconciliation record (`reconciled`, or `voided` after it) — never
 *  claimed, never recovered, never sent. */
export const isReconciliationRecord = (s: SQL) => stateIn(s, RECORD);

/** S3: a standing reconciliation record. */
export const isReconciled = (s: SQL) => stateIn(s, RECONCILED);

/** drizzle/0012: a voided record covers nothing — it never stood. */
export const notVoided = (s: SQL) => stateNotIn(s, VOIDED);

/** CANCEL as built today: only an accepted submission is taken, released or
 *  finished by a cancellation. (F4-2 widens it to processing — not here.) */
export const cancellableAccepted = (s: SQL) => stateIn(s, CANCELLABLE);
/** The submission was cancelled (its shipment and parcel go with it, F4-4a Codex F5). */
export const cancelledState = (s: SQL) => stateIn(s, CANCELLED);
/** F4 cutover B6 (D10-A): the states main's stray census reads (lib/cutover/strayGate.ts, on main's schema). */
export const strayCensusState = (s: SQL) => stateIn(s, STRAY_CENSUS);

/**
 * F7 (Codex review 35f2719): the ONE effect a cancelled submission still
 * dispatches — its own cancellation notice, `notify` keyed
 * `cancelled:<that submission's id>` (explicit identity, inserted by
 * finishCancellation in the transaction that cancels it). An explicit
 * allow-list entry, not a bypass: any other effect of a cancelled submission
 * stays undispatchable.
 */
export const cancellationNoticeKey = (submissionId: string) => `cancelled:${submissionId}`;
export const cancellationNotice = (e: SQL, s: SQL) =>
  sql`(${e}.seq IS NULL AND ${e}.kind = 'notify' AND ${e}.command_key = 'cancelled:' || ${s}.id::text AND ${cancelledState(s)})`;

/** A cancellation holds it and has not finished it (stuck-cancellation
 *  recovery). Positive on purpose: a new state must never match by omission. */
export const cancellationUnfinished = (s: SQL) => stateIn(s, CANCELLATION_UNFINISHED);

/** S3 D3 (set-line-action): a line inside an accepted submission or a
 *  reconciliation record already has its action agreed or recorded, so a
 *  human decision may not rewrite it. A voided record no longer stands. */
export const acceptedOrReconciled = (s: SQL) => stateIn(s, ACCEPTED_OR_RECONCILED);

/** F1 §4: the self-booked submission that may take tracking — its Shopify
 *  return exists (accepted). */
export const takesTracking = (s: SQL) => stateIn(s, TRACKING);

/** Change-method C2 / R2-6: a self-booked return whose method may change — its Shopify return exists (accepted). */
export const methodChangeable = (s: SQL) => stateIn(s, METHOD_CHANGEABLE);

/**
 * F4 R1: an effect may be claimed for this submission (lib/lifecycle/effects.ts),
 * and recovery may (re)start its run. Not while a customer cancellation holds
 * it (`holder = 'cancellation'`, S2): the cancellation decides what exists at
 * the providers from our data (lib/server/amphoraReturnOf.ts), so nothing may
 * be sent behind it (gap a). A cancelled submission is no longer in
 * LIFECYCLE_ACTIVE.
 */
export const lifecycleMayDispatch = (s: SQL) =>
  sql`(${stateIn(s, LIFECYCLE_ACTIVE)} AND ${s}.holder IS DISTINCT FROM 'cancellation')`;
/** R1-8: a failed submission (resolveEffect refuses decisions on its effects). */
export const failedSubmission = (s: SQL) => stateIn(s, FAILED);

/**
 * B3 (R2 OWN, applied to a productsorder row): submission `s`, through its
 * line `sl` (already joined by `sl.productsorder_id = row.id`), holds `row`:
 *   - an `accepted` submission not held by a cancellation, by the Shopify
 *     return line item both carry (today's rule, unchanged);
 *   - a `processing` or `failed` submission, by the row id alone: it has no
 *     Shopify return line item yet, and its lines are still its own.
 */
export const holdsRow = (s: SQL, sl: SQL, row: SQL) => sql`(
       (${stateIn(s, OWN_BY_RETURN_LINE)}
        AND ${s}.holder IS DISTINCT FROM 'cancellation'
        AND ${sl}.return_line_item_id IS NOT NULL
        AND ${sl}.return_line_item_id = ${row}.return_line_item_id)
    OR ${stateIn(s, OWN_BY_ROW)})`;

// ── TypeScript ─────────────────────────────────────────────────────────────

const member = (states: States) => (state: string) => (states as readonly string[]).includes(state);

/** OWN, over a state. */
export const isLineOwner = member(OWN);
/** HOLD, over a state. */
export const isLineHolder = member(HOLDS_LINES);
/** CONF, over a state. */
export const isConfirmable = member(CONF);
/** PAID, over a state and the PaymentIntent the submission stored. */
export const isPaymentTaken = (state: string, stripePaymentIntent: string | null) =>
  member(PAID_WITHOUT_INTENT)(state) || (member(CANCELLED)(state) && stripePaymentIntent !== null);
/** SETTLE, over a state. */
export const isSettlementEligible = member(SETTLE);
/** DASH, over a state. */
export const isDashboardMember = (state: string) => !member(DISCARDED)(state);
/** The pre-payment fence, over a state. */
export const isAwaitingPayment = member(AWAITING);
/** Replaced by a newer proposal, or expired unpaid: its Stripe session can
 *  never accept it (the Stripe webhook's `superseded` outcome). */
export const isDiscardedProposal = member(DISCARDED);
/** S3, over a state. */
export const isReconciliationRecordState = member(RECORD);
/** S3, over a state. */
export const isReconciledState = member(RECONCILED);
/**
 * The Stripe webhook's duplicate (`acceptPaidSubmission`): the payment for
 * this session already moved the submission past the pre-payment fence, so a
 * redelivery changes nothing. The caller also requires the SAME session.
 */
export const isPastPaymentFence = member(PAST_PAYMENT_FENCE);
/** A redelivery of its payment (re)starts the lifecycle run (idempotent per generation). */
export const awaitsLifecycle = member(AWAITS_LIFECYCLE);
/** A cancellation finished it. */
export const isCancelled = member(CANCELLED);
/** R1-8: failed — no operator decision on its effects is taken (resolveEffect.ts). */
export const isFailedSubmission = member(FAILED);
/** F4-2 R5/Q2: the command behind this submission reached intent (replay → /success). */
export const isSubmittedCommand = member(COMMAND_SUBMITTED);
/** A customer cancellation may take it (the claim's `cancellableAccepted`). */
export const isCancellableAccepted = member(CANCELLABLE);
