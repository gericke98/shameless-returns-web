import "server-only";
// The effect engine (F4 plan rev 4 R1 + R3, rev 5 D3).
//
// Every external call the return lifecycle makes — a Shopify return, a Correos
// label, an Amphora booking or approval, a customer email — is ONE row of
// `shipment_effects`, and goes through `runEffect` here:
//
//   undispatched ──claim──▶ dispatched ──outcome──▶ confirmed | rejected | unknown
//        │                                                           │ (a human)
//        └──our prerequisite failed / claim guard──▶ refused         ▼
//                                                                 resolved
//
// The claim is ONE guarded UPDATE written BEFORE the call: it freezes the
// request, stamps a fresh claim token, and only succeeds for the lifecycle
// generation the submission currently names (R1). So:
//   - two runs (or two generations) can never both dispatch one effect;
//   - Workflow re-running a step after a crash finds the row `dispatched` with
//     no outcome, and NEVER calls the provider again: it reconciles from
//     provider evidence (only Amphora has a correlation key) or the effect
//     becomes `unknown` — an outbox alert, and a human decides with
//     scripts/resolve-effect.ts. Correos labels cannot be cancelled and Shopify
//     returns cannot be un-created, so "probably didn't happen" is never a
//     reason to send again.
//
// The send fence (T7 §1a, Santi 2026-12-01). A step invocation can outlive its
// run (cancellation is cooperative, delivery at-least-once) and the SDK pins
// its combined flow handler at maxDuration "max", so no lease of ours bounds a
// sender. Instead:
//   (i)  re-entry marks a `dispatched` row `unknown` at once and alerts —
//        nothing is ever re-sent automatically;
//   (ii) the claimant's own outcome write is guarded by its claim_token and
//        `state IN ('dispatched', 'unknown')`: a slow-but-alive sender's truth
//        clears the `unknown`; an operator's decision (`resolved`) is never
//        overwritten;
//   (iii) an operator's `--redispatch` is refused until the row's own
//        `dispatched_at + SEND_FENCE` (lib/lifecycle/resolveEffect.ts), above
//        Vercel's documented ceiling for any function — read from the row, so
//        it holds across deployments.
//
// Workflow's event log is the orchestration record; this table is the record
// of what was done to the outside world — the one the portal, the dashboard
// and recovery read.
import { sql, type SQL } from "drizzle-orm";
import { FatalError, RetryableError } from "workflow";
import { readQuery, writeDb } from "@/db/drizzle";
import { cancellationNotice, lifecycleMayDispatch, mayBeConfirmed } from "@/lib/submissionStates";
import type { VerifiedOrderId, WriteCapability } from "@/lib/server/identity";
import { noteQueued, opsAlertStatement } from "@/lib/server/opsAlertOutbox";
import { ServiceNotConfigured } from "@/lib/server/serviceEnv";
import { neverSendsAgain } from "./effectStates";
import { registrationLocks, registrationMembers, withFrozenMembers, MEMBERSHIP_CHANGED } from "@/lib/parcels/locks";
import { REFUSAL_CONTINUES } from "./lanes";
import { changeFailure } from "@/lib/methodChange/outcomes";
import { askFailure, noticeSuppressedConsequence } from "@/lib/collection/outcomes";
import { releaseRefused, reserveEnded, STOCK_HOLD_REFUSAL_NEXT } from "@/lib/stockHolds/outcomes";
import { stockHoldRelease } from "@/lib/stockHolds/predicates";
import { bindingIndexRefused, effectOwnerUncontested, type IdentityConflict } from "@/lib/server/amphoraIdentity";

/**
 * The owner an effect row names for its consequence: its method change
 * (drizzle/0025 `method_change_id`) or its collection request (drizzle/0027
 * `collection_request_id`, with the parcel it is on).
 */
const changeOf = (
  row: Pick<EffectRow, "method_change_id" | "command_key" | "collection_request_id" | "registration_id" | "stock_hold_id">
) => ({
  methodChangeId: row.method_change_id ?? null,
  collectionRequestId: row.collection_request_id ?? null,
  registrationId: row.registration_id ?? null,
  stockHoldId: row.stock_hold_id ?? null,
  commandKey: row.command_key,
});

export type EffectKind =
  | "shopify_return"
  | "correos_label"
  | "amphora_create"
  | "amphora_approve"
  | "amphora_pickup"
  | "notify"
  /** Exchange reservation plan (drizzle/0029): an exchange line's replacement held at Amphora, and its release. */
  | "amphora_reserve"
  | "amphora_reserve_release";

/** An effect is named by its owner, kind and command key — never by content. */
export type ShipmentEffectRef = { shipmentId: string; kind: EffectKind; commandKey: string };
/**
 * F4-3 R8 / Q4: an effect owned by a PARCEL (registration), not by one
 * submission's shipment — a milestone or incident email, one per parcel
 * (UNIQUE (registration_id, command_key)) — and (cm-plan N1, drizzle/0027)
 * the parcel's collection ask, `amphora_pickup`, owned by its request. Never
 * planned (one-owner CHECK).
 */
export type RegistrationEffectRef = { registrationId: string; kind: "notify" | "amphora_pickup"; commandKey: string };
export type EffectRef = ShipmentEffectRef | RegistrationEffectRef;
export const isRegistrationRef = (ref: EffectRef): ref is RegistrationEffectRef => "registrationId" in ref;

/**
 * Who is running the effect: the submission, its order, the generation (R1),
 * and the write capability — minted by the workflow step that runs it (a step
 * is invoked only by Workflow's own queue), never here.
 *
 * `generation: null` is the unplanned-effect executor (F4-2 §1, R7:
 * workflows/effectDispatch.ts): an effect with no plan position (`seq IS
 * NULL`) is owned by its own row — claim token, `dispatched_at`, state — not
 * by a submission generation, so it may be claimed by whoever runs it while
 * the submission may still dispatch, and the claim writes no generation.
 */
export type LifecycleScope = { submissionId: string; orderId: string; generation: number | null; job: VerifiedOrderId };

/**
 * Who runs a REGISTRATION-owned effect: its order and the executor's
 * credential. No submission (the parcel owns it, whoever its members are) and
 * no generation (it is unplanned: the row is its own owner, R7). It has no
 * consequence for any submission.
 */
export type RegistrationScope = { submissionId: null; orderId: string; generation: null; job: VerifiedOrderId };
export type EffectScope = LifecycleScope | RegistrationScope;

/**
 * `historical` (R8): a send made before the lifecycle, converted at cutover —
 * never claimed, never dispatched, counts for suppression. `superseded`
 * (R8, §8): never to be sent — its parcel left `live`, or (T8) its approval's
 * attempt was overridden. Both terminal; no engine writer matches them.
 */
export type EffectState =
  | "undispatched"
  | "dispatched"
  | "confirmed"
  | "rejected"
  | "unknown"
  | "resolved"
  | "refused"
  | "historical"
  | "superseded";
export const EFFECT_STATES: readonly EffectState[] = [
  /** Not sent yet (it may be waiting for another effect). */
  "undispatched",
  /** Being sent now. */
  "dispatched",
  /** Done: the provider confirmed it. */
  "confirmed",
  /** The provider said a definitive "no". */
  "rejected",
  /** Sent, but whether it took is not known: an operator decides (resolve-effect). */
  "unknown",
  /** An operator decided its outcome (see `resolution`). */
  "resolved",
  /** We refused to send it (a guard said it must not be sent). */
  "refused",
  /** Sent before the lifecycle existed; never sent again. */
  "historical",
  /** Never to be sent: what it was for no longer applies. */
  "superseded",
];

/**
 * T7 §1a: how long after a claim's `dispatched_at` its sender may still be
 * alive. Above Vercel's documented function ceiling (800 s for "max", 1800 s
 * for the per-function beta); tests/lifecycleFence.test.ts holds it above
 * every maxDuration this repo configures.
 */
export const SEND_FENCE_SECONDS = 30 * 60;

export type EffectRow = {
  id: string;
  /** The owner: exactly one of the two (drizzle/0020 one-owner CHECK). */
  shipment_id: string | null;
  registration_id: string | null;
  kind: EffectKind;
  command_key: string;
  state: EffectState;
  generation: number | null;
  claim_token: string | null;
  request: unknown;
  external_id: string | null;
  evidence: unknown;
  last_error: string | null;
  resolution: "confirmed" | "rejected" | "redispatch" | null;
  /** One id per operator decision (resolveEffect.ts): what an adoption is bound to (T9.3, R1-4). */
  resolution_id: string | null;
  seq: number | null;
  dispatched_at: Date | string | null;
  applied_at: Date | string | null;
  /** Change-method (drizzle/0025): the method change that owns this effect, if one does. */
  method_change_id?: string | null;
  /** cm-plan N1 (drizzle/0027): the collection request that owns this ask or notice, if one does. */
  collection_request_id?: string | null;
  /** drizzle/0029: the Amphora stock hold this reserve or release is for, if it is one. */
  stock_hold_id?: string | null;
  /** drizzle/0029: the provider accepted this send; its effect awaits a later read (`awaiting-confirmation`). */
  awaiting_confirmation_at?: Date | string | null;
};

/**
 * What a provider adapter says happened to ONE dispatch. The adapter must
 * classify; it never throws for a provider answer:
 *  - `confirmed`: the provider did it; `externalId` is its id for the thing.
 *  - `rejected`: the provider refused, definitively (validation, business rule).
 *  - `not-sent`: provably never reached the provider, or refused before
 *    acceptance in a way it documents as safe to repeat (connection refused,
 *    429, a 5xx the provider documents as not applied). The claim is released
 *    and Workflow retries the step.
 *  - `ambiguous`: it may have happened (timeout after send, 5xx after send, a
 *    response we cannot read). The effect becomes `unknown`.
 * A THROW from the adapter is treated as `ambiguous`: the request had left.
 * `payload` is handed to `onConfirmed` and NOT stored as evidence (a label PDF
 * belongs in return_labels, not in the effect row).
 */
