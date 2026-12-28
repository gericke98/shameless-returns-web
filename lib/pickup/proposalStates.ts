// The ONE place that compares `pickup_proposals.state` (drizzle/0016c), as
// lib/submissionStates.ts is for submissions (plan 2026-12-23-f4-pickup-
// integration.md §5.3). Three of its states share a name with a submission
// state (`accepted`, `rejected`, `superseded`), which the submission-states
// guard cannot tell apart by text, so it allows them only here
// (tests/submissionStatesGuard.test.ts).
//
//   proposed ─approve─▶ approved ─claim─▶ claimed ─dispatch─▶ dispatched ─▶ accepted | rejected | uncertain
//      (created approved under a standing approval)   │ lease expired, undispatched: claimed again
//   proposed | approved | claimed (undispatched) ─evidence, link, recipient or stage moved─▶ superseded
//   dispatched with no outcome recorded ─abandoned─▶ uncertain
//
// Each question asked of a version is named once here, as a SQL predicate
// over an alias (or the bare column) and as a TypeScript function over a
// state string. Lease ownership, generation, evidence, eligibility, dates and
// the dispatch fence (`dispatched_at`) stay in their native transactions;
// writers (`SET state = …`, INSERT values) stay where they are.
//
//   | question                              | states                                                  |
//   |---------------------------------------|---------------------------------------------------------|
//   | LIVE   holds the entitlement's slot   | every state except superseded, rejected (the index)     |
//   | ACC    an accepted notice              | accepted                                                |
//   | ADMIN  shown to an operator            | every state except superseded (rejected stays visible)  |
//   | SUPER  may be superseded (undispatched)| proposed, approved, claimed                             |
//   | APPR   a person may approve it         | proposed                                                |
//   | FRESH  claimable as it stands          | approved                                                |
//   | HELD   under a claim                   | claimed (take-over on expiry, dispatch, invalidation)   |
//   | PEND   awaiting its Postmark outcome   | dispatched                                              |
//   | MORN   morning digest                  | proposed, approved                                      |
//   | DUE    due but not sent                | proposed, approved, claimed                             |
//   | ACT    activation inventory (P5)       | proposed, approved, claimed, dispatched                 |
//
// The literals are inlined (never bind parameters), from the constant list
// below only, so ON CONFLICT still infers the partial index.
//
// NOT "use server". Imports nothing request-bound.
import { sql, type SQL } from "drizzle-orm";

/** Every state, exactly as drizzle/0016c's pickup_proposals CHECK lists them. */
export const PROPOSAL_STATES = [
  /** Waiting for a person's approval by id (no standing approval was in force). */
  "proposed",
  /** Approved by a person or by the standing approval in force; may be claimed. */
  "approved",
  /** Claimed by a worker under a lease; not yet authorized to send. */
  "claimed",
  /** Authorized: the Postmark call may have been made; its outcome is not recorded yet. */
  "dispatched",
  /** Postmark accepted it: the entitlement is spent. */
  "accepted",
  /** Postmark refused it: the entitlement is refused, a person decides. */
  "rejected",
  /** A send may have happened (no outcome known): never resent, a person decides. */
  "uncertain",
  /** Replaced before dispatch (evidence, link, recipient, language or stage moved). History only. */
  "superseded",
] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

/** The outcomes `recordOutcome` writes under the dispatch fence. */
export const OUTCOME_STATES = ["accepted", "rejected", "uncertain"] as const;
export type OutcomeState = (typeof OUTCOME_STATES)[number];

type States = readonly ProposalState[];
const except = (excluded: States): States => PROPOSAL_STATES.filter((s) => !excluded.includes(s));

/** drizzle/0016c `pickup_proposals_one_live`: the states that release the entitlement's slot. */
const RELEASES_SLOT: States = ["superseded", "rejected"];
const LIVE: States = except(RELEASES_SLOT);
const ACCEPTED: States = ["accepted"];
const ADMIN: States = except(["superseded"]);
const SUPERSEDABLE: States = ["proposed", "approved", "claimed"];
const APPROVABLE: States = ["proposed"];
const FRESH: States = ["approved"];
const HELD: States = ["claimed"];
const PENDING: States = ["dispatched"];
const MORNING: States = ["proposed", "approved"];
const DUE_UNSENT: States = ["proposed", "approved", "claimed"];
const ACTIVATION: States = ["proposed", "approved", "claimed", "dispatched"];

// ── SQL ────────────────────────────────────────────────────────────────────

const literals = (states: States) => states.map((s) => `'${s}'`).join(", ");
const column = (p?: SQL) => (p ? sql`${p}.state` : sql.raw("state"));
const stateIn = (states: States) => (p?: SQL) => sql`${column(p)} IN (${sql.raw(literals(states))})`;

/**
 * The partial index's predicate, word for word (tests/pickupProposalStates.test.ts
 * compares it with the migration). Written as NOT IN so that ON CONFLICT
 * infers the index; for a non-null state it selects exactly LIVE.
 */
export const ONE_LIVE_INDEX_PREDICATE = `state NOT IN (${literals(RELEASES_SLOT)})`;

/** LIVE: the version holds its entitlement's one live slot. */
export const occupiesLiveSlot = (p?: SQL) => sql`${column(p)} NOT IN (${sql.raw(literals(RELEASES_SLOT))})`;
/** The unqualified, constant-only form for `ON CONFLICT (entitlement_id) WHERE …`. */
export const oneLiveConflictTarget = () => sql.raw(ONE_LIVE_INDEX_PREDICATE);
/** ACC: Postmark accepted this version. */
export const acceptedNotice = stateIn(ACCEPTED);
/** ADMIN: an operator sees it (rejected versions stay visible though they release the slot). */
export const adminVisible = stateIn(ADMIN);
/** SUPER: a version not yet past its claim; callers add `dispatched_at IS NULL` (the fence). */
export const supersedable = stateIn(SUPERSEDABLE);
/** APPR: a person's approval moves it. */
export const approvable = stateIn(APPROVABLE);
/** FRESH: approved and unclaimed. */
export const claimableFresh = stateIn(FRESH);
/** HELD: under a claim; callers add the owner, generation, lease and fence. */
export const claimHeld = stateIn(HELD);
/** PEND: dispatched, outcome not yet recorded. */
export const pendingOutcome = stateIn(PENDING);
/** MORN: listed in the morning digest. */
export const morningDigest = stateIn(MORNING);
/** DUE: listed in the evening digest when due and unsent; callers add the date. */
export const dueUnsent = stateIn(DUE_UNSENT);
/** ACT: the operational versions the activation inventory names one by one (P5). */
export const activationMember = stateIn(ACTIVATION);

/** The version was recorded with this outcome (the fence in `recordOutcome`). */
export function recordedAs(kind: OutcomeState, p?: SQL): SQL {
  if (!(OUTCOME_STATES as readonly string[]).includes(kind)) throw new Error(`not an outcome state: ${kind}`);
  return stateIn([kind])(p);
}

// ── TypeScript ─────────────────────────────────────────────────────────────

const member = (states: States) => (state: string) => (states as readonly string[]).includes(state);
export const isLiveSlot = member(LIVE);
export const isAcceptedNotice = member(ACCEPTED);
export const isAdminVisible = member(ADMIN);
export const isSupersedable = member(SUPERSEDABLE);
export const isApprovable = member(APPROVABLE);
export const isClaimableFresh = member(FRESH);
export const isClaimHeld = member(HELD);
export const isPendingOutcome = member(PENDING);
export const isMorningDigest = member(MORNING);
export const isDueUnsent = member(DUE_UNSENT);
export const isActivationMember = member(ACTIVATION);
