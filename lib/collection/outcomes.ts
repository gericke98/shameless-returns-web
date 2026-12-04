// cm-plan N1: what the outcomes of a collection request's ask write, in the
// SAME transaction as the outcome (the effect engine's `onConfirmed` and its
// definitive-negative `Consequence`, lib/lifecycle/effects.ts), and what a
// writer that replaces or cancels the parcel does to its request (R3-a).
//
//   ask confirmed           request planned → asked (ticket kept); a change
//                           owner: approved → ticket_sent, its submission hold
//                           released (lib/methodChange/outcomes.ts)
//   ask definitively "no"   request → failed; its unsent notice superseded; a
//     (provider, a claim    change owner fails as before (changeFailure)
//      guard, an operator)
//   reissue / cancel claim  every non-terminal request of the parcel →
//                           invalidated (confirmation evidence kept), its
//                           unsent effects superseded
//
// NOT "use server". Imports nothing from the engine at runtime (no cycle).
import { sql, type SQL } from "drizzle-orm";
import { changeFailure, pickupConfirmedStatements } from "@/lib/methodChange/outcomes";
import { collectible, collectionTargetCurrent, requestNonTerminal } from "./predicates";

/** The approve of the change that owns request `c` has a recorded confirmation. */
const changeApproveRecorded = (c: SQL) =>
  sql`EXISTS (SELECT 1 FROM method_changes amc
                JOIN shipment_effects a ON a.method_change_id = amc.id AND a.shipment_id = amc.shipment_id
               WHERE amc.id = ${c}.method_change_id AND a.kind = 'amphora_approve'
                 AND a.command_key = 'collection:' || amc.id::text
                 AND (a.state = 'confirmed' OR (a.state = 'resolved' AND a.resolution = 'confirmed' AND a.applied_at IS NOT NULL)))`;

/**
 * Q3 for an ask (alias `e`, its effect row): what must be TRUE before it may
 * be prepared — a normal request was planned from an approved read-back; a
 * change's waits for the change's own approve. Recovery and the claim read it.
 */
export const askReady = (e: SQL) =>
  sql`EXISTS (SELECT 1 FROM collection_requests qc
               WHERE qc.id = ${e}.collection_request_id
                 AND (qc.owner = 'normal' OR ${changeApproveRecorded(sql`qc`)}))`;

export const ASK_PREREQUISITE_REASON = "the method change's collection approve is not confirmed yet";

/**
 * The ask's claim guard, over the claim's `e` and `r` (its parcel, locked),
 * bound to the FROZEN request: the request is still `planned` and names the
 * same Amphora ids, its target is current (R3-a), the parcel is collectible
 * (R3-c), and a change owner is `approved`.
 */
export function askClaimGuard(frozen: { collectionRequestId?: string; returnId?: string; ticketOrderId?: string }): { holds: SQL; reason: string } {
  const reason = "the collection request is not planned any more, its parcel changed or moved, or its method change is not approved";
  if (!frozen?.collectionRequestId) return { holds: sql`false`, reason };
  return {
    holds: sql`EXISTS (SELECT 1 FROM collection_requests gc
                        WHERE gc.id = ${frozen.collectionRequestId}::uuid AND gc.id = e.collection_request_id
                          AND gc.registration_id = r.id AND gc.state = 'planned'
                          AND gc.amphora_return_id = ${frozen.returnId ?? ""} AND gc.amphora_order_id = ${frozen.ticketOrderId ?? ""}
                          AND ${collectionTargetCurrent(sql`gc`)}
                          AND (gc.owner = 'normal'
                               OR EXISTS (SELECT 1 FROM method_changes gmc WHERE gmc.id = gc.method_change_id AND gmc.state = 'approved')))
               AND ${collectible(sql`r`)}`,
    reason,
  };
}

/** The ask was sent: request asked on `ticketId`; a change owner moves on and releases its hold. */
export function askConfirmedStatements(requestId: string, changeId: string | null, ticketId: string | null, guard: SQL): SQL[] {
  return [
    sql`UPDATE collection_requests SET state = 'asked', ticket_id = ${ticketId}, asked_at = now(), updated_at = now()
         WHERE id = ${requestId}::uuid AND state = 'planned' AND ${guard}`,
    ...(changeId ? pickupConfirmedStatements(changeId, ticketId, guard) : []),
  ];
}

type Alert = { dedupeKey: string; subject: string; body: string };

/**
 * The consequence of a definitive "no" on the ask (engine `Consequence`
 * shape: `statement` over `changed`, `follow` over `sub`): the request fails,
 * its notice is never sent, and a change owner fails exactly as before.
 */
