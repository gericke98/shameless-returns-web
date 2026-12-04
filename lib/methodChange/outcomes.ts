// Change-method C4 / R2-5 / C7: what the outcomes of a change's effects write
// on the change itself, in the SAME transaction as the outcome (the effect
// engine's `onConfirmed`, and its definitive-negative `Consequence`,
// lib/lifecycle/effects.ts T9.4). The change an effect belongs to is the
// effect's `method_change_id` (drizzle/0025) — ownership as data, rule 4.
//
//   approve `collection:<id>` confirmed   committed → approved
//   pickup `pickup:<id>` confirmed        approved  → ticket_sent, ticket id kept
//   approve or pickup definitively "no"   → failed, its effects that can no
//     (provider, ours, a claim guard, an    longer run superseded, one alert
//      operator's resolve-effect)           `method-change-failed:<id>`
//   `collection-booked:<id>` confirmed    confirmed → done
//
// NOT "use server". Imports nothing from the engine at runtime (no cycle).
import { sql, type SQL } from "drizzle-orm";
import { holderReleaseStatement } from "./holder";

/** The change's approve has a recorded confirmation (by its sender, or an operator's, applied). */
export const changeApproveConfirmed = (e: SQL) =>
  sql`EXISTS (SELECT 1 FROM shipment_effects a
               WHERE a.method_change_id = ${e}.method_change_id AND a.shipment_id = ${e}.shipment_id
                 AND a.kind = 'amphora_approve' AND a.command_key = 'collection:' || ${e}.method_change_id::text
                 AND (a.state = 'confirmed' OR (a.state = 'resolved' AND a.resolution = 'confirmed' AND a.applied_at IS NOT NULL)))`;

/**
 * Q3 for a change's effects, over a `shipment_effects` alias: what each one
 * waits for before it may be prepared — recovery starts only what can run
 * (lib/lifecycle/recovery.ts), the writer of the missing fact starts the rest.
 *   pickup, arranging email  the change's approve confirmed;
 *   pay-link email           the change's pay link attached (payment.ts);
 *   anything else            nothing (the approve's own prerequisite is the parcel's).
 * Every effect no change owns: true.
 */
export const changeEffectRunnable = (e: SQL) =>
  sql`(${e}.method_change_id IS NULL
       OR (${e}.kind = 'amphora_approve')
       OR (${e}.kind = 'notify' AND ${e}.command_key = 'collection-booked:' || ${e}.method_change_id::text)
       OR ((${e}.kind = 'amphora_pickup' OR (${e}.kind = 'notify' AND ${e}.command_key = 'collection-arranging:' || ${e}.method_change_id::text))
           AND ${changeApproveConfirmed(e)})
       OR (${e}.kind = 'notify' AND ${e}.command_key = 'pay-link:' || ${e}.method_change_id::text
           AND EXISTS (SELECT 1 FROM method_changes pl WHERE pl.id = ${e}.method_change_id AND pl.pay_url IS NOT NULL)))`;

/** approve `collection:<id>` confirmed: the collection is approved at Amphora. `guard`: the claim still holds. */
export function approveConfirmedStatement(changeId: string, guard: SQL): SQL {
  return sql`UPDATE method_changes SET state = 'approved', updated_at = now()
              WHERE id = ${changeId}::uuid AND state = 'committed' AND ${guard}`;
}

/** pickup `pickup:<id>` confirmed: the date was asked on that ticket; the holder is released (R3-7). */
export function pickupConfirmedStatements(changeId: string, ticketId: string | null, guard: SQL): SQL[] {
  return [
    sql`UPDATE method_changes SET state = 'ticket_sent', ticket_id = ${ticketId}, updated_at = now()
         WHERE id = ${changeId}::uuid AND state = 'approved' AND ${guard}`,
    holderReleaseStatement(changeId, guard),
  ];
}

/** `collection-booked:<id>` sent: the change is done. */
export function bookedSentStatement(changeId: string, guard: SQL): SQL {
  return sql`UPDATE method_changes SET state = 'done', updated_at = now()
              WHERE id = ${changeId}::uuid AND state = 'confirmed' AND ${guard}`;
}

type Alert = { dedupeKey: string; subject: string; body: string };

/**
 * The change's consequence of a definitive "no" on its approve or pickup:
 * `statement` over the engine's `changed` CTE (the effect's own state change),
 * `follow` over `sub` (this statement's RETURNING): the change's other
 * effects that can no longer run — never the effect being decided — are
 * superseded, and the holder is released (R3-7: approve AND pickup now both
 * have a terminal outcome, the pickup's being `superseded` when the approve
 * failed).
 */
export function changeFailure(
  changeId: string,
  ctx: { submissionId: string; orderId: string; kind: string; commandKey: string; reason: string },
  /** cm-plan N1: also fail the change's collection request and supersede its unsent ask and notice
   *  (false when the consequence is the request's own — lib/collection/outcomes.ts askFailure). */
  opts: { request: boolean } = { request: true }
): { statement: SQL; follow: SQL[]; alert: Alert } {
  const inSub = sql`EXISTS (SELECT 1 FROM sub)`;
  const request = opts.request
    ? [
        sql`UPDATE collection_requests c SET state = 'failed', failure = 'change-failed', updated_at = now()
             WHERE c.method_change_id = ${changeId}::uuid AND c.state = 'planned' AND ${inSub}
            RETURNING c.id`,
        sql`UPDATE shipment_effects x SET state = 'superseded', outcome_at = now(), last_error = ${`method change ${changeId} failed`}
             WHERE x.collection_request_id IN (SELECT c.id FROM collection_requests c WHERE c.method_change_id = ${changeId}::uuid)
               AND x.state = 'undispatched' AND x.id NOT IN (SELECT id FROM changed) AND ${inSub}
            RETURNING x.id`,
      ]
    : [];
  return {
    statement: sql`
      UPDATE method_changes mc SET state = 'failed', failure = 'effect-refused', last_error = ${ctx.reason}, updated_at = now()
       WHERE mc.id = ${changeId}::uuid AND mc.state IN ('committed', 'approved') AND EXISTS (SELECT 1 FROM changed)
      RETURNING mc.id`,
    follow: [
      sql`UPDATE shipment_effects x SET state = 'superseded', outcome_at = now(), last_error = ${`method change ${changeId} failed`}
           WHERE x.method_change_id = ${changeId}::uuid AND x.state = 'undispatched'
             AND x.id NOT IN (SELECT id FROM changed) AND ${inSub}
          RETURNING x.id`,
      holderReleaseStatement(changeId, inSub, "RETURNING id"),
      ...request,
    ],
    alert: {
      dedupeKey: `method-change-failed:${changeId}`,
      subject: `[returns] METHOD CHANGE FAILED — order ${ctx.orderId}`,
      body: [
        `A change of a self-shipped return to an Amphora collection did not go through:`,
        `its ${ctx.kind} (${ctx.commandKey}) has a definitive "no". The customer has NOT been`,
        `told a collection date.`,
        ``,
        `Order:       ${ctx.orderId}`,
        `Submission:  ${ctx.submissionId}`,
        `Change:      ${changeId} (now failed)`,
        `Why:         ${ctx.reason}`,
        ``,
        `The return's lane is already AMPHORA and its new money stands. Arrange the`,
        `collection with Amphora by hand (ticket on the order), and tell the customer.`,
      ].join("\n"),
    },
  };
}
