import "server-only";
// The effect engine (F4 plan rev 4 R1 + R3, rev 5 D3).
//
// Every external call the return lifecycle makes — a Shopify return, a Correos
// label, an Amphora booking or approval, a customer email — is ONE row of
// `shipment_effects`, and goes through `runEffect` here:
//
//   undispatched ──claim──▶ dispatched ──outcome──▶ confirmed | rejected | unknown
//                                                                    │ (a human)
//                                                                    ▼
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
// Workflow's event log is the orchestration record; this table is the record
// of what was done to the outside world — the one the portal, the dashboard
// and recovery read.
import { sql, type SQL } from "drizzle-orm";
import { FatalError, RetryableError } from "workflow";
import { readQuery, writeDb } from "@/db/drizzle";
import { lifecycleMayDispatch } from "@/lib/submissionStates";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { ServiceNotConfigured } from "@/lib/server/serviceEnv";

export type EffectKind = "shopify_return" | "correos_label" | "amphora_create" | "amphora_approve" | "notify";

/** An effect is named by its shipment, kind and command key — never by content. */
export type EffectRef = { shipmentId: string; kind: EffectKind; commandKey: string };

/**
 * Who is running the lifecycle: the submission, its order, the generation (R1),
 * and the write capability — minted by the workflow step that runs it (a step
 * is invoked only by Workflow's own queue), never here.
 */
export type LifecycleScope = { submissionId: string; orderId: string; generation: number; job: VerifiedOrderId };