export type DispatchOutcome =
  | { kind: "confirmed"; externalId: string | null; evidence: unknown; payload?: unknown }
  | { kind: "rejected"; reason: string; evidence: unknown }
  | { kind: "not-sent"; reason: string; retryAfter?: number }
  | { kind: "ambiguous"; reason: string; evidence?: unknown }
  /**
   * Exchange reservation plan R2-5 (live check L2, 2026-12-07): the provider
   * ACCEPTED the request, and its effect is confirmed only by a later read of
   * the provider (`reconcile`) — an Amphora cancel answers 200 while the order
   * stays reserved for up to ~60 s. The row stays `dispatched` (its claim
   * kept), with `awaiting_confirmation_at` set (drizzle/0029); whoever re-enters it
   * inside the send fence reads again and confirms, or leaves it dispatched;
   * past the fence, re-entry is the ordinary one (read, else `unknown`).
   */
  | { kind: "awaiting-confirmation"; reason: string; evidence?: unknown }
  /**
   * R1-A4 (D6-A): the dispatch's own read-back contradicts the owner's
   * binding. Persisted AS READ (`identityConflict`, the effect `unknown`) —
   * never handed to another read that could answer differently and lose it.
   */
  | { kind: "conflict"; conflict: IdentityConflict; reason: string };

/**
 * Provider evidence read for a `dispatched` effect with no recorded outcome
 * (F4 cutover B4, D6-A): a correlation read's four results
 * (lib/server/amphoraIdentity.ts), checked against the owner's binding, cross
 * this boundary typed — never collapsed into confirmed/absent:
 *  - `confirmed`  one(id), agreeing with the binding, with the effect's own
 *                 evidence verified (an approval's state, a release's CANCELLED);
 *  - `absent`     a complete read shows nothing (or not the effect's evidence):
 *                 re-entry makes it `unknown`, a human decides;
 *  - `conflict`   contradictory evidence (several records under our key, or
 *                 one that disagrees with the bound id or is another owner's):
 *                 `unknown`, the conflict persisted on its owner
 *                 (`identityConflict`) in the same transaction — never confirmed;
 *  - `incomplete` the read failed: nothing is decided, nothing written but
 *                 the reason; the row stays `dispatched` for a later read.
 * None of these ever sends: re-entry never re-sends.
 */
export type ReconcileOutcome =
  | { kind: "confirmed"; externalId: string | null; evidence: unknown }
  | { kind: "absent" }
  | { kind: "conflict"; conflict: IdentityConflict; reason: string }
  | { kind: "incomplete"; reason: string };

/**
 * What the lifecycle gets back. `unknown`, `rejected` and `withheld` are
 * answers, not throws. A rejection says whose "no" it was (`state`): the
 * provider's (`rejected`), an operator's (`resolved`), or OURS (`refused`: a
 * prerequisite failed before anything was claimed) — lanes.ts `resultStops`
 * decides from that whether the lifecycle stops (T7 §2, N2).
 * `withheld`: a claim guard said this effect must not be sent now (§1d).
 */
export type EffectResult =
  | { status: "confirmed"; externalId: string | null; evidence: unknown }
  /** Sent and accepted; its confirmation awaits a later read (`awaiting-confirmation`). */
  | { status: "dispatched"; effectId: string; reason: string }
  | { status: "rejected"; reason: string; state: "rejected" | "resolved" | "refused" }
  | { status: "withheld"; reason: string }
  | { status: "waiting"; reason: string }
  | { status: "superseded" }
  | { status: "unknown"; effectId: string };

/**
 * D6-A, at the confirmation that binds: `agrees` is the owner's binding
 * agreeing with the id (over no alias: a self-contained predicate);
 * `conflict(when, effectId)` the durable conflict row written instead when it
 * does not (lib/server/amphoraIdentity.ts `ownerBinding`: binding, exclusive ownership and no undecided conflict, one predicate).
 */
export type BindingCheck = { agrees: SQL; conflict: (when: SQL, effectId: string) => SQL };

export type EffectSpec<Req> = {
  ref: EffectRef;
  /** A shipment ref runs under a LifecycleScope, a registration ref under a RegistrationScope. */
  scope: EffectScope;
  /**
   * Build the frozen request. Reads configuration first: a
   * `ServiceNotConfigured` here (a preview without that provider, D3) leaves the
   * effect `undispatched` with `last_error`, alerts, and ends the run — nothing
   * left the process, so it is never `unknown`. A `FatalError` is a permanent
   * refusal of THIS effect (wrong order of effects, no resolvable SKU, an
   * approve for a non-verified attempt): the effect becomes `refused` with
   * `last_error`, ops is alerted, and it is never dispatched (T7 §1b). Any
   * other throw is a failed read: Workflow retries the step.
   */
  prepare: () => Promise<Req>;
  /**
   * T7 §1d: a condition the claim itself must satisfy, evaluated AFTER the
   * effect's owner is locked (`sh` is the shipment row; for a registration-
   * owned effect `r` is the registration row), in the claim's fresh
   * READ COMMITTED snapshot. False → the effect is `refused` ("withheld:
   * <reason>", no alert) and the run gets `withheld`. A writer that could make
   * it false takes the same shipment lock first (the producer contract in
   * lanes.ts), so the claim's commit is the send boundary.
   */
  claimGuard?: (request: Req) => { holds: SQL; reason: string };
  /**
   * F4-2 Q3 (rev 2 R2): what must already be TRUE elsewhere before this
   * effect may even be prepared — data written by another effect or an
   * operator (an approval needs its parcel's Amphora record). `ready` is read
   * BEFORE `prepare`; `holds` is the same condition over the claim's `sh`,
   * re-checked by the claim under the R3-5 locks. Not ready → `waiting`:
   * nothing changes, the effect stays `undispatched`, and the writer of the
   * missing data wakes it (lib/lifecycle/dispatch.ts) — never a refusal.
   */
  prerequisite?: { ready: () => Promise<boolean>; holds: SQL; reason: string };
  dispatch: (request: Req, effectId: string) => Promise<DispatchOutcome>;
  /** Only for providers with a correlation key (Amphora: external_id). */
  reconcile?: (row: EffectRow) => Promise<ReconcileOutcome>;
  /**
   * Domain writes that must land in the SAME transaction as `confirmed` (e.g.
   * the Shopify return's ids and the submission's `accepted`), recorded as
   * applied (`applied_at`, T7 §1c). Each statement must include `guard`, so it
   * changes nothing unless this claim still holds. `request` is the FROZEN
   * request (F4-1 T9.5, R1-5): the claimant's own, or `row.request` on
   * re-entry, reconcile and adoption — what was checked is what is applied.
   */
  onConfirmed?: (outcome: { externalId: string | null; evidence: unknown; payload?: unknown }, guard: SQL, request: Req) => SQL[];
  /**
   * An operator resolved this effect `confirmed` (scripts/resolve-effect.ts)
   * with only the provider's id: read the provider by that id — a read, never a
   * send — so `onConfirmed` can write what a dispatch would have written.
   * Applied once, by the next run, with `applied_at` (guarded `applied_at IS
   * NULL`); `onConfirmed` statements must still be idempotent.
   */
  adopt?: (externalId: string, request: Req) => Promise<{ externalId: string | null; evidence: unknown }>;
  /**
   * F4 cutover B4 (D6-A): for an effect whose confirmation BINDS a provider id
   * to an owner (a parcel's Amphora return, a hold's Amphora order) — the
   * predicate "the owner's binding agrees with `externalId`": unbound (and the
   * id is no other owner's) or bound to exactly it. Evaluated in the
   * confirmation's own transaction, after the locks: `onConfirmed` and the
   * `confirmed` write carry it, and when it is false the effect becomes
   * `unknown` with the conflict persisted (`identityConflict`) instead —
   * never a merge, never a silently kept other id.
   */
  binding?: (externalId: string | null, request: Req) => BindingCheck;
  /**
   * The durable record of contradictory evidence on this effect's owner
   * (drizzle/0032 `provider_identity_conflicts`), written only `when` holds.
   * Required wherever `reconcile` can answer `conflict` or `binding` is given.
   */
  identityConflict?: (conflict: IdentityConflict, request: Req, effectId: string, when: SQL) => SQL;
};

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const writer = (scope: EffectScope) => writeDb(scope.job);

type Alert = { dedupeKey: string; subject: string; body: string };

/**
 * The submission-level consequence of a definitive negative outcome (F4-1
 * T9.4): a statement over the `changed` CTE (it must change nothing unless
 * `changed` has a row) and the alert that reports it.
 */
export type Consequence = {
  statement: SQL;
  /** Null: a consequence ops need not hear of (e.g. a change completed, cm-plan N1 R2-6). */
  alert: Alert | null;
  /**
   * More of the same consequence, each a data-modifying CTE over `sub` (it
   * must change nothing unless `sub` has a row) and never touching the row
   * `changed` decided (one statement updates a row once).
   */
  follow?: SQL[];
};

/** The consequence's CTEs after `changed`: `sub`, its follow-ups, and the consequence's alert `q2`. */
function consequenceCtes(consequence: Consequence | null): SQL {
  const none = sql`SELECT NULL::uuid AS id WHERE false`;
  const follow = (consequence?.follow ?? []).map((f, i) => sql`, ${sql.raw(`f${i}`)} AS (${f})`);
  return sql`sub AS (${consequence ? consequence.statement : none})${sql.join(follow, sql``)},
             q2 AS (${consequence?.alert ? opsAlertStatement(consequence.alert, sql`EXISTS (SELECT 1 FROM sub)`) : none})`;
}

