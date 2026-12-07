import "server-only";
// A human decides an effect the lifecycle could not (F4 plan rev 4 R3).
//
// Only an `unknown` effect is decided here: the lifecycle sent something and
// cannot tell whether it happened. The operator looks at the provider and
// records what is true, with their name and what they saw:
//   --confirmed <external id>  it happened; the next run adopts it (reads the
//                              provider by that id, writes what a dispatch would)
//   --rejected                 it did not happen and must not be retried
//   --redispatch               provably never happened: the effect goes back to
//                              undispatched and the next run sends it
// Every decision keeps the frozen request and the earlier evidence, and adds
// the operator's. Every decision gets its own `resolution_id` (F4-1 T9.3,
// R1-4), the identity an adoption is bound to; the previous one is kept in
// `evidence`. Lifecycle recovery restarts the run afterwards (R1).
//
// The send fence (T7 §1a): `--redispatch` of an `unknown` effect is refused
// until the row's own `dispatched_at + SEND_FENCE_SECONDS`. The original
// sender may still be alive until then (a step can outlive its run), and a
// second send while it is would be the duplicate this whole table exists to
// prevent. Decided by the database's clock, inside the UPDATE itself.
//
// A `refused` effect (T7 §1b: our own prerequisite failed, nothing was ever
// sent) takes only `--redispatch`, once the cause is fixed: there is no sender
// to fence and nothing at the provider to confirm or reject.
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget } from "@/lib/server/identity";
import { failedSubmission, isFailedSubmission } from "@/lib/submissionStates";
import { refusalConsequence, SEND_FENCE_SECONDS, terminalWrite, withEffectOwnerLocks } from "./effects";

/** R1-8: why no decision is taken on a failed submission's effects. */
export const failedParent = (submissionId: string) =>
  `submission ${submissionId} is failed — its money is decided by hand and its lines are released by the audited release (F4-2); the customer resubmits`;

export type EffectDecision =
  | { verb: "confirmed"; externalId: string; by: string; evidence: string }
  | { verb: "rejected"; by: string; evidence: string }
  | { verb: "redispatch"; by: string; evidence: string };

export type ResolveEffectResult =
  | { ok: true; written: boolean; summary: string }
  | { ok: false; reason: string };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const fence = sql`make_interval(secs => ${SEND_FENCE_SECONDS})`;

