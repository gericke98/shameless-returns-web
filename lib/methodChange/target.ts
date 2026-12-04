// Codex code review 283822e K4: a change's booking belongs to its FROZEN
// physical target (R2-8: `shipment_id`, `registration_id`, `amphora_return_id`)
// for as long as that target is the return's live parcel — and no longer.
//
//   - `changeTargetCurrent`: the one predicate that says the frozen target is
//     still current. `confirmMethodChange` and the booked email's claim read
//     it under the shared lifecycle locks; `/success` reads a change only
//     while it holds.
//   - `targetLostStatement`: what a writer that replaces or cancels the
//     parcel (reissue, both cancellation paths) does to a change still bound
//     to it, in ITS OWN statement: the change becomes `failed` with a closed
//     failure (`target-replaced` | `cancelled`), its unsent effects are
//     superseded, and ops get one alert per change — all or nothing.
//
// NOT "use server". Pure: builds statements, runs nothing.
import { sql, type SQL } from "drizzle-orm";
import { opsAlertRowsInsert } from "@/db/opsAlertInsert";
import { changeTargetBound } from "./states";

/**
 * Over a `method_changes` alias: its frozen shipment is live and still travels
 * in its frozen registration, which is live and still holds its frozen Amphora
 * return.
 */
export const changeTargetCurrent = (mc: SQL) => sql`EXISTS (
  SELECT 1 FROM return_shipments tsh
    JOIN parcel_registrations tr ON tr.id = tsh.registration_id AND tr.order_id = tsh.order_id
   WHERE tsh.id = ${mc}.shipment_id AND tsh.submission_id = ${mc}.submission_id AND tsh.order_id = ${mc}.order_id
     AND tsh.cancelled_at IS NULL AND tsh.registration_id = ${mc}.registration_id
     AND tr.state = 'live' AND tr.amphora_return_id IS NOT DISTINCT FROM ${mc}.amphora_return_id)`;

export const TARGET_NOT_CURRENT_REASON = "the method change's frozen parcel is no longer this return's live parcel";

/** Why a target was lost: `drizzle/0025` `method_changes.failure`. */
export type TargetLoss = "target-replaced" | "cancelled";

/**
 * Every change `which` selects (over `mc`) that is still bound to its target
 * (committed | approved | ticket_sent | confirmed — cm-plan K record:
 * `awaiting_payment` stays with the payment step's own recheck) becomes
 * `failed` with `loss`; its undispatched effects are superseded; one alert
 * `method-change-failed:<id>` per change. Rows: `[{ failed, superseded, alerts }]`
 * (`failed` the change ids, `alerts` those queued as `{dedupe_key, subject}`).
 * Run it under the writer's own locks (the parcel's R3-5 prefix), in the
 * transaction that replaces or cancels the parcel.
 */
export function targetLostStatement(which: SQL, loss: TargetLoss, why: string): SQL {
  const told =
    loss === "cancelled"
      ? "The return was cancelled, so no collection will happen."
      : "The parcel was re-issued: the collection asked for on the old parcel no longer applies.";
  return sql`
    WITH lost AS (
      UPDATE method_changes mc
         SET state = 'failed', failure = ${loss}, last_error = ${why}, updated_at = now()
       WHERE ${changeTargetBound(sql`mc`)} AND (${which})
      RETURNING mc.id, mc.order_id, mc.submission_id, mc.ticket_id, mc.state
    ),
    sup AS (
      UPDATE shipment_effects x
         SET state = 'superseded', outcome_at = now(), last_error = 'method change ' || lost.id::text || ' failed: ' || ${loss}::text
        FROM lost
       WHERE x.method_change_id = lost.id AND x.state = 'undispatched'
      RETURNING x.id
    ),
    al AS (${opsAlertRowsInsert(sql`
      SELECT 'method-change-failed:' || lost.id::text,
             '[returns] METHOD CHANGE FAILED — order ' || lost.order_id,
             concat_ws(E'\n',
               'A change of a self-shipped return to an Amphora collection no longer has its parcel: ' || ${why}::text || '.',
               ${told}::text,
               '',
               'Order:       ' || lost.order_id,
               'Submission:  ' || lost.submission_id::text,
               'Change:      ' || lost.id::text || ' (now failed: ' || ${loss}::text || ')',
               'Amphora ticket: ' || COALESCE(lost.ticket_id, '(none yet)'),
               '',
               'Every unsent email of the change was withdrawn. If Amphora was asked for a collection',
               'on that ticket, tell them it no longer applies.')
        FROM lost`)})
    SELECT COALESCE((SELECT json_agg(lost.id) FROM lost), '[]'::json) AS failed,
           (SELECT count(*) FROM sup)::int AS superseded,
           COALESCE((SELECT json_agg(json_build_object('dedupeKey', al.dedupe_key, 'subject', al.subject)) FROM al), '[]'::json) AS alerts`;
}

/** The queued alerts a `targetLostStatement` row reports. */
export function targetLostAlerts(row: any): Array<{ dedupeKey: string; subject: string }> {
  const alerts = typeof row?.alerts === "string" ? JSON.parse(row.alerts) : row?.alerts ?? [];
  return alerts.map((a: any) => ({ dedupeKey: String(a.dedupeKey), subject: String(a.subject) }));
}