/**
 * A definitive outcome, its consequence and their alerts, as ONE statement
 * (F4-1 T9.4, generalising Codex #1's change-with-alert):
 *
 *   WITH changed AS (<the effect's state change … RETURNING>),
 *        sub     AS (<the consequence, only if changed>),
 *        q1      AS (<the effect's alert, only if changed>),
 *        q2      AS (<the consequence's alert, only if sub changed>)
 *
 * All of it commits or none of it does, so no crash and no failed outbox
 * insert can leave a state without its consequence or its alert. `cap` is the
 * writer's credential: the run's, or an operator job's (resolveEffect.ts).
 */
export async function terminalWrite(
  cap: WriteCapability,
  /** R3-5 (Codex F6): the lock prefix taken FIRST — `effectLocks` — so the
   *  consequence's submission is locked before the effect row, as every claim does. */
  locks: SQL[],
  change: SQL,
  effectAlert: Alert | null,
  consequence: Consequence | null = null
): Promise<{ changed: boolean; consequence: boolean }> {
  const changed = sql`EXISTS (SELECT 1 FROM changed)`;
  const results = await writeDb(cap).transact([
    ...locks,
    sql`WITH changed AS (${change}),
             ${consequenceCtes(consequence)},
             q1 AS (${effectAlert ? opsAlertStatement(effectAlert, changed) : sql`SELECT NULL::uuid AS id WHERE false`})
        SELECT (SELECT count(*) FROM changed)::int AS changed, (SELECT count(*) FROM sub)::int AS sub,
               (SELECT count(*) FROM q1)::int AS q1, (SELECT count(*) FROM q2)::int AS q2`,
  ]);
  const rows = results[results.length - 1];
  const result = rows?.[0] ?? { changed: 0, sub: 0, q1: 0, q2: 0 };
  if (effectAlert && Number(result.q1) > 0) noteQueued(effectAlert);
  if (consequence?.alert && Number(result.q2) > 0) noteQueued(consequence.alert);
  return { changed: Number(result.changed) > 0, consequence: Number(result.sub) > 0 };
}

/** A state change and the alert that reports it, with no consequence (`terminalWrite`). True if it happened. */
async function changeWithAlert(scope: EffectScope, locks: SQL[], change: SQL, alert: Alert): Promise<boolean> {
  return (await terminalWrite(scope.job, locks, change, alert)).changed;
}

/**
 * R3-5 for a write to ONE effect row (Codex F6): submission → shipment →
 * registration (`lifecycleLockPrefix`) → the effect. Every terminal,
 * refusal and operator writer of an effect takes it, so none of them holds the
 * effect while waiting for the submission a claim already holds.
 */
export function effectLocks(scope: { submissionId: string; orderId: string }, shipmentId: string, effectId: string): SQL[] {
  return [
    ...lifecycleLockPrefix(scope, shipmentId),
    sql`SELECT id FROM shipment_effects WHERE id = ${effectId} AND shipment_id = ${shipmentId} FOR UPDATE`,
  ];
}

/** Whose definitive "no" it was. `unknown` is never one: it fails nothing. */
export type RefusalOutcome = "provider-rejected" | "our-refused" | "operator-rejected";

/** R1-8: what a failed submission's alerts tell a human — never `--redispatch`. */
export const FAILED_SUBMISSION_CONTRACT =
  "Its money is decided by hand and its lines are released by the audited release (F4-2); the customer resubmits.";

/**
 * The consequence of a definitive negative outcome, by kind AND outcome
 * (F4-1 T9.4, R1-2). For `shopify_return`, every such outcome fails the
 * submission — `failed`, alerted `submission-failed:<id>` — while it may still
 * be confirmed; there is no Shopify return, so nothing downstream can happen.
 * Every other kind: none (the Shopify return exists; the submission is not
 * failed). What was paid and the PaymentIntent are read first: both are
 * immutable once a submission is processing.
 */
export async function refusalConsequence(
  kind: EffectKind,
  outcome: RefusalOutcome,
  ctx: {
    submissionId: string | null;
    orderId: string;
    reason: string;
    methodChangeId?: string | null;
    collectionRequestId?: string | null;
    registrationId?: string | null;
    /** drizzle/0029: the stock hold a reserve or release names (its own row, rule 4). */
    stockHoldId?: string | null;
    commandKey?: string;
  }
): Promise<Consequence | null> {
  // Exchange reservation plan R2-3 / R2-5: a reserve that will never be held
  // ends its hold (nothing is at Amphora); a release Amphora (or an operator)
  // refused holds the submission's settlement — lib/stockHolds/outcomes.ts.
  if (kind === "amphora_reserve" && ctx.stockHoldId) return reserveEnded(ctx.stockHoldId, outcome, ctx);
  // P3: a release refused BEFORE it was sent holds settlement too — the hold is not released either way.
  if (kind === "amphora_reserve_release" && ctx.stockHoldId) return releaseRefused(ctx.stockHoldId, outcome, ctx);
  // cm-plan N1: a collection request's ask that will never happen fails the
  // request (and its change owner) — lib/collection/outcomes.ts. The row names
  // the request (rule 4); the request names its change.
  if (kind === "amphora_pickup" && ctx.collectionRequestId) {
    const [owner] = rowsOf(
      await readQuery(sql`
        SELECT c.method_change_id, mc.submission_id FROM collection_requests c
          LEFT JOIN method_changes mc ON mc.id = c.method_change_id
         WHERE c.id = ${ctx.collectionRequestId}::uuid AND c.order_id = ${ctx.orderId}`)
    );
    if (!owner) return null;
    return askFailure(ctx.collectionRequestId, owner.method_change_id ? String(owner.method_change_id) : null, {
      orderId: ctx.orderId,
      registrationId: ctx.registrationId ?? "",
      submissionId: owner.submission_id ? String(owner.submission_id) : ctx.submissionId,
      commandKey: ctx.commandKey ?? "",
      reason: ctx.reason,
    });
  }
  // cm-plan N1 R2-6: the request's "booked for <date>" notice withheld because
  // the customer already heard of a later milestone completes its change
  // owner (`superseded-by-journey`); the statement itself checks that cause.
  if (kind === "notify" && ctx.collectionRequestId && outcome === "our-refused") {
    return noticeSuppressedConsequence(ctx.collectionRequestId);
  }
  // Change-method C7: a change's approve that will never happen fails the
  // change (its own row names it, rule 4) — lib/methodChange/outcomes.ts.
  if (ctx.methodChangeId && kind === "amphora_approve" && ctx.submissionId) {
    return changeFailure(ctx.methodChangeId, { ...ctx, submissionId: ctx.submissionId, kind, commandKey: ctx.commandKey ?? "" });
  }
  if (kind !== "shopify_return" || !ctx.submissionId) return null;
  const [paid] = rowsOf(
    await readQuery(sql`
      SELECT stripe_charge_cents, stripe_payment_intent FROM return_submissions
       WHERE id = ${ctx.submissionId} AND order_id = ${ctx.orderId}`)
  );
  const paidCents = Number(paid?.stripe_charge_cents ?? 0);
  const who =
    outcome === "provider-rejected"
      ? "Shopify refused the return"
      : outcome === "our-refused"
        ? "the lifecycle refused to send the return (a prerequisite is not true)"
        : "an operator rejected the return";
  return {
    statement: sql`
      UPDATE return_submissions s
         SET state = 'failed', failed_at = now(), failed_reason = ${ctx.reason}
       WHERE s.id = ${ctx.submissionId} AND s.order_id = ${ctx.orderId}
         AND ${mayBeConfirmed(sql`s`)}
         AND EXISTS (SELECT 1 FROM changed)
      RETURNING s.id`,
    alert: {
      dedupeKey: `submission-failed:${ctx.submissionId}`,
      subject: `RETURN REFUSED — order ${ctx.orderId}`,
      body: [
        `The customer's return could not be created in Shopify: ${who}. Nothing was booked.`,
        ``,
        `Order:       ${ctx.orderId}`,
        `Submission:  ${ctx.submissionId} (now failed)`,
        `Reason:      ${ctx.reason}`,
        ...(ctx.reason === "shopify-request-open"
          ? [`             The customer has a return REQUESTED in Shopify that holds these items. Decline or process it there first.`]
          : []),
        ``,
        paidCents > 0
          ? `They PAID ${(paidCents / 100).toFixed(2)} EUR (intent ${paid?.stripe_payment_intent ?? "?"}).`
          : `Nothing was charged.`,
        FAILED_SUBMISSION_CONTRACT,
      ].join("\n"),
    },
  };
}

/** Insert the effect if it does not exist (SELF approvals are per tracking attempt). */
export async function ensureEffect(scope: LifecycleScope, ref: ShipmentEffectRef): Promise<void> {
  await writer(scope).execute(sql`
    INSERT INTO shipment_effects (shipment_id, kind, command_key)
    SELECT ${ref.shipmentId}, ${ref.kind}, ${ref.commandKey}
     WHERE EXISTS (SELECT 1 FROM return_shipments sh
                    WHERE sh.id = ${ref.shipmentId} AND sh.submission_id = ${scope.submissionId}
                      AND sh.order_id = ${scope.orderId})
    ON CONFLICT (shipment_id, kind, command_key) DO NOTHING`);
}