export type EffectRow = {
  id: string;
  shipment_id: string;
  kind: EffectKind;
  command_key: string;
  state: "undispatched" | "dispatched" | "confirmed" | "rejected" | "unknown" | "resolved";
  generation: number | null;
  claim_token: string | null;
  request: unknown;
  external_id: string | null;
  evidence: unknown;
  last_error: string | null;
  resolution: "confirmed" | "rejected" | "redispatch" | null;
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
  | { kind: "ambiguous"; reason: string; evidence?: unknown };

/** Provider evidence found for a `dispatched` effect with no recorded outcome. */
export type ReconcileOutcome = { kind: "confirmed"; externalId: string | null; evidence: unknown } | { kind: "absent" };

/** What the lifecycle gets back. `unknown` and `rejected` are answers, not throws. */
export type EffectResult =
  | { status: "confirmed"; externalId: string | null; evidence: unknown }
  | { status: "rejected"; reason: string }
  | { status: "unknown"; effectId: string };

export type EffectSpec<Req> = {
  ref: EffectRef;
  scope: LifecycleScope;
  /**
   * Build the frozen request. Reads configuration first: a
   * `ServiceNotConfigured` here (a preview without that provider, D3) leaves the
   * effect `undispatched` with `last_error`, alerts, and ends the run — nothing
   * left the process, so it is never `unknown`.
   */
  prepare: () => Promise<Req>;
  dispatch: (request: Req, effectId: string) => Promise<DispatchOutcome>;
  /** Only for providers with a correlation key (Amphora: external_id). */
  reconcile?: (row: EffectRow) => Promise<ReconcileOutcome>;
  /**
   * Domain writes that must land in the SAME transaction as `confirmed` (e.g.
   * the Shopify return's ids and the submission's `accepted`). Each statement
   * must include `guard`, so it changes nothing unless this claim still holds.
   */
  onConfirmed?: (outcome: { externalId: string | null; evidence: unknown; payload?: unknown }, guard: SQL) => SQL[];
  /**
   * An operator resolved this effect `confirmed` (scripts/resolve-effect.ts)
   * with only the provider's id: read the provider by that id — a read, never a
   * send — so `onConfirmed` can write what a dispatch would have written.
   * Applied on every re-entry; `onConfirmed` statements must be idempotent.
   */
  adopt?: (externalId: string) => Promise<{ externalId: string | null; evidence: unknown }>;
};

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const writer = (scope: LifecycleScope) => writeDb(scope.job);

/** Insert the effect if it does not exist (SELF approvals are per tracking attempt). */
export async function ensureEffect(scope: LifecycleScope, ref: EffectRef): Promise<void> {
  await writer(scope).execute(sql`
    INSERT INTO shipment_effects (shipment_id, kind, command_key)
    SELECT ${ref.shipmentId}, ${ref.kind}, ${ref.commandKey}
     WHERE EXISTS (SELECT 1 FROM return_shipments sh
                    WHERE sh.id = ${ref.shipmentId} AND sh.submission_id = ${scope.submissionId}
                      AND sh.order_id = ${scope.orderId})
    ON CONFLICT (shipment_id, kind, command_key) DO NOTHING`);
}

/** The effect row, scoped to the lifecycle's own shipment. Null if absent. */
export async function loadEffect(scope: LifecycleScope, ref: EffectRef): Promise<EffectRow | null> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT e.* FROM shipment_effects e
        JOIN return_shipments sh ON sh.id = e.shipment_id
       WHERE e.shipment_id = ${ref.shipmentId} AND e.kind = ${ref.kind} AND e.command_key = ${ref.commandKey}
         AND sh.submission_id = ${scope.submissionId} AND sh.order_id = ${scope.orderId}`)
  );
  return (rows[0] as EffectRow | undefined) ?? null;
}

/**
 * Claim: undispatched → dispatched, for THIS generation only, with the request
 * frozen. One statement; the row's state and the submission's generation
 * decide who wins, never a prior read.
 */
async function claim(scope: LifecycleScope, effectId: string, request: unknown): Promise<string | null> {
  const token = crypto.randomUUID();
  const rows = rowsOf(
    await writer(scope).execute(sql`
      UPDATE shipment_effects e
         SET state = 'dispatched', claim_token = ${token}, generation = ${scope.generation},
             request = ${JSON.stringify(request ?? null)}::jsonb, dispatched_at = now(), last_error = NULL
        FROM return_shipments sh, return_submissions s
       WHERE e.id = ${effectId} AND e.state = 'undispatched'
         AND sh.id = e.shipment_id AND sh.submission_id = ${scope.submissionId} AND sh.order_id = ${scope.orderId}
         AND s.id = sh.submission_id AND s.order_id = sh.order_id
         AND s.lifecycle_generation = ${scope.generation}
         AND ${lifecycleMayDispatch(sql`s`)}
      RETURNING e.claim_token`)
  );
  return rows.length === 1 ? String(rows[0].claim_token) : null;
}

/** The claim still holds: the guard every outcome write carries. */
const holds = (effectId: string, token: string) =>
  sql`EXISTS (SELECT 1 FROM shipment_effects g
               WHERE g.id = ${effectId} AND g.claim_token = ${token} AND g.state = 'dispatched')`;

async function recordConfirmed<Req>(
  spec: EffectSpec<Req>,
  effectId: string,
  token: string,
  outcome: { externalId: string | null; evidence: unknown; payload?: unknown }
): Promise<boolean> {
  const guard = holds(effectId, token);
  const statements = [
    // The lock: anyone else touching this effect waits for this transaction.
    sql`SELECT id FROM shipment_effects WHERE id = ${effectId} FOR UPDATE`,
    ...(spec.onConfirmed?.(outcome, guard) ?? []),
    sql`
      UPDATE shipment_effects
         SET state = 'confirmed', external_id = ${outcome.externalId},
             evidence = ${JSON.stringify(outcome.evidence ?? null)}::jsonb, outcome_at = now()
       WHERE id = ${effectId} AND claim_token = ${token} AND state = 'dispatched'
      RETURNING id`,
  ];
  const results = await writer(spec.scope).transact(statements);
  return (results[results.length - 1] ?? []).length === 1;
}

async function recordRejected(scope: LifecycleScope, effectId: string, token: string, reason: string, evidence: unknown) {
  await writer(scope).execute(sql`
    UPDATE shipment_effects
       SET state = 'rejected', last_error = ${reason},
           evidence = ${JSON.stringify(evidence ?? null)}::jsonb, outcome_at = now()
     WHERE id = ${effectId} AND claim_token = ${token} AND state = 'dispatched'`);
}

/** Provably not sent: give the claim back so a retry can claim afresh. */
async function release(scope: LifecycleScope, effectId: string, token: string, reason: string) {
  await writer(scope).execute(sql`
    UPDATE shipment_effects
       SET state = 'undispatched', claim_token = NULL, generation = NULL, request = NULL,
           dispatched_at = NULL, last_error = ${reason}
     WHERE id = ${effectId} AND claim_token = ${token} AND state = 'dispatched'`);
}

/** dispatched → unknown, by whoever holds the row now (re-entry has no token of its own). */
async function markUnknown(scope: LifecycleScope, row: Pick<EffectRow, "id" | "kind" | "command_key">, reason: string, evidence?: unknown) {
  await writer(scope).execute(sql`
    UPDATE shipment_effects
       SET state = 'unknown', last_error = ${reason},
           evidence = COALESCE(${evidence === undefined ? null : JSON.stringify(evidence)}::jsonb, evidence),
           outcome_at = now()
     WHERE id = ${row.id} AND state = 'dispatched'`);
  await enqueueOpsAlert({
    dedupeKey: `effect-unknown:${row.id}`,
    subject: `RETURN EFFECT UNKNOWN — ${row.kind} for submission ${scope.submissionId}`,
    body: [
      `The return lifecycle sent a ${row.kind}${row.command_key ? ` (${row.command_key})` : ""} and cannot`,
      `tell whether it happened. It will NOT be sent again automatically.`,
      ``,
      `Order:       ${scope.orderId}`,
      `Submission:  ${scope.submissionId}`,
      `Effect:      ${row.id}`,
      `Why:         ${reason}`,
      ``,
      `Check the provider, then record what is true:`,
      `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --confirmed <external id> --by <you> --evidence "<what you saw>" --write`,
      `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --rejected --by <you> --evidence "<what you saw>" --write`,
      `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts --effect ${row.id} --redispatch --by <you> --evidence "<proof it never happened>" --write`,
    ].join("\n"),
  });
}

/** D3: the service is not configured here. Nothing left the process. */
async function markNotConfigured(scope: LifecycleScope, row: EffectRow, error: ServiceNotConfigured) {
  const reason = `not-configured:${error.service}`;
  await writer(scope).execute(sql`
    UPDATE shipment_effects SET last_error = ${reason} WHERE id = ${row.id} AND state = 'undispatched'`);
  await enqueueOpsAlert({
    dedupeKey: `effect-not-configured:${row.id}`,
    subject: `RETURN EFFECT NOT CONFIGURED — ${row.kind} for submission ${scope.submissionId}`,
    body: [
      `The return lifecycle could not send a ${row.kind}: ${error.message}.`,
      `Nothing was sent. The effect stays undispatched; the run has ended.`,
      ``,
      `Order:       ${scope.orderId}`,
      `Submission:  ${scope.submissionId}`,
      `Effect:      ${row.id}`,
      ``,
      `Configure the service; lifecycle recovery restarts the run.`,
    ].join("\n"),
  });
}

function resultOf(row: EffectRow): EffectResult | null {
  if (row.state === "confirmed") return { status: "confirmed", externalId: row.external_id, evidence: row.evidence };
  if (row.state === "rejected") return { status: "rejected", reason: row.last_error ?? "rejected" };
  if (row.state === "unknown") return { status: "unknown", effectId: row.id };
  if (row.state === "resolved") {
    if (row.resolution === "confirmed") return { status: "confirmed", externalId: row.external_id, evidence: row.evidence };
    if (row.resolution === "rejected") return { status: "rejected", reason: row.last_error ?? "rejected by operator" };
  }
  return null;
}

/**
 * Run ONE effect to an outcome. Safe to call any number of times for the same
 * ref: an effect with an outcome returns it; one dispatched by an earlier
 * attempt is reconciled or becomes unknown; only an undispatched one is sent.
 */
export async function runEffect<Req>(spec: EffectSpec<Req>): Promise<EffectResult> {
  const row = await loadEffect(spec.scope, spec.ref);
  if (!row) {
    throw new FatalError(
      `effect ${spec.ref.kind}/${spec.ref.commandKey} of shipment ${spec.ref.shipmentId} does not exist`
    );
  }

  if (row.state === "resolved" && row.resolution === "confirmed" && spec.onConfirmed) return adoptResolved(spec, row);

  const settled = resultOf(row);
  if (settled) return settled;

  if (row.state === "dispatched") return reenter(spec, row);

  // undispatched
  let request: Req;
  try {
    request = await spec.prepare();
  } catch (error) {
    if (error instanceof ServiceNotConfigured) {
      await markNotConfigured(spec.scope, row, error);
      throw new FatalError(`not-configured:${error.service}`);
    }
    throw error; // a read failed before anything was claimed: Workflow retries the step
  }

  const token = await claim(spec.scope, row.id, request);
  if (!token) {
    const now = await loadEffect(spec.scope, spec.ref);
    if (now && now.state !== "undispatched") return resultOf(now) ?? reenter(spec, now);
    // Still undispatched, so the claim lost on the generation or the submission
    // state: this run is no longer the lifecycle's owner.
    throw new FatalError(
      `effect ${row.id}: generation ${spec.scope.generation} no longer owns submission ${spec.scope.submissionId}`
    );
  }

  let outcome: DispatchOutcome;
  try {
    outcome = await spec.dispatch(request, row.id);
  } catch (error) {
    outcome = { kind: "ambiguous", reason: `adapter threw after send: ${error instanceof Error ? error.message : String(error)}` };
  }

  switch (outcome.kind) {
    case "confirmed": {
      if (await recordConfirmed(spec, row.id, token, outcome)) {
        return { status: "confirmed", externalId: outcome.externalId, evidence: outcome.evidence };
      }
      // The claim no longer holds (an operator acted): read what is true now.
      const now = await loadEffect(spec.scope, spec.ref);
      return (now && resultOf(now)) ?? { status: "unknown", effectId: row.id };
    }
    case "rejected":
      await recordRejected(spec.scope, row.id, token, outcome.reason, outcome.evidence);
      return { status: "rejected", reason: outcome.reason };
    case "not-sent":
      await release(spec.scope, row.id, token, `not-sent: ${outcome.reason}`);
      throw new RetryableError(`effect ${row.id} not sent: ${outcome.reason}`, {
        retryAfter: outcome.retryAfter ?? 5_000,
      });
    case "ambiguous": {
      // A provider with a correlation key can tell us now (R3: Amphora).
      if (spec.reconcile) {
        const found = await spec.reconcile({ ...row, state: "dispatched", claim_token: token, request });
        if (found.kind === "confirmed" && (await recordConfirmed(spec, row.id, token, found))) {
          return { status: "confirmed", externalId: found.externalId, evidence: found.evidence };
        }
      }
      await markUnknown(spec.scope, row, outcome.reason, outcome.evidence);
      return { status: "unknown", effectId: row.id };
    }
  }
}

/** An earlier attempt dispatched and recorded no outcome. Never send again. */
async function reenter<Req>(spec: EffectSpec<Req>, row: EffectRow): Promise<EffectResult> {
  if (spec.reconcile && row.claim_token) {
    const found = await spec.reconcile(row);
    if (found.kind === "confirmed") {
      if (await recordConfirmed(spec, row.id, row.claim_token, found)) {
        return { status: "confirmed", externalId: found.externalId, evidence: found.evidence };
      }
      const now = await loadEffect(spec.scope, spec.ref);
      return (now && resultOf(now)) ?? { status: "unknown", effectId: row.id };
    }
  }
  await markUnknown(spec.scope, row, "dispatched by an earlier attempt with no recorded outcome; provider evidence does not show it");
  return { status: "unknown", effectId: row.id };
}

/** Apply a confirmed operator resolution's domain writes (see `adopt`). */
async function adoptResolved<Req>(spec: EffectSpec<Req>, row: EffectRow): Promise<EffectResult> {
  if (!row.external_id) throw new FatalError(`effect ${row.id}: resolved confirmed with no external id`);
  const outcome = spec.adopt ? await spec.adopt(row.external_id) : { externalId: row.external_id, evidence: row.evidence };
  const guard = sql`EXISTS (SELECT 1 FROM shipment_effects g
                             WHERE g.id = ${row.id} AND g.state = 'resolved' AND g.resolution = 'confirmed')`;
  await writer(spec.scope).transact([
    sql`SELECT id FROM shipment_effects WHERE id = ${row.id} FOR UPDATE`,
    ...spec.onConfirmed!(outcome, guard),
  ]);
  return { status: "confirmed", externalId: outcome.externalId, evidence: outcome.evidence };
}