export function askFailure(
  requestId: string,
  changeId: string | null,
  ctx: { orderId: string; registrationId: string; submissionId: string | null; commandKey: string; reason: string }
): { statement: SQL; follow: SQL[]; alert: Alert } {
  const inSub = sql`EXISTS (SELECT 1 FROM sub)`;
  const change = changeId
    ? changeFailure(
        changeId,
        { submissionId: ctx.submissionId ?? "", orderId: ctx.orderId, kind: "amphora_pickup", commandKey: ctx.commandKey, reason: ctx.reason },
        { request: false }
      )
    : null;
  return {
    statement: sql`
      UPDATE collection_requests c SET state = 'failed', failure = 'ask-refused', updated_at = now()
       WHERE c.id = ${requestId}::uuid AND c.state = 'planned' AND EXISTS (SELECT 1 FROM changed)
      RETURNING c.id`,
    follow: [
      sql`UPDATE shipment_effects n SET state = 'superseded', outcome_at = now(), last_error = ${`collection request ${requestId} failed`}
           WHERE n.collection_request_id = ${requestId}::uuid AND n.kind = 'notify' AND n.state = 'undispatched' AND ${inSub}
          RETURNING n.id`,
      ...(change
        ? [
            // changeFailure's own statement reads `changed`; as a follow it also needs the request to have failed.
            sql`UPDATE method_changes mc SET state = 'failed', failure = 'effect-refused', last_error = ${ctx.reason}, updated_at = now()
                 WHERE mc.id = ${changeId}::uuid AND mc.state IN ('committed', 'approved') AND ${inSub}
                RETURNING mc.id`,
            ...change.follow,
          ]
        : []),
    ],
    alert: change
      ? change.alert
      : {
          dedupeKey: `collection-ask-failed:${requestId}`,
          subject: `[returns] COLLECTION NOT ASKED — order ${ctx.orderId}`,
          body: [
            `Asking Amphora for the collection date of a return parcel has a definitive "no".`,
            `The customer has NOT been told a collection date, and will not be by the portal.`,
            ``,
            `Order:        ${ctx.orderId}`,
            `Parcel:       ${ctx.registrationId} (registration)`,
            `Request:      ${requestId} (now failed)`,
            `Why:          ${ctx.reason}`,
            ``,
            `Arrange the collection with Amphora by hand (ticket on the order) and tell the customer.`,
          ].join("\n"),
        },
  };
}

export type InvalidationReason = "target-replaced" | "cancelled";

/**
 * R3-a: every non-terminal request `which` selects (over `c`) becomes
 * `invalidated` (its confirmation, if any, kept), and its unsent effects —
 * the ask, the notice — are superseded. Run it in the reissue's and each
 * cancel claim's OWN transaction, under its locks. Rows: `[{ invalidated, superseded }]`.
 */
export function requestInvalidationStatement(which: SQL, reason: InvalidationReason): SQL {
  return sql`
    WITH inv AS (
      UPDATE collection_requests c
         SET state = 'invalidated', invalidated_reason = ${reason}, invalidated_at = now(), updated_at = now()
       WHERE ${requestNonTerminal(sql`c`)} AND (${which})
      RETURNING c.id
    ),
    sup AS (
      UPDATE shipment_effects x SET state = 'superseded', outcome_at = now(),
             last_error = 'collection request ' || inv.id::text || ' invalidated: ' || ${reason}::text
        FROM inv
       WHERE x.collection_request_id = inv.id AND x.state = 'undispatched'
      RETURNING x.id
    )
    SELECT COALESCE((SELECT json_agg(inv.id) FROM inv), '[]'::json) AS invalidated, (SELECT count(*) FROM sup)::int AS superseded`;
}

// ── the request's notice (R3-b, R2-6) ────────────────────────────────────────

/**
 * Q3 for the parcel's `milestone:collection` notice (alias `e`): a notice its
 * request owns may be prepared only once that request is `confirmed` and the
 * confirmation it tells is the one written on this row (confirmCollection,
 * R3-b). A notice no request owns (a CORREOS parcel's): true. Recovery and
 * the claim read it.
 */
export const noticeReady = (e: SQL) =>
  sql`(${e}.collection_request_id IS NULL
       OR EXISTS (SELECT 1 FROM collection_requests nc
                   WHERE nc.id = ${e}.collection_request_id AND nc.state = 'confirmed'
                     AND nc.confirmation_id IS NOT DISTINCT FROM ${e}.collection_confirmation_id))`;

export const NOTICE_PREREQUISITE_REASON = "the parcel's collection request has no confirmed date yet";

/** The milestone keys at or after `collection` on a parcel's journey — what suppresses its notice. */
const TOLD = sql`(o.state IN ('confirmed', 'historical') OR (o.state = 'resolved' AND o.resolution = 'confirmed'))`;

/**
 * R2-6: the notice was sent (by its sender, or an operator's confirmation,
 * applied): the request's change owner, `confirmed`, is `done` (notice-sent).
 * `guard`: the claim still holds.
 */
export function noticeSentStatement(requestId: string, guard: SQL): SQL {
  return sql`UPDATE method_changes mc SET state = 'done', completion = 'notice-sent', updated_at = now()
               FROM collection_requests c
              WHERE c.id = ${requestId}::uuid AND mc.id = c.method_change_id AND mc.state = 'confirmed' AND ${guard}`;
}

/**
 * R2-6: the notice was withheld because the customer was already told of a
 * later milestone of the same parcel (Q4 suppression) — the change owner is
 * `done` (superseded-by-journey). Any other refusal (a target no longer
 * current, an unconfirmed request) changes nothing here: the invalidation
 * already failed the change, or the notice was not ready. Engine
 * `Consequence` shape (over `changed`); no alert: nothing is wrong.
 */
export function noticeSuppressedConsequence(requestId: string): { statement: SQL; alert: null } {
  return {
    statement: sql`
      UPDATE method_changes mc SET state = 'done', completion = 'superseded-by-journey', updated_at = now()
        FROM collection_requests c
       WHERE c.id = ${requestId}::uuid AND mc.id = c.method_change_id AND mc.state = 'confirmed'
         AND EXISTS (SELECT 1 FROM changed)
         AND EXISTS (SELECT 1 FROM shipment_effects o
                      WHERE o.registration_id = c.registration_id AND o.order_id = c.order_id
                        AND o.command_key IN ('milestone:in_transit', 'milestone:received') AND ${TOLD})
      RETURNING mc.id`,
    alert: null,
  };
}