/** The effect row, scoped to its owner — the lifecycle's own shipment, or the parcel of the order. Null if absent. */
export async function loadEffect(scope: EffectScope, ref: EffectRef): Promise<EffectRow | null> {
  const rows = rowsOf(
    await readQuery(
      isRegistrationRef(ref)
        ? sql`
      SELECT e.* FROM shipment_effects e
       WHERE e.registration_id = ${ref.registrationId} AND e.order_id = ${scope.orderId}
         AND e.kind = ${ref.kind} AND e.command_key = ${ref.commandKey}`
        : sql`
      SELECT e.* FROM shipment_effects e
        JOIN return_shipments sh ON sh.id = e.shipment_id
       WHERE e.shipment_id = ${ref.shipmentId} AND e.kind = ${ref.kind} AND e.command_key = ${ref.commandKey}
         AND sh.submission_id = ${scope.submissionId} AND sh.order_id = ${scope.orderId}`
    )
  );
  return (rows[0] as EffectRow | undefined) ?? null;
}

/**
 * Who owns an effect, for every writer of it: a submission's shipment (the
 * lifecycle, R1) or a parcel (F4-3 R8 / Q4).
 */
type Owner =
  | { kind: "shipment"; scope: LifecycleScope; shipmentId: string }
  | { kind: "registration"; scope: RegistrationScope; registrationId: string };

function ownerOf(spec: Pick<EffectSpec<unknown>, "ref" | "scope">): Owner {
  if (isRegistrationRef(spec.ref)) {
    if (spec.scope.submissionId !== null) throw new Error(`registration effect ${spec.ref.commandKey} run under a submission scope`);
    return { kind: "registration", scope: spec.scope as RegistrationScope, registrationId: spec.ref.registrationId };
  }
  if (spec.scope.submissionId === null) throw new Error(`shipment effect ${spec.ref.kind} run without a submission`);
  return { kind: "shipment", scope: spec.scope as LifecycleScope, shipmentId: spec.ref.shipmentId };
}

/** The owner's lines in an alert. */
const ownerLines = (owner: Owner): string[] =>
  owner.kind === "shipment" ? [`Submission:  ${owner.scope.submissionId}`] : [`Parcel:      ${owner.registrationId} (registration)`];
const ownerName = (owner: Owner) =>
  owner.kind === "shipment" ? `submission ${owner.scope.submissionId}` : `parcel ${owner.registrationId}`;

/**
 * R3-5 for every writer of ONE effect, taken FIRST, then the effect row:
 *  - a shipment's effect: its submission → shipment → registration
 *    (`lifecycleLockPrefix`);
 *  - a registration's effect (Q4): its member submissions, FROZEN once
 *    (`withFrozenMembers`), → their shipments → the registration — the
 *    observer's prefix (lib/parcels/locks.ts). A member that joined after
 *    the freeze refuses (`membership-changed`); nothing is retried here — the
 *    effect stays as it was and the next invocation re-plans (rule 1).
 */
/** Whose locks an effect write takes: identity only, no credential (the write's caller holds that). */
type LockOwner =
  | { kind: "shipment"; scope: { submissionId: string; orderId: string }; shipmentId: string }
  | { kind: "registration"; registrationId: string };

async function withOwnerLocks<T>(owner: LockOwner, effectId: string, body: (locks: SQL[]) => Promise<T>): Promise<
  { ok: true; value: T } | { ok: false; refused: typeof MEMBERSHIP_CHANGED }
> {
  const effectLock = sql`SELECT id FROM shipment_effects WHERE id = ${effectId} FOR UPDATE`;
  if (owner.kind === "shipment") {
    return { ok: true, value: await body([...lifecycleLockPrefix(owner.scope, owner.shipmentId), effectLock]) };
  }
  return withFrozenMembers(
    () => registrationMembers(owner.registrationId),
    (members) => body([...registrationLocks(owner.registrationId, members), effectLock])
  );
}

/**
 * An operator's decision on ONE effect (resolveEffect.ts) under its owner's
 * R3-5 prefix, then the effect — the same locks a claim takes. A parcel's
 * member set is frozen; a member that joined refuses (`membership-changed`).
 */
export function withEffectOwnerLocks<T>(
  owner: { submissionId: string; orderId: string; shipmentId: string } | { registrationId: string },
  effectId: string,
  body: (locks: SQL[]) => Promise<T>
) {
  return withOwnerLocks(
    "registrationId" in owner
      ? { kind: "registration", registrationId: owner.registrationId }
      : { kind: "shipment", scope: { submissionId: owner.submissionId, orderId: owner.orderId }, shipmentId: owner.shipmentId },
    effectId,
    body
  );
}

/**
 * The claimant's OWN outcome write (confirmed / rejected / unknown / release)
 * of a registration's effect: the registration, then the effect — an ordered
 * suffix of R3-5 (it never takes an earlier level after a later one), with no
 * member set to go stale: what a sent email's outcome records must never be
 * lost to a parcel gaining a member. A shipment's effect takes its full prefix.
 */
function outcomeLocks(owner: Owner, effectId: string): SQL[] {
  const effectLock = sql`SELECT id FROM shipment_effects WHERE id = ${effectId} FOR UPDATE`;
  if (owner.kind === "shipment") return [...lifecycleLockPrefix(owner.scope, owner.shipmentId), effectLock];
  return [
    sql`SELECT r.id FROM parcel_registrations r
         WHERE r.id = ${owner.registrationId} AND r.order_id = ${owner.scope.orderId} FOR UPDATE`,
    effectLock,
  ];
}

/**
 * `e` is still undispatched and its owner may send it: the condition every
 * claim — and every refusal — is written under, with the FROM it needs.
 *  - a shipment's: THIS generation owns its submission (R1), which may still
 *    dispatch;
 *  - a registration's: unplanned, of THIS parcel of THIS order, and the parcel
 *    is `live` (a cancelled or reissued parcel's emails are superseded).
 */
function ownedBy(owner: Owner, effectId: string): { from: SQL; where: SQL } {
  if (owner.kind === "registration") {
    return {
      from: sql`parcel_registrations r`,
      where: sql`
         e.id = ${effectId} AND e.state = 'undispatched' AND e.seq IS NULL
         AND e.registration_id = ${owner.registrationId} AND e.order_id = ${owner.scope.orderId}
         AND r.id = e.registration_id AND r.order_id = e.order_id AND r.state = 'live'`,
    };
  }
  const scope = owner.scope;
  return {
    from: sql`return_shipments sh, return_submissions s`,
    where: sql`
         e.id = ${effectId} AND e.state = 'undispatched'
         AND sh.id = e.shipment_id AND sh.submission_id = ${scope.submissionId} AND sh.order_id = ${scope.orderId}
         AND s.id = sh.submission_id AND s.order_id = sh.order_id
         AND ${scope.generation === null ? sql`e.seq IS NULL` : sql`s.lifecycle_generation = ${scope.generation}`}
         AND (${lifecycleMayDispatch(sql`s`)} OR ${cancellationNotice(sql`e`, sql`s`)} OR ${stockHoldRelease(sql`e`)})`,
  };
}

/**
 * F4-4a R3-5: the one lock order, everywhere —
 *   submission → shipment(s) ORDER BY id → registration → effect / command → ops rows.
 * The prefix every effect claim, confirmation and adoption takes before it
 * touches its effect: this submission, its shipment, the parcel that shipment
 * travels in. A cancellation, an admission, an observer and an operator take
 * the same prefix (lib/server/submissionScope.ts, lib/settlement/ledger.ts,
 * lib/parcels/locks.ts), so no two of them ever wait on each other in reverse.
 */
export function lifecycleLockPrefix(scope: { submissionId: string; orderId: string }, shipmentId: string): SQL[] {
  return [
    sql`SELECT s.id FROM return_submissions s
         WHERE s.id = ${scope.submissionId} AND s.order_id = ${scope.orderId}
           FOR UPDATE`,
    sql`SELECT sh.id FROM return_shipments sh
         WHERE sh.id = ${shipmentId} AND sh.submission_id = ${scope.submissionId}
           AND sh.order_id = ${scope.orderId}
           FOR UPDATE`,
    sql`SELECT r.id FROM parcel_registrations r
         WHERE r.id = (SELECT sh.registration_id FROM return_shipments sh
                        WHERE sh.id = ${shipmentId} AND sh.submission_id = ${scope.submissionId})
           AND r.order_id = ${scope.orderId}
           FOR UPDATE`,
  ];
}

/**
 * R1-A4 (D6-A): the `waiting` reason of an effect whose owner (its stock hold,
 * or its parcel for an Amphora effect) has an undecided identity conflict.
 */
export const IDENTITY_CONTESTED = "identity-contested";

