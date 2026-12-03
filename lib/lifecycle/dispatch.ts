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
import { applyResolution, runEffect, type EffectKind, type EffectResult, type LifecycleScope } from "./effects";
import { startEffectDispatch } from "./run";
import { specOf } from "./steps";
import { attemptNotifyKey } from "./providers/notify";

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
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT e.kind, e.command_key, e.shipment_id, e.seq, sh.submission_id
        FROM shipment_effects e
        JOIN return_shipments sh ON sh.id = e.shipment_id
       WHERE e.id = ${input.effectId} AND sh.order_id = ${input.orderId}`)
  );
  if (!row) throw new FatalError(`effect ${input.effectId} is not a shipment effect of order ${input.orderId}`);
  if (row.seq !== null) return { status: "planned" };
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
 * What a confirmation made runnable, started after its commit: a create's
 * waiting approvals (Q3), an attempt approval's "tracking confirmed" email
 * (A2, inserted by the approval's `onConfirmed`).
 */
async function startFollowUps(job: VerifiedOrderId, kind: EffectKind, shipmentId: string, commandKey: string) {
  if (kind === "amphora_create") await wakeWaitingApprovals(job, shipmentId);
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
