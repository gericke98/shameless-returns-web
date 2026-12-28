import "server-only";
// The one executor for UNPLANNED effects (F4-2 §1, rev 2 R2 + R7, rev 3 Q3).
//
// An effect with no plan position (`seq IS NULL`) — an Amphora approval keyed
// by a tracking attempt, a customer email no lane plan names (tracking
// rejected or confirmed, milestones), the SELF reminder — is run by its own
// Workflow run, workflows/effectDispatch.ts, started with the effect id as its
// token (`effectToken`). Its producer inserts the row in its own transaction
// and starts the run AFTER commit; a crash in between is recovery's
// (`unplannedEffectsToRecover`, lib/lifecycle/recovery.ts).
//
// Nothing about once-only is new here: the run claims, dispatches and records
// through the effect engine (lib/lifecycle/effects.ts) with the
// generation-free scope (`generation: null`): ownership is the effect row —
// its claim token, `dispatched_at` and state — never a submission generation,
// so a legacy submission with no lifecycle run is served the same way.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import type { Budget } from "@/lib/budget";
import {
  applyResolution,
  runEffect,
  type EffectKind,
  type EffectResult,
  type LifecycleScope,
  type RegistrationScope,
} from "./effects";
import { startEffectDispatch } from "./run";
import { specOf } from "./steps";
import { attemptNotifyKey } from "./providers/notify";
import { changeApproveConfirmed } from "@/lib/methodChange/outcomes";
import { askReady } from "@/lib/collection/outcomes";
import { effectOwnerUncontested, IDENTITY_EFFECT_KINDS } from "@/lib/server/amphoraIdentity";

/** What effectDispatch is started with. Serializable: Workflow stores it. */
export type DispatchInput = { effectId: string; orderId: string };

export type DispatchResult = EffectResult | { status: "applied" } | { status: "planned" };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/**
 * Run ONE unplanned effect to what is true of it now. A planned effect
 * (`seq` set) belongs to its submission's lifecycle run and is not touched
 * (`planned`). An operator's confirmation awaiting application is applied
 * (`applied`); anything else goes through `runEffect`, which answers an
 * existing outcome, re-enters a dispatched row (never re-sends), or sends an
 * undispatched one.
 */