/** The effect's owner has no undecided identity conflict, read now (the claim re-checks it under the locks). */
async function ownerUncontestedNow(effectId: string): Promise<boolean> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT ${effectOwnerUncontested(sql`e`)} AS ok FROM shipment_effects e WHERE e.id = ${effectId}`)
  );
  return row?.ok === true;
}

type ClaimResult =
  | { kind: "claimed"; token: string }
  | { kind: "withheld"; reason: string }
  | { kind: "waiting"; reason: string }
  | { kind: "lost" };

/**
 * Claim: undispatched → dispatched, for THIS generation only, with the request
 * frozen. ONE transaction: lock the effect's shipment row, then the guarded
 * UPDATE — the row's state, the submission's generation and the claim guard
 * (§1d, evaluated after the lock in a fresh snapshot) decide who wins, never a
 * prior read. A failed claim guard records `refused` ("withheld: …") in the
 * same transaction.
 */
async function claim<Req>(spec: EffectSpec<Req>, row: EffectRow, request: unknown): Promise<ClaimResult> {
  const effectId = row.id;
  const { scope } = spec;
  const owner = ownerOf(spec);
  const token = crypto.randomUUID();
  // Codex F9: the guard binds to the FROZEN request this claim writes — the
  // parcel and attempt it was prepared for — never to whatever is current.
  const guard = spec.claimGuard?.(request as Req);
  const withheld = guard ? `withheld: ${guard.reason}` : null;
  // A withheld effect is OUR definitive "no": its consequence (a method
  // change's approve or pickup fails the change, C7) lands in the same
  // statement as the refusal (T9.4).
  const consequence = guard
    ? await refusalConsequence(row.kind, "our-refused", { submissionId: owner.scope.submissionId, orderId: owner.scope.orderId, reason: withheld!, ...changeOf(row) })
    : null;
  // Q3: the prerequisite, re-checked under the same locks; a guard refusal is
  // written only when it holds (an effect that waits is not refused).
  // R1-A4 (D6-A): the owner's identity is uncontested — part of readiness, so
  // a contested owner's effect waits (neither claimed nor refused).
  const ready = spec.prerequisite
    ? sql`AND (${spec.prerequisite.holds}) AND ${effectOwnerUncontested(sql`e`)}`
    : sql`AND ${effectOwnerUncontested(sql`e`)}`;
  const { from, where } = ownedBy(owner, effectId);
  const locked = await withOwnerLocks(owner, effectId, async (locks) => {
    const results = await writer(scope).transact([
      // The owner's prefix (R3-5). A cancellation takes this same prefix
      // before its hold (submissionScope.ts claimForCancellation), so the two
      // serialise: the guard below sees a hold committed before it, and a hold
      // taken after waits for this claim and then reads it dispatched (gap a).
      // An observer of the parcel locks it after the same shipments, so a
      // guard reading the registration reads it settled.
      ...locks,
      sql`
        UPDATE shipment_effects e
           SET state = 'dispatched', claim_token = ${token}, generation = ${scope.generation},
               request = ${JSON.stringify(request ?? null)}::jsonb, dispatched_at = now(), last_error = NULL
          FROM ${from}
         WHERE ${where}
           ${ready}
           ${guard ? sql`AND (${guard.holds})` : sql``}
        RETURNING e.claim_token`,
      ...(guard
        ? [
            sql`
              WITH changed AS (
                UPDATE shipment_effects e
                   SET state = 'refused', last_error = ${withheld}, outcome_at = now()
                  FROM ${from}
                 WHERE ${where}
                   ${ready}
                   AND NOT (${guard.holds})
                RETURNING e.id),
              ${consequenceCtes(consequence)}
              SELECT changed.id, (SELECT count(*) FROM q2)::int AS alerted FROM changed`,
          ]
        : []),
      ...(spec.prerequisite
        ? [
            sql`
              SELECT e.id FROM shipment_effects e, ${from}
               WHERE ${where}
                 AND NOT (${spec.prerequisite.holds})`,
          ]
        : []),
      sql`
        SELECT e.id FROM shipment_effects e, ${from}
         WHERE ${where}
           AND NOT ${effectOwnerUncontested(sql`e`)}`,
    ]);
    return { results, prefix: locks.length };
  });
  // A member joined the parcel after the freeze: nothing was written, the
  // effect is still undispatched; the next invocation re-plans (rule 1).
  if (!locked.ok) return { kind: "waiting", reason: MEMBERSHIP_CHANGED };
  const { results, prefix } = locked.value;
  const claimed = results[prefix] ?? [];
  if (claimed.length === 1) return { kind: "claimed", token: String(claimed[0].claim_token) };
  if (guard && (results[prefix + 1] ?? []).length === 1) {
    if (consequence?.alert && Number(results[prefix + 1][0].alerted) > 0) noteQueued(consequence.alert);
    return { kind: "withheld", reason: guard.reason };
  }
  if (spec.prerequisite && (results[results.length - 2] ?? []).length === 1) {
    return { kind: "waiting", reason: spec.prerequisite.reason };
  }
  if ((results[results.length - 1] ?? []).length === 1) return { kind: "waiting", reason: IDENTITY_CONTESTED };
  return { kind: "lost" };
}

/**
 * The claim still holds: the guard every outcome write carries. `unknown`
 * too: a re-entry may have marked it while this sender was still alive, and
 * the sender's truth clears it (§1a ii). Never `resolved` — a human decided.
 */
const CLAIMANT_STATES = sql.raw(`'dispatched', 'unknown'`);
const holds = (effectId: string, token: string) =>
  sql`EXISTS (SELECT 1 FROM shipment_effects g
               WHERE g.id = ${effectId} AND g.claim_token = ${token} AND g.state IN (${CLAIMANT_STATES}))`;

/**
 * The claimant's `confirmed`, with its domain writes, in ONE transaction.
 * D6-A: an effect whose confirmation binds a provider id (`spec.binding`)
 * confirms only while the owner's binding agrees — evaluated after the locks,
 * in every statement. When it does not, nothing of the confirmation is
 * written; the effect becomes `unknown` with the conflict persisted on its
 * owner and alerted (`conflict`). `lost`: the claim no longer holds.
 */
async function recordConfirmed<Req>(
  spec: EffectSpec<Req>,
  effectId: string,
  token: string,
  outcome: { externalId: string | null; evidence: unknown; payload?: unknown },
  request: Req
): Promise<"confirmed" | "conflict" | "lost"> {
  const binding = spec.binding?.(outcome.externalId, request) ?? null;
  const agrees = binding ? binding.agrees : sql`true`;
  const guard = sql`(${holds(effectId, token)} AND ${agrees})`;
  const statements = [
    // R3-5: submission, shipment, registration, then the effect — anyone else
    // touching this effect or its parcel waits for this transaction, and
    // `onConfirmed` (which may update the submission) holds every lock it needs.
    // A registration's effect: the parcel, then the effect (`outcomeLocks`).
    ...outcomeLocks(ownerOf(spec), effectId),
    ...(spec.onConfirmed?.(outcome, guard, request) ?? []),
    sql`
      UPDATE shipment_effects
         SET state = 'confirmed', external_id = ${outcome.externalId},
             evidence = ${JSON.stringify(outcome.evidence ?? null)}::jsonb, outcome_at = now(),
             applied_at = now()
       WHERE id = ${effectId} AND claim_token = ${token} AND state IN (${CLAIMANT_STATES}) AND ${agrees}
      RETURNING id`,
  ];
  let results: any[][];
  try {
    results = await writer(spec.scope).transact(statements);
  } catch (error) {
    // Phase B §3: another owner committed this id while the write waited on
    // the unique index — the binding disagrees; persisted below, now.
    if (!binding || !bindingIndexRefused(error)) throw error;
    results = [];
  }
  if ((results[results.length - 1] ?? []).length === 1) return "confirmed";
  if (!binding) return "lost";
  // The binding disagreed (or the claim was lost): the conflict, guarded by both.
  const row = await loadEffect(spec.scope, spec.ref);
  if (!row) return "lost";
  const reason = `the provider's id ${outcome.externalId ?? "(none)"} does not agree with its owner's binding`;
  const written = await markIdentityConflict(spec, row, token, reason, { identity: { observedId: outcome.externalId } }, (changed) =>
    binding.conflict(sql`(${changed} AND NOT ${agrees})`, effectId), sql`NOT ${agrees}`);
  return written ? "conflict" : "lost";
}

/**
 * The claimant's `unknown` for contradictory provider evidence (D6-A): the
 * state, the durable conflict row on the effect's owner (`record`, over the
 * `changed` condition) and the alert, ONE statement. `also`: a further
 * condition the change requires (the binding still disagrees). Never
 * `confirmed`, never re-sent.
 */
async function markIdentityConflict<Req>(
  spec: EffectSpec<Req>,
  row: Pick<EffectRow, "id" | "kind" | "command_key">,
  token: string,
  reason: string,
  evidence: unknown,
  record: (changed: SQL) => SQL,
  also: SQL = sql`true`
): Promise<boolean> {
  const owner = ownerOf(spec);
  const written = await terminalWrite(
    spec.scope.job,
    outcomeLocks(owner, row.id),
    sql`
      UPDATE shipment_effects
         SET state = 'unknown', last_error = ${`identity conflict: ${reason}`},
             evidence = ${JSON.stringify(evidence ?? null)}::jsonb, outcome_at = now()
       WHERE id = ${row.id} AND claim_token = ${token} AND state IN (${CLAIMANT_STATES}) AND ${also}
      RETURNING id`,
    {
      dedupeKey: `effect-identity-conflict:${row.id}`,
      subject: `RETURN EFFECT IDENTITY CONFLICT — ${row.kind} for ${ownerName(owner)}`,
      body: [
        `The provider's records contradict what the return lifecycle holds for a ${row.kind}${row.command_key ? ` (${row.command_key})` : ""}.`,
        `Nothing was confirmed, merged or released; the effect is unknown and its owner is blocked.`,
        ``,
        `Order:       ${spec.scope.orderId}`,
        ...ownerLines(owner),
        `Effect:      ${row.id}`,
        `Why:         ${reason}`,
        ``,
        `The conflict is recorded in provider_identity_conflicts. Check Amphora, decide which record is ours, then record it:`,
        `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --confirmed <external id> --by <you> --evidence "<what you saw>" --write`,
        `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --rejected --by <you> --evidence "<what you saw>" --write`,
      ].join("\n"),
    },
    { statement: record(sql`EXISTS (SELECT 1 FROM changed)`), alert: null }
  );
  return written.changed;
}

/**
 * The claimant's read failed (D6-A `incomplete`): nothing is decided. The row
 * stays `dispatched`, claim kept, with the reason; a later re-entry reads again
 * (never a send). Answered `dispatched`: the run stops here and recovery
 * re-enters it.
 */