const insideFence = (effectId: string, until: unknown) =>
  `effect ${effectId} was dispatched less than ${SEND_FENCE_SECONDS / 60} minutes ago: its sender may still be ` +
  `alive. --redispatch is allowed from ${until instanceof Date ? until.toISOString() : String(until)}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveEffect(
  job: SystemTarget,
  effectId: string,
  decision: EffectDecision,
  opts: { write: boolean }
): Promise<ResolveEffectResult> {
  if (!UUID.test(effectId)) return { ok: false, reason: `not an effect id: ${effectId}` };
  if (!decision.by.trim()) return { ok: false, reason: "--by is required: who decided" };
  if (!decision.evidence.trim()) return { ok: false, reason: "--evidence is required: what you saw" };
  if (decision.verb === "confirmed" && !decision.externalId.trim()) {
    return { ok: false, reason: "--confirmed takes the provider's id for the thing" };
  }

  const [row] = rowsOf(
    await readQuery(sql`
      SELECT e.id, e.kind, e.command_key, e.state, e.request, e.last_error, e.shipment_id, e.registration_id, e.method_change_id, e.collection_request_id, e.stock_hold_id,
             sh.submission_id, COALESCE(sh.order_id, e.order_id) AS order_id,
             s.state AS submission_state,
             e.dispatched_at + ${fence} AS fence_until, e.dispatched_at + ${fence} > now() AS inside_fence
        FROM shipment_effects e
        LEFT JOIN return_shipments sh ON sh.id = e.shipment_id
        LEFT JOIN return_submissions s ON s.id = sh.submission_id AND s.order_id = sh.order_id
       WHERE e.id = ${effectId}
         AND (s.id IS NOT NULL OR e.registration_id IS NOT NULL)`)
  );
  if (!row) return { ok: false, reason: `no effect ${effectId}` };
  // F4-3 R8 / Q4: a parcel's email is decided like any other; it has no
  // submission, so no submission consequence and no failed-parent rule.
  const parcel = row.registration_id ? String(row.registration_id) : null;
  // R1-8: a failed submission takes no decision on its effects — not even a
  // redispatch, which would book a return for a submission that is over.
  if (!parcel && isFailedSubmission(String(row.submission_state))) {
    return { ok: false, reason: failedParent(String(row.submission_id)) };
  }
  if (row.state === "refused") {
    if (decision.verb !== "redispatch") {
      return { ok: false, reason: `effect ${effectId} is refused (nothing was sent): only --redispatch, once the cause is fixed` };
    }
  } else if (row.state !== "unknown") {
    return { ok: false, reason: `effect ${effectId} is ${row.state}, not unknown` };
  } else if (decision.verb === "redispatch" && row.inside_fence !== false) {
    return { ok: false, reason: insideFence(effectId, row.fence_until) };
  }

  const record = JSON.stringify({
    decision: decision.verb,
    by: decision.by,
    evidence: decision.evidence,
    at: new Date().toISOString(),
    previous: { last_error: row.last_error },
  });
  const summary = [
    `Effect ${effectId}: ${row.kind}${row.command_key ? ` (${row.command_key})` : ""}`,
    parcel ? `  order ${row.order_id}, parcel ${parcel}` : `  order ${row.order_id}, submission ${row.submission_id}`,
    `  request: ${JSON.stringify(row.request)}`,
    `  decision: ${decision.verb}${decision.verb === "confirmed" ? ` ${decision.externalId}` : ""} by ${decision.by}`,
    `  evidence: ${decision.evidence}`,
  ].join("\n");
  if (!opts.write) return { ok: true, written: false, summary };

  const parentNotFailed = parcel ? sql`true` : sql`NOT EXISTS (
          SELECT 1 FROM return_shipments sh JOIN return_submissions s ON s.id = sh.submission_id AND s.order_id = sh.order_id
           WHERE sh.id = shipment_effects.shipment_id AND ${failedSubmission(sql`s`)})`;
  const redispatchable = sql`(state = 'refused'
         OR (state = 'unknown' AND dispatched_at IS NOT NULL AND dispatched_at + ${fence} <= now()))`;
  const statement =
    decision.verb === "redispatch"
      ? sql`
          UPDATE shipment_effects
             SET state = 'undispatched', claim_token = NULL, generation = NULL, request = NULL,
                 dispatched_at = NULL, outcome_at = NULL, external_id = NULL, awaiting_confirmation_at = NULL,
                 resolution = 'redispatch', resolution_id = gen_random_uuid(),
                 resolved_by = ${decision.by}, resolved_at = now(),
                 last_error = NULL,
                 evidence = jsonb_build_object('operator', ${record}::jsonb, 'redispatched_request', request,
                                               'before', evidence, 'previous_state', state,
                                               'previous_resolution_id', resolution_id)
           WHERE id = ${effectId} AND ${redispatchable} AND ${parentNotFailed}
          RETURNING id`
      : sql`
          UPDATE shipment_effects
             SET state = 'resolved', resolution = ${decision.verb}, resolution_id = gen_random_uuid(),
                 external_id = ${decision.verb === "confirmed" ? decision.externalId : null},
                 resolved_by = ${decision.by}, resolved_at = now(),
                 evidence = jsonb_build_object('operator', ${record}::jsonb, 'before', evidence,
                                               'previous_resolution_id', resolution_id)
           WHERE id = ${effectId} AND state = 'unknown' AND ${parentNotFailed}
          RETURNING id`;
  // R3-5 (Codex F6): an operator's decision takes the same locks as a claim.
  const owner = parcel
    ? { registrationId: parcel }
    : { submissionId: String(row.submission_id), orderId: String(row.order_id), shipmentId: String(row.shipment_id) };
  const consequence =
    decision.verb === "rejected"
      ? await refusalConsequence(row.kind, "operator-rejected", {
          submissionId: parcel ? null : String(row.submission_id),
          orderId: String(row.order_id),
          reason: `rejected by ${decision.by}: ${decision.evidence}`,
          // Change-method R3-7: rejecting a change's approve fails the change and releases its hold;
          // cm-plan N1: rejecting a collection ask fails its request (and its change owner).
          methodChangeId: row.method_change_id ? String(row.method_change_id) : null,
          collectionRequestId: row.collection_request_id ? String(row.collection_request_id) : null,
          registrationId: parcel,
          stockHoldId: row.stock_hold_id ? String(row.stock_hold_id) : null,
          commandKey: String(row.command_key),
        })
      : null;
  const locked = await withEffectOwnerLocks(owner, effectId, async (locks) =>
    decision.verb === "rejected"
      ? (await terminalWrite(job, locks, statement, null, consequence)).changed
      : rowsOf((await writeDb(job).transact([...locks, statement])).at(-1)).length === 1
  );
  if (!locked.ok) return { ok: false, reason: `parcel ${parcel} gained a member while deciding (${locked.refused}); run it again` };
  const written = locked.value;
  if (!written) return { ok: false, reason: `effect ${effectId} changed while deciding (or its send fence still holds); read it again` };
  return { ok: true, written: true, summary };
}