export async function dispatchEffect(job: VerifiedOrderId, input: DispatchInput): Promise<DispatchResult> {
  // The effect's owner: a submission's shipment, or (F4-3 R8) a parcel of the order.
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT e.kind, e.command_key, e.shipment_id, e.registration_id, e.seq, sh.submission_id
        FROM shipment_effects e
        LEFT JOIN return_shipments sh ON sh.id = e.shipment_id
       WHERE e.id = ${input.effectId}
         AND ((e.shipment_id IS NOT NULL AND sh.order_id = ${input.orderId})
              OR (e.registration_id IS NOT NULL AND e.order_id = ${input.orderId}))`)
  );
  if (!row) throw new FatalError(`effect ${input.effectId} is not an effect of order ${input.orderId}`);
  if (row.seq !== null) return { status: "planned" };
  if (row.registration_id) {
    // A parcel's email: no submission, no consequence, no follow-ups.
    const scope: RegistrationScope = { submissionId: null, orderId: input.orderId, generation: null, job };
    const spec = specOf(scope, {
      registrationId: String(row.registration_id),
      kind: row.kind === "amphora_pickup" ? "amphora_pickup" : "notify",
      commandKey: String(row.command_key),
    });
    if (await applyResolution(spec)) return { status: "applied" };
    return runEffect(spec);
  }
  const scope: LifecycleScope = {
    submissionId: String(row.submission_id),
    orderId: input.orderId,
    generation: null,
    job,
  };
  const spec = specOf(scope, {
    shipmentId: String(row.shipment_id),
    kind: row.kind as EffectKind,
    commandKey: String(row.command_key),
  });
  if (await applyResolution(spec)) {
    await startFollowUps(job, row.kind as EffectKind, String(row.shipment_id), String(row.command_key));
    return { status: "applied" };
  }
  const result = await runEffect(spec);
  if (result.status === "confirmed") {
    await startFollowUps(job, row.kind as EffectKind, String(row.shipment_id), String(row.command_key));
  }
  return result;
}

/**
 * Start the executor for the parcel emails a refresh (or Correos
 * tracking-sync) just inserted — AFTER the commit that inserted them. A start
 * that fails, or a crash before it, is recovery's (the unplanned phase, past
 * its 2-minute grace). `mint` is the caller's credential for each order: the
 * route's (F1 boundary), never minted here.
 *
 * R1-A10: held to the caller's ONE budget. Once it is spent no further start
 * is made, and a start still pending when it ends is not awaited: each such
 * effect is `deferred` — already durable, so recovery starts it (a start that
 * completed after all is harmless: the engine's claim runs an effect once).
 */
export async function startParcelEffects(
  mint: (orderId: string) => VerifiedOrderId,
  inserted: ReadonlyArray<{ orderId: string; effects: readonly string[] }>,
  budget: Budget
): Promise<{ started: number; failed: number; deferred: number }> {
  let started = 0;
  let failed = 0;
  let deferred = 0;
  for (const { orderId, effects } of inserted) {
    for (const effectId of effects) {
      if (budget.exhausted()) {
        deferred += 1;
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const start = startEffectDispatch(mint(orderId), effectId);
      start.catch(() => undefined); // a start cut by the deadline may still settle later
      try {
        const cut = new Promise<"cut">((resolve) => {
          timer = setTimeout(() => resolve("cut"), budget.remaining());
        });
        if ((await Promise.race([start.then(() => "started" as const), cut])) === "cut") {
          deferred += 1;
          console.error(`[dispatch] parcel effect ${effectId} (order ${orderId}): its start outlived the budget; recovery will`);
        } else {
          started += 1;
        }
      } catch (error) {
        failed += 1;
        console.error(`[dispatch] could not start parcel effect ${effectId} (order ${orderId}); recovery will:`, error);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }
  if (deferred > 0) console.error(`[dispatch] ${deferred} parcel effect start(s) left to recovery: the budget ended`);
  return { started, failed, deferred };
}

/**
 * What a confirmation made runnable, started after its commit: a create's
 * waiting approvals (Q3), an attempt approval's "tracking confirmed" email
 * (A2, inserted by the approval's `onConfirmed`).
 */
async function startFollowUps(job: VerifiedOrderId, kind: EffectKind, shipmentId: string, commandKey: string) {
  if (kind === "amphora_create") {
    await wakeWaitingApprovals(job, shipmentId);
    await wakeCollectionAsks(job, shipmentId);
  }
  // Change-method C4: a change's collection approve confirmed — its pickup
  // ticket and its "arranging" email were waiting on it (their prerequisite).
  if (kind === "amphora_approve") await wakeChangeFollowUps(job, shipmentId, commandKey);
  if (kind === "amphora_approve" && UUID.test(commandKey)) {
    const [email] = rowsOf(
      await readQuery(sql`
        SELECT e.id FROM shipment_effects e
          JOIN return_shipments sh ON sh.id = e.shipment_id
         WHERE e.shipment_id = ${shipmentId} AND sh.order_id = ${job}
           AND e.kind = 'notify' AND e.command_key = ${attemptNotifyKey("tracking-confirmed", commandKey)}
           AND e.state = 'undispatched'`)
    );
    if (email) await startEffectDispatch(job, String(email.id));
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Start the executor of every undispatched effect of the change that owns
 * this approve (its `method_change_id`) whose prerequisite — the approve,
 * confirmed — now holds: its pickup and its arranging email. Called AFTER
 * the confirmation's commit; a crash before it is recovery's.
 */
export async function wakeChangeFollowUps(job: VerifiedOrderId, shipmentId: string, approveKey: string): Promise<string[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT e.id, e.created_at FROM shipment_effects a
        JOIN return_shipments sh ON sh.id = a.shipment_id
        JOIN shipment_effects e ON e.method_change_id = a.method_change_id AND e.shipment_id = a.shipment_id
       WHERE a.shipment_id = ${shipmentId} AND sh.order_id = ${job} AND a.kind = 'amphora_approve'
         AND a.command_key = ${approveKey} AND a.method_change_id IS NOT NULL
         AND e.id <> a.id AND e.state = 'undispatched' AND e.seq IS NULL AND ${changeApproveConfirmed(sql`e`)}
      UNION ALL
      -- cm-plan N1: the change's collection ask is its request's (the parcel's effect).
      SELECT k.id, k.created_at FROM shipment_effects a
        JOIN return_shipments sh ON sh.id = a.shipment_id
        JOIN collection_requests c ON c.method_change_id = a.method_change_id
        JOIN shipment_effects k ON k.collection_request_id = c.id AND k.kind = 'amphora_pickup'
       WHERE a.shipment_id = ${shipmentId} AND sh.order_id = ${job} AND a.kind = 'amphora_approve'
         AND a.command_key = ${approveKey} AND k.state = 'undispatched' AND ${askReady(sql`k`)}
       ORDER BY 2, 1`)
  );
  const ids = rows.map((r) => String(r.id));
  for (const id of ids) await startEffectDispatch(job, id);
  return ids;
}