async function noteIncomplete(scope: EffectScope, effectId: string, token: string, reason: string): Promise<EffectResult> {
  await writer(scope).execute(sql`
    UPDATE shipment_effects SET last_error = ${`read incomplete: ${reason}`}
     WHERE id = ${effectId} AND claim_token = ${token} AND state = 'dispatched'`);
  return { status: "dispatched", effectId, reason: `read incomplete: ${reason}` };
}

/**
 * Apply what a reconcile read found, for the claimant `token` (D6-A): one
 * agreeing record is confirmed; a conflict is `unknown` with its record;
 * `incomplete` stays dispatched. `absent` is the caller's (`onAbsent`).
 */
async function applyReconciled<Req>(
  spec: EffectSpec<Req>,
  row: EffectRow,
  token: string,
  found: ReconcileOutcome,
  request: Req,
  onAbsent: () => Promise<EffectResult>
): Promise<EffectResult> {
  switch (found.kind) {
    case "confirmed": {
      const written = await recordConfirmed(spec, row.id, token, found, request);
      if (written === "confirmed") return { status: "confirmed", externalId: found.externalId, evidence: found.evidence };
      if (written === "conflict") return { status: "unknown", effectId: row.id };
      return afterLostOutcome(spec, row.id);
    }
    case "conflict": {
      if (!spec.identityConflict) throw new Error(`effect ${row.id}: ${row.kind} reported an identity conflict it cannot record`);
      const record = spec.identityConflict;
      const written = await markIdentityConflict(spec, row, token, found.reason, { identity: found.conflict }, (changed) =>
        record(found.conflict, request, row.id, changed));
      return written ? { status: "unknown", effectId: row.id } : afterLostOutcome(spec, row.id);
    }
    case "incomplete":
      return noteIncomplete(spec.scope, row.id, token, found.reason);
    case "absent":
      return onAbsent();
  }
}

/**
 * The provider's definitive "no", by the claimant: the state, its alert and —
 * for a `shopify_return` — the submission's failure, one statement (T9.4).
 */
async function recordRejected(
  owner: Owner,
  row: EffectRow,
  token: string,
  reason: string,
  evidence: unknown
): Promise<boolean> {
  const scope = owner.scope;
  const consequence = await refusalConsequence(row.kind, "provider-rejected", {
    submissionId: owner.scope.submissionId,
    orderId: owner.scope.orderId,
    reason,
    ...changeOf(row),
  });
  const written = await terminalWrite(
    scope.job,
    outcomeLocks(owner, row.id),
    sql`
      UPDATE shipment_effects
         SET state = 'rejected', last_error = ${reason},
             evidence = ${JSON.stringify(evidence ?? null)}::jsonb, outcome_at = now()
       WHERE id = ${row.id} AND claim_token = ${token} AND state IN (${CLAIMANT_STATES})
      RETURNING id`,
    {
      dedupeKey: `effect-rejected:${row.id}`,
      subject: `RETURN STEP REFUSED — ${row.kind} for order ${scope.orderId}`,
      body: [
        `The provider refused ${row.kind}${row.command_key ? ` (${row.command_key})` : ""}. It will not be sent again.`,
        ``,
        `Order:       ${scope.orderId}`,
        ...ownerLines(owner),
        `Effect:      ${row.id}`,
        `Reason:      ${reason}`,
        ``,
        owner.kind === "registration"
          ? row.kind === "amphora_pickup"
            ? `The parcel's collection ask: its request failed. Ask Amphora for the collection date by hand.`
            : `A parcel's email: nothing else depends on it. Tell the customer by hand if they need it.`
          : afterRefusal(row.kind, consequence),
      ].join("\n"),
    },
    consequence
  );
  return written.changed;
}

/** What an effect's refusal alert tells a human to do next (R1-8). */
function afterRefusal(kind: EffectKind, consequence: Consequence | null): string {
  if (kind === "amphora_reserve" || kind === "amphora_reserve_release") return STOCK_HOLD_REFUSAL_NEXT[kind];
  if (consequence) return `The submission is failed. ${FAILED_SUBMISSION_CONTRACT}`;
  if (REFUSAL_CONTINUES.includes(kind)) return `The rest of the return carries on. Tell the customer by hand if they need it.`;
  return `The return lifecycle has stopped here. The Shopify return exists; decide by hand what the customer needs next.`;
}

/** Provably not sent: give the claim back so a retry can claim afresh. */
async function release(scope: EffectScope, effectId: string, token: string, reason: string) {
  await writer(scope).execute(sql`
    UPDATE shipment_effects
       SET state = 'undispatched', claim_token = NULL, generation = NULL, request = NULL,
           dispatched_at = NULL, outcome_at = NULL, awaiting_confirmation_at = NULL, last_error = ${reason}
     WHERE id = ${effectId} AND claim_token = ${token} AND state IN (${CLAIMANT_STATES})`);
}

/**
 * T7 §1b: OUR prerequisite for this effect failed — never dispatched. Guarded
 * like a claim (undispatched, this generation). Null when the guard lost.
 */
async function recordRefused(owner: Owner, row: EffectRow, reason: string): Promise<boolean | typeof MEMBERSHIP_CHANGED> {
  const scope = owner.scope;
  const consequence = await refusalConsequence(row.kind, "our-refused", {
    submissionId: owner.scope.submissionId,
    orderId: owner.scope.orderId,
    reason,
    ...changeOf(row),
  });
  const { from, where } = ownedBy(owner, row.id);
  const written = await withOwnerLocks(owner, row.id, (locks) => terminalWrite(
    scope.job,
    locks,
    sql`
      UPDATE shipment_effects e
         SET state = 'refused', last_error = ${reason}, outcome_at = now()
        FROM ${from}
       WHERE ${where}
      RETURNING e.id`,
    {
      dedupeKey: `effect-refused:${row.id}`,
      subject: `RETURN EFFECT REFUSED — ${row.kind} for ${ownerName(owner)}`,
      body: [
        `The return lifecycle refused to send a ${row.kind}${row.command_key ? ` (${row.command_key})` : ""}:`,
        `something it needs first is not true. Nothing was sent; the lifecycle has stopped.`,
        ``,
        `Order:       ${scope.orderId}`,
        ...ownerLines(owner),
        `Effect:      ${row.id}`,
        `Why:         ${reason}`,
        ``,
        ...(row.kind === "amphora_reserve" || row.kind === "amphora_reserve_release"
          ? [STOCK_HOLD_REFUSAL_NEXT[row.kind]]
          : consequence
          ? [`The submission is failed. ${FAILED_SUBMISSION_CONTRACT}`]
          : [
              `Fix the cause, then let lifecycle recovery send it:`,
              `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --redispatch --by <you> --evidence "<what you fixed>" --write`,
            ]),
      ].join("\n"),
    },
    consequence
  ));
  if (!written.ok) return MEMBERSHIP_CHANGED;
  return written.value.changed;
}

/** dispatched → unknown, by whoever holds the row now (re-entry has no token of its own). */
/**
 * This claimant's `dispatched → unknown`, with its alert. Fenced by the claim
 * token: false when the claim no longer holds (an operator decided, or a later
 * claim owns the row) — the caller then answers what is true now
 * (`afterLostOutcome`), never a fabricated `unknown` (Codex T9 review #4).
 */
async function markUnknown(
  owner: Owner,
  row: Pick<EffectRow, "id" | "kind" | "command_key">,
  token: string,
  reason: string,
  evidence?: unknown
): Promise<boolean> {
  const scope = owner.scope;
  return changeWithAlert(
    scope,
    outcomeLocks(owner, row.id),
    sql`
      UPDATE shipment_effects
         SET state = 'unknown', last_error = ${reason},
             evidence = COALESCE(${evidence === undefined ? null : JSON.stringify(evidence)}::jsonb, evidence),
             outcome_at = now()
       WHERE id = ${row.id} AND state = 'dispatched' AND claim_token = ${token}
      RETURNING id`,
    {
      dedupeKey: `effect-unknown:${row.id}`,
      subject: `RETURN EFFECT UNKNOWN — ${row.kind} for ${ownerName(owner)}`,
      body: [
        `The return lifecycle sent a ${row.kind}${row.command_key ? ` (${row.command_key})` : ""} and cannot`,
        `tell whether it happened. It will NOT be sent again automatically.`,
        ``,
        `Order:       ${scope.orderId}`,
        ...ownerLines(owner),
        `Effect:      ${row.id}`,
        `Why:         ${reason}`,
        ``,
        `Check the provider, then record what is true:`,
        `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --confirmed <external id> --by <you> --evidence "<what you saw>" --write`,
        `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --rejected --by <you> --evidence "<what you saw>" --write`,
        `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --redispatch --by <you> --evidence "<proof it never happened>" --write`,
      ].join("\n"),
    }
  );
}

/** D3: the service is not configured here. Nothing left the process. */
async function markNotConfigured(owner: Owner, row: EffectRow, error: ServiceNotConfigured) {
  const reason = `not-configured:${error.service}`;
  const scope = owner.scope;
  await changeWithAlert(
    scope,
    outcomeLocks(owner, row.id),
    sql`UPDATE shipment_effects SET last_error = ${reason} WHERE id = ${row.id} AND state = 'undispatched' RETURNING id`,
    {
      dedupeKey: `effect-not-configured:${row.id}`,
      subject: `RETURN EFFECT NOT CONFIGURED — ${row.kind} for ${ownerName(owner)}`,
      body: [
        `The return lifecycle could not send a ${row.kind}: ${error.message}.`,
        `Nothing was sent. The effect stays undispatched; the run has ended.`,
        ``,
        `Order:       ${scope.orderId}`,
        ...ownerLines(owner),
        `Effect:      ${row.id}`,
        ``,
        `Configure the service; lifecycle recovery restarts the run.`,
      ].join("\n"),
    }
  );
}

