// cm-plan N1 REV 2 R2-1/R2-2 + REV 3 R3-b: the ONE planner of a parcel's
// collection request. Both owners insert through it:
//   - normal         the AMPHORA lane's create, confirmed with its read-back
//                    (lib/lifecycle/providers/amphoraCreate.ts onConfirmed),
//                    only while the parcel is `collectible` (R3-c);
//   - method_change  a change's commit (lib/methodChange/commit.ts), with the
//                    ids the change froze and the customer's date.
//
// ONE statement, under the caller's locks:
//   1. the request — `ON CONFLICT (registration_id) DO NOTHING`: the UNIQUE is
//      the "one ask, ever" guard (R2-2), terminal requests included;
//   2. its ask, `amphora_pickup` `collection-ask:<request id>`, owned by the
//      PARCEL and by the request (`collection_request_id`);
//   3. the parcel's one logical `milestone:collection` notice (R3-b): a new
//      row waiting for the request's confirmation, or the existing row (unsent,
//      or already sent / historical) bound to the request — never a second key.
//
// NOT "use server". Pure: builds a statement, runs nothing.
import { sql, type SQL } from "drizzle-orm";
import { collectible, liveMembers } from "./predicates";
import { askKey, COLLECTION_NOTICE_KEY } from "./keys";

export type PlanSource =
  /** `registration`: the parcel's id, as an expression read in the caller's transaction. */
  | { owner: "normal"; registration: SQL; orderId: string }
  /** The change's FROZEN target and date are read from its own row (R2-8, R3-5). */
  | { owner: "method_change"; orderId: string; methodChangeId: string };

/**
 * Rows: `[{ request_id, ask_id, notice_id }]` — all null when nothing was
 * planned (`onlyIf` false, not collectible, no recorded order id, or the
 * parcel already has a request).
 */
export function planCollectionStatement(src: PlanSource, onlyIf: SQL = sql`true`): SQL {
  const normal = src.owner === "normal";
  const returnId = normal ? sql`r.amphora_return_id` : sql`mc.amphora_return_id`;
  const ticketOrder = normal ? sql`r.amphora_order_id` : sql`mc.amphora_order_id`;
  const from = normal
    ? sql`parcel_registrations r`
    : sql`method_changes mc JOIN parcel_registrations r ON r.id = mc.registration_id AND r.order_id = mc.order_id`;
  const which = normal
    ? sql`r.id = ${src.registration} AND r.order_id = ${src.orderId}
          AND ${collectible(sql`r`)} AND r.amphora_order_id IS NOT NULL AND r.amphora_return_id IS NOT NULL`
    : sql`mc.id = ${src.methodChangeId}::uuid AND mc.order_id = ${src.orderId}
          AND mc.amphora_order_id IS NOT NULL AND mc.amphora_return_id IS NOT NULL`;
  return sql`
    WITH src AS (
      SELECT gen_random_uuid() AS id, r.id AS registration_id, r.order_id,
             ${returnId} AS amphora_return_id, ${ticketOrder} AS amphora_order_id,
             ${liveMembers(sql`r.id`, sql`r.order_id`)} AS members,
             ${normal ? sql`NULL::date` : sql`mc.requested_date`} AS requested_date
        FROM ${from}
       WHERE ${which} AND r.state = 'live' AND (${onlyIf})
    ),
    req AS (
      INSERT INTO collection_requests (id, registration_id, order_id, owner, method_change_id,
                                       amphora_return_id, amphora_order_id, members, requested_date)
      SELECT src.id, src.registration_id, src.order_id, ${src.owner},
             ${normal ? sql`NULL::uuid` : sql`${src.methodChangeId}::uuid`},
             src.amphora_return_id, src.amphora_order_id, src.members, src.requested_date
        FROM src WHERE src.members IS NOT NULL
      ON CONFLICT (registration_id) DO NOTHING
      RETURNING id, registration_id, order_id
    ),
    ask AS (
      INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, collection_request_id)
      SELECT req.registration_id, req.order_id, 'amphora_pickup', ${askKey(sql`req.id`)}, req.id FROM req
      RETURNING id
    ),
    bound AS (
      UPDATE shipment_effects n SET collection_request_id = req.id
        FROM req
       WHERE n.registration_id = req.registration_id AND n.order_id = req.order_id
         AND n.command_key = ${COLLECTION_NOTICE_KEY} AND n.collection_request_id IS NULL
      RETURNING n.id
    ),
    fresh AS (
      INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, collection_request_id)
      SELECT req.registration_id, req.order_id, 'notify', ${COLLECTION_NOTICE_KEY}, req.id FROM req
       WHERE NOT EXISTS (SELECT 1 FROM shipment_effects n
                          WHERE n.registration_id = req.registration_id AND n.command_key = ${COLLECTION_NOTICE_KEY})
      RETURNING id
    )
    SELECT (SELECT id FROM req) AS request_id, (SELECT id FROM ask) AS ask_id,
           COALESCE((SELECT id FROM fresh), (SELECT id FROM bound)) AS notice_id`;
}