/**
 * Exchange reservation plan R2-1: the submission's stock-hold reserves the
 * acceptance just inserted (undispatched, unplanned): start their executor.
 * Called AFTER the commit that accepted it; a crash before it is recovery's.
 */
export async function wakeStockHolds(job: VerifiedOrderId, submissionId: string): Promise<string[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT e.id FROM shipment_effects e
        JOIN return_shipments sh ON sh.id = e.shipment_id
       WHERE sh.submission_id = ${submissionId} AND sh.order_id = ${job}
         AND e.kind = 'amphora_reserve' AND e.stock_hold_id IS NOT NULL AND e.state = 'undispatched'
       ORDER BY e.created_at, e.id`)
  );
  const ids = rows.map((r) => String(r.id));
  for (const id of ids) await startEffectDispatch(job, id);
  return ids;
}

/**
 * Q3 / R2 wakers: the parcel of `shipmentId` now holds its Amphora record (a
 * create confirmed or applied, an operator `link`). Start the executor for
 * every approval of that parcel still `undispatched`. Called AFTER the commit
 * that stored the record; a crash before it is recovery's.
 */
export async function wakeWaitingApprovals(job: VerifiedOrderId, shipmentId: string): Promise<string[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT e.id FROM shipment_effects e
        JOIN return_shipments ash ON ash.id = e.shipment_id
        JOIN return_shipments sh ON sh.registration_id = ash.registration_id AND sh.order_id = ash.order_id
       WHERE sh.id = ${shipmentId} AND sh.order_id = ${job}
         AND e.kind = 'amphora_approve' AND e.seq IS NULL AND e.state = 'undispatched'
       ORDER BY e.created_at, e.id`)
  );
  const ids = rows.map((r) => String(r.id));
  for (const id of ids) await startEffectDispatch(job, id);
  return ids;
}

/**
 * cm-plan N1: the parcel of `shipmentId` now holds its Amphora record, and its
 * create's confirmation planned the collection request (normal AMPHORA lane):
 * start its ask. Called AFTER that commit; a crash before it is recovery's.
 */
export async function wakeCollectionAsks(job: VerifiedOrderId, shipmentId: string): Promise<string[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT k.id FROM return_shipments sh
        JOIN shipment_effects k ON k.registration_id = sh.registration_id AND k.order_id = sh.order_id
       WHERE sh.id = ${shipmentId} AND sh.order_id = ${job}
         AND k.kind = 'amphora_pickup' AND k.state = 'undispatched' AND ${askReady(sql`k`)}
       ORDER BY k.created_at, k.id`)
  );
  const ids = rows.map((r) => String(r.id));
  for (const id of ids) await startEffectDispatch(job, id);
  return ids;
}

/**
 * R1-A4 (D6-A): an operator decided an identity conflict
 * (lib/server/identityConflicts.ts). Start the executor of every unplanned,
 * undispatched Amphora effect of that owner — its stock hold's, or its
 * parcel's — that no OTHER undecided conflict still blocks: they were
 * waiting on the decision (`IDENTITY_CONTESTED`). A planned one belongs to
 * its lifecycle run, which recovery restarts. Called AFTER the decision's
 * commit; a crash before it is recovery's.
 */
export async function wakeIdentityOwner(
  job: VerifiedOrderId,
  owner: { stockHoldId: string } | { registrationId: string }
): Promise<string[]> {
  const mine =
    "stockHoldId" in owner
      ? sql`e.stock_hold_id = ${owner.stockHoldId}::uuid`
      : sql`(e.registration_id = ${owner.registrationId}::uuid
             OR e.shipment_id IN (SELECT sh.id FROM return_shipments sh WHERE sh.registration_id = ${owner.registrationId}::uuid))`;
  const rows = rowsOf(
    await readQuery(sql`
      SELECT e.id FROM shipment_effects e
        LEFT JOIN return_shipments osh ON osh.id = e.shipment_id
       WHERE ${mine} AND COALESCE(osh.order_id, e.order_id) = ${job}
         AND e.kind IN (${sql.join(IDENTITY_EFFECT_KINDS.map((k) => sql`${k}`), sql`, `)})
         AND e.seq IS NULL AND e.state = 'undispatched' AND ${effectOwnerUncontested(sql`e`)}
       ORDER BY e.created_at, e.id`)
  );
  const ids = rows.map((r) => String(r.id));
  for (const id of ids) await startEffectDispatch(job, id);
  return ids;
}