/**
 * What a row says, settled (F4-1 T9.3): an outcome, or an operator's
 * confirmation that still awaits application — a type no caller can return
 * as an `EffectResult`, so an unapplied confirmation is never answered
 * `confirmed` (`finish` applies it first). Null while there is no outcome yet
 * (`undispatched`, `dispatched`).
 */
type Settled = EffectResult | { status: "awaits-application"; row: EffectRow };

function settledOf(row: EffectRow): Settled | null {
  if (row.state === "confirmed") return { status: "confirmed", externalId: row.external_id, evidence: row.evidence };
  if (row.state === "rejected") return { status: "rejected", reason: row.last_error ?? "rejected", state: "rejected" };
  if (row.state === "refused") return { status: "rejected", reason: row.last_error ?? "refused", state: "refused" };
  if (row.state === "unknown") return { status: "unknown", effectId: row.id };
  // Never to be sent (R8): a parcel that left `live`, or a historical send.
  if (neverSendsAgain(row.state)) return { status: "superseded" };
  if (row.state === "resolved") {
    if (row.resolution === "confirmed") {
      return row.applied_at === null
        ? { status: "awaits-application", row }
        : { status: "confirmed", externalId: row.external_id, evidence: row.evidence };
    }
    if (row.resolution === "rejected") {
      return { status: "rejected", reason: row.last_error ?? "rejected by operator", state: "resolved" };
    }
  }
  return null;
}

/**
 * The single exit (T9.3): what is true of the effect NOW, as an answer. An
 * operator's unapplied confirmation is applied first (`adoptResolved`); a row
 * still `dispatched` is re-entered (never re-sent); a row that cannot be read
 * is `unknown`. Only `runEffect` itself goes on to send an `undispatched` row,
 * so one here (the claim lost on the generation — `afterLostClaim`) is not
 * this run's to answer.
 */
async function finish<Req>(spec: EffectSpec<Req>, row: EffectRow | null, effectId: string): Promise<EffectResult> {
  if (!row) return { status: "unknown", effectId };
  const settled = settledOf(row);
  if (settled?.status === "awaits-application") return adoptResolved(spec, settled.row);
  if (settled) return settled;
  if (row.state === "dispatched") return reenter(spec, row);
  const owner = ownerOf(spec);
  throw new FatalError(
    owner.kind === "registration"
      ? `effect ${row.id}: parcel ${owner.registrationId} is not live`
      : spec.scope.generation === null
        ? `effect ${row.id}: submission ${spec.scope.submissionId} may no longer dispatch`
        : `effect ${row.id}: generation ${spec.scope.generation} no longer owns submission ${spec.scope.submissionId}`
  );
}

/**
 * Run ONE effect to an outcome. Safe to call any number of times for the same
 * ref: an effect with an outcome returns it; one dispatched by an earlier
 * attempt is reconciled or becomes unknown; only an undispatched one is sent.
 */
export async function runEffect<Req>(spec: EffectSpec<Req>): Promise<EffectResult> {
  const row = await loadEffect(spec.scope, spec.ref);
  const owner = ownerOf(spec);
  if (!row) {
    throw new FatalError(`effect ${spec.ref.kind}/${spec.ref.commandKey} of ${ownerName(owner)} does not exist`);
  }

  // §1c + N3: an operator's confirmation is applied once — domain writes or
  // none — and recorded; never by plan position, never skipped for a kind
  // without `onConfirmed`. Every answer below goes through `finish`.
  if (row.state !== "undispatched") return finish(spec, row, row.id);

  // undispatched. Q3: what must be true first is read before anything is
  // prepared — a missing prerequisite is a wait, never a refusal.
  if (spec.prerequisite && !(await spec.prerequisite.ready())) {
    return { status: "waiting", reason: spec.prerequisite.reason };
  }
  // R1-A4 (D6-A): an owner with an undecided identity conflict sends nothing
  // more; re-checked by the claim under the locks.
  if (!(await ownerUncontestedNow(row.id))) return { status: "waiting", reason: IDENTITY_CONTESTED };
  let request: Req;
  try {
    request = await spec.prepare();
  } catch (error) {
    if (error instanceof ServiceNotConfigured) {
      await markNotConfigured(owner, row, error);
      throw new FatalError(`not-configured:${error.service}`);
    }
    if (FatalError.is(error)) {
      const reason = error.message;
      const refused = await recordRefused(owner, row, reason);
      if (refused === MEMBERSHIP_CHANGED) return { status: "waiting", reason: MEMBERSHIP_CHANGED };
      if (refused) return { status: "rejected", reason, state: "refused" };
      return afterLostClaim(spec, row);
    }
    throw error; // a read failed before anything was claimed: Workflow retries the step
  }

  const claimed = await claim(spec, row, request);
  if (claimed.kind === "withheld") return { status: "withheld", reason: claimed.reason };
  if (claimed.kind === "waiting") return { status: "waiting", reason: claimed.reason };
  if (claimed.kind === "lost") return afterLostClaim(spec, row);
  const token = claimed.token;

  let outcome: DispatchOutcome;
  try {
    outcome = await spec.dispatch(request, row.id);
  } catch (error) {
    outcome = { kind: "ambiguous", reason: `adapter threw after send: ${error instanceof Error ? error.message : String(error)}` };
  }

  switch (outcome.kind) {
    case "confirmed": {
      const written = await recordConfirmed(spec, row.id, token, outcome, request);
      if (written === "confirmed") return { status: "confirmed", externalId: outcome.externalId, evidence: outcome.evidence };
      // D6-A: the id disagrees with its owner's binding — unknown, the conflict recorded.
      if (written === "conflict") return { status: "unknown", effectId: row.id };
      // The claim no longer holds (an operator acted): what is true now, applied.
      return afterLostOutcome(spec, row.id);
    }
    case "rejected": {
      if (await recordRejected(owner, row, token, outcome.reason, outcome.evidence)) {
        return { status: "rejected", reason: outcome.reason, state: "rejected" };
      }
      return afterLostOutcome(spec, row.id);
    }
    case "awaiting-confirmation": {
      if (await markAwaitingConfirmation(spec.scope, row.id, token, outcome.reason, outcome.evidence)) {
        return { status: "dispatched", effectId: row.id, reason: outcome.reason };
      }
      return afterLostOutcome(spec, row.id);
    }
    case "not-sent":
      await release(spec.scope, row.id, token, `not-sent: ${outcome.reason}`);
      throw new RetryableError(`effect ${row.id} not sent: ${outcome.reason}`, {
        retryAfter: outcome.retryAfter ?? 5_000,
      });
    case "conflict":
      // R1-A4: the contradiction the dispatch read is the outcome — recorded as read.
      return applyReconciled(spec, row, token, outcome, request, () => {
        throw new Error(`effect ${row.id}: a conflict outcome has no absent branch`);
      });
    case "ambiguous": {
      // A provider with a correlation key can tell us now (R3: Amphora).
      // Every exit is this claim's own outcome write or, when that write
      // loses (an operator acted meanwhile), `afterLostOutcome` — never an
      // answer the database does not hold (T9.3 single exit; Codex T9 #4).
      // D6-A: the read's typed result decides — one agreeing record confirms,
      // a conflict or nothing is `unknown`, an incomplete read decides nothing.
      const { reason: sentReason, evidence: sentEvidence } = outcome;
      const unknownNow = async (): Promise<EffectResult> =>
        (await markUnknown(owner, row, token, sentReason, sentEvidence))
          ? { status: "unknown", effectId: row.id }
          : afterLostOutcome(spec, row.id);
      if (!spec.reconcile) return unknownNow();
      const found = await spec.reconcile({ ...row, state: "dispatched", claim_token: token, request });
      return applyReconciled(spec, row, token, found, request, unknownNow);
    }
  }
}

/**
 * This sender's outcome write matched nothing: its claim no longer holds (an
 * operator decided, or a later claim owns the row). Answer what is true now
 * through `finish` — except a row that is `dispatched` (or `undispatched`)
 * again, which belongs to a later claim this sender must not touch: `unknown`,
 * written by no one.
 */
async function afterLostOutcome<Req>(spec: EffectSpec<Req>, effectId: string): Promise<EffectResult> {
  const now = await loadEffect(spec.scope, spec.ref);
  if (now?.state === "dispatched" || now?.state === "undispatched") return { status: "unknown", effectId };
  return finish(spec, now, effectId);
}

/** The effect is an operator's confirmation whose domain writes have not been applied (§1c). */
const awaitsApplication = (row: EffectRow) => settledOf(row)?.status === "awaits-application";

/**
 * Apply ONE operator confirmation, by the effect's identity — whether or not
 * the run would reach that effect (Codex #2: a SELF reminder resolved after a
 * verified tracking number is never sent again, so "when the plan gets there"
 * never comes). The same path `runEffect` takes (`adoptResolved` + the kind's
 * provider spec); never a dispatch. False if the effect does not await it.
 */
export async function applyResolution<Req>(spec: EffectSpec<Req>): Promise<boolean> {
  const row = await loadEffect(spec.scope, spec.ref);
  if (!row || !awaitsApplication(row)) return false;
  await adoptResolved(spec, row);
  return true;
}

/** The refs of a shipment's effects awaiting application, in a stable order. */
export async function resolutionsToApply(scope: LifecycleScope, shipmentId: string): Promise<ShipmentEffectRef[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT e.kind, e.command_key FROM shipment_effects e
        JOIN return_shipments sh ON sh.id = e.shipment_id
       WHERE e.shipment_id = ${shipmentId} AND sh.submission_id = ${scope.submissionId} AND sh.order_id = ${scope.orderId}
         AND e.state = 'resolved' AND e.resolution = 'confirmed' AND e.applied_at IS NULL
       ORDER BY e.seq NULLS LAST, e.created_at, e.id`)
  );
  return rows.map((r) => ({ shipmentId, kind: r.kind as EffectKind, commandKey: String(r.command_key) }));
}

/**
 * The claim (or refusal) wrote nothing: someone else moved the effect, or this
 * generation no longer owns the submission.
 */
async function afterLostClaim<Req>(spec: EffectSpec<Req>, row: EffectRow): Promise<EffectResult> {
  // Still undispatched means the claim lost on the generation or the
  // submission state: this run is no longer the lifecycle's owner (`finish`
  // says so).
  return finish(spec, await loadEffect(spec.scope, spec.ref), row.id);
}

/**
 * The claimant's provider accepted the request; its effect awaits a later
 * read. The row stays `dispatched` (claim kept), with `awaiting_confirmation_at`
 * set — explicit state (drizzle/0029); `last_error` says why it is not confirmed.
 */
async function markAwaitingConfirmation(scope: EffectScope, effectId: string, token: string, reason: string, evidence: unknown): Promise<boolean> {
  const rows = rowsOf(
    await writer(scope).execute(sql`
      UPDATE shipment_effects
         SET awaiting_confirmation_at = now(), last_error = ${reason},
             evidence = COALESCE(${evidence === undefined ? null : JSON.stringify(evidence)}::jsonb, evidence)
       WHERE id = ${effectId} AND claim_token = ${token} AND state = 'dispatched'
      RETURNING id`)
  );
  return rows.length === 1;
}

const awaitsConfirmation = (row: EffectRow) => row.awaiting_confirmation_at !== null && row.awaiting_confirmation_at !== undefined;

/** Still inside its send fence, by the DATABASE's clock (as resolveEffect decides it). */
async function insideSendFence(effectId: string): Promise<boolean> {
  const [r] = rowsOf(
    await readQuery(sql`SELECT dispatched_at + make_interval(secs => ${SEND_FENCE_SECONDS}) > now() AS inside
                          FROM shipment_effects WHERE id = ${effectId}`)
  );
  return r?.inside === true || r?.inside === "t";
}

/** An earlier attempt dispatched and recorded no outcome. Never send again. */
async function reenter<Req>(spec: EffectSpec<Req>, row: EffectRow): Promise<EffectResult> {
  // R2-5: a request the provider accepted, awaiting its read: read again;
  // not shown yet and inside the send fence → still dispatched, never unknown.
  const token = row.claim_token;
  const reason = "dispatched by an earlier attempt with no recorded outcome; provider evidence does not show it";
  const unknownNow = async (): Promise<EffectResult> =>
    token && (await markUnknown(ownerOf(spec), row, token, reason)) ? { status: "unknown", effectId: row.id } : afterLostOutcome(spec, row.id);
  if (!spec.reconcile || !token) return unknownNow();
  if (awaitsConfirmation(row) && (await insideSendFence(row.id))) {
    const found = await spec.reconcile(row);
    // Not shown yet (or not readable now): still dispatched, read again later.
    if (found.kind === "absent") return { status: "dispatched", effectId: row.id, reason: row.last_error ?? "awaiting confirmation" };
    return applyReconciled(spec, row, token, found, row.request as Req, unknownNow);
  }
  // D6-A: typed — confirmed, a recorded conflict, still dispatched (incomplete), or unknown (absent).
  return applyReconciled(spec, row, token, await spec.reconcile(row), row.request as Req, unknownNow);
}

/**
 * Apply a confirmed operator resolution (§1c, N3): its domain writes — zero
 * or more (see `adopt`) — and `applied_at`, in ONE transaction. Bound to ONE
 * decision (T9.3, R1-4): every statement carries `resolution_id = R` with
 * "resolved, confirmed, not applied", so a stale adopter — whose provider read
 * outlived a newer decision — writes nothing. A write that returns no row
 * means a newer decision or another adopter won: read again and `finish`;
 * nothing is answered from a stale read. The operator's audit stays in
 * `evidence`; the provider's read-back is not written over it.
 *
 * A provider read that contradicts the operator (`adopt` throws a
 * FatalError) is `resolved → unknown` under the same R guard, with its alert
 * (`adoption-refused:<R>`) in the same statement: never a failure of the
 * submission, never a restart loop — a human decides again.
 */
async function adoptResolved<Req>(spec: EffectSpec<Req>, row: EffectRow): Promise<EffectResult> {
  if (!row.external_id) throw new FatalError(`effect ${row.id}: resolved confirmed with no external id`);
  if (!row.resolution_id) throw new FatalError(`effect ${row.id}: resolved confirmed with no resolution id`);
  // dispatch_check: an effect that left `undispatched` carries its frozen request.
  if (row.request === null || row.request === undefined) throw new FatalError(`effect ${row.id}: resolved confirmed with no frozen request`);
  const request = row.request as Req;
  const R = row.resolution_id;
  const unapplied = sql`g.id = ${row.id} AND g.resolution_id = ${R}
                        AND g.state = 'resolved' AND g.resolution = 'confirmed' AND g.applied_at IS NULL`;

  const refuse = async (why: string): Promise<EffectResult> => {
    const reason = `adoption refused: ${why}`;
    const owner = ownerOf(spec);
    await changeWithAlert(
      spec.scope,
      outcomeLocks(owner, row.id),
      sql`
        UPDATE shipment_effects g SET state = 'unknown', last_error = ${reason}, outcome_at = now()
         WHERE ${unapplied}
        RETURNING g.id`,
      {
        dedupeKey: `adoption-refused:${R}`,
        subject: `RETURN EFFECT ADOPTION REFUSED — ${row.kind} for ${ownerName(owner)}`,
        body: [
          `An operator recorded ${row.kind}${row.command_key ? ` (${row.command_key})` : ""} as confirmed with`,
          `id ${row.external_id}, and the provider's own record contradicts it. Nothing was applied;`,
          `the effect is unknown again and the lifecycle waits for a new decision.`,
          ``,
          `Order:       ${spec.scope.orderId}`,
          ...ownerLines(owner),
          `Effect:      ${row.id}`,
          `Why:         ${why}`,
          ``,
          `Check the provider, then record what is true:`,
          `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --confirmed <external id> --by <you> --evidence "<what you saw>" --write`,
          `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --rejected --by <you> --evidence "<what you saw>" --write`,
        ].join("\n"),
      }
    );
    return afterStaleAdoption(spec, row);
  };

  let outcome: { externalId: string | null; evidence: unknown };
  try {
    outcome = spec.adopt ? await spec.adopt(row.external_id, request) : { externalId: row.external_id, evidence: row.evidence };
    // R1-A4 (D6-A): the one identity predicate — binding, exclusive ownership
    // and no undecided conflict on the owner — before anything is applied.
    // A contested owner's adoption is refused like a contradicting read (the
    // effect is unknown again); the commit below re-checks it under the locks.
    if (spec.binding) {
      const [b] = rowsOf(await readQuery(sql`SELECT ${spec.binding(outcome.externalId, request).agrees} AS ok`));
      if (b?.ok !== true) {
        throw new FatalError(
          `${outcome.externalId ?? "(no id)"} does not agree with its owner's Amphora binding, or an undecided identity conflict is recorded against the owner (scripts/resolve-identity-conflict.ts --list)`
        );
      }
    }
  } catch (error) {
    if (!FatalError.is(error)) throw error; // a failed read: Workflow retries the step
    return refuse(error.message);
  }

  // D6-A: an adoption that binds applies only while the owner's binding agrees
  // (the provider's `adopt` refuses a disagreeing one first; this is the
  // commit-time check, so a binding written meanwhile is never overwritten).
  const agrees = spec.binding?.(outcome.externalId, request).agrees ?? sql`true`;
  const guard = sql`(EXISTS (SELECT 1 FROM shipment_effects g WHERE ${unapplied}) AND ${agrees})`;
  let applied;
  try {
    applied = await withOwnerLocks(ownerOf(spec), row.id, (locks) =>
      writer(spec.scope).transact([
        ...locks,
        ...(spec.onConfirmed?.(outcome, guard, request) ?? []),
        sql`UPDATE shipment_effects g SET applied_at = now() WHERE ${unapplied} AND ${agrees} RETURNING g.id`,
      ])
    );
  } catch (error) {
    // Phase B §3: another owner committed this id while the adoption waited on the unique index.
    if (!bindingIndexRefused(error)) throw error;
    return refuse(`Amphora id ${outcome.externalId} was bound to another owner while this adoption was applied`);
  }
  // A member joined the parcel after the freeze: nothing applied; the next invocation does it.
  if (!applied.ok) return { status: "waiting", reason: MEMBERSHIP_CHANGED };
  const results = applied.value;
  if ((results[results.length - 1] ?? []).length === 1) {
    return { status: "confirmed", externalId: outcome.externalId, evidence: outcome.evidence };
  }
  return afterStaleAdoption(spec, row);
}

/**
 * An adoption's guarded write returned no row, or its refusal did: read
 * again. A newer decision is answered (and applied) on its own terms; a row
 * that still shows THIS decision unapplied cannot be — the guard would have
 * held — so it is an error, never a loop.
 */
async function afterStaleAdoption<Req>(spec: EffectSpec<Req>, row: EffectRow): Promise<EffectResult> {
  const now = await loadEffect(spec.scope, spec.ref);
  if (now && settledOf(now)?.status === "awaits-application" && now.resolution_id === row.resolution_id) {
    throw new Error(`effect ${row.id}: decision ${row.resolution_id} is unapplied but its guarded write matched nothing`);
  }
  return finish(spec, now, row.id);
}
