// cm-plan N1 (REV 2 + REV 3): the collection request's predicates — ONE
// definition each, read by every writer and claim that needs it. Pure SQL
// builders; NOT "use server".
//
//   collectible(r)               R3-c: Amphora's recorded status for the parcel
//                                is exactly APROVED and nothing says it moved.
//                                Normal planning, cutover apply and the ask's
//                                claim read it.
//   collectionTargetCurrent(c)   R3-a: the request's frozen target is still the
//                                parcel's: live, the same Amphora return, the
//                                same members, and no cancellation past claim.
//                                The ask's claim, confirmCollection and the
//                                notice's claim read it under the frozen-member
//                                locks.
//   collectionAskInFlight(reg)   R3-a reciprocal holder: the ask of the parcel
//                                is being sent or its send is unknown — reissue,
//                                both cancel claims and settlement admission
//                                refuse `held` while it is (an `unknown` stays
//                                until resolve-effect decides).
//   openCancelCommand(reg)       the other half: a cancellation command of the
//                                parcel past its claim — the ask refuses.
import { sql, type SQL } from "drizzle-orm";

/** registration_commands states that are over (drizzle/0026 one-open index). */
const COMMAND_OVER = sql.raw(`'rejected', 'refused', 'resolved', 'finished'`);

/** A cancellation command of this parcel (`reg` = its id) is open: claimed, not over. */
export const openCancelCommand = (reg: SQL) =>
  sql`EXISTS (SELECT 1 FROM registration_commands k WHERE k.registration_id = ${reg} AND k.state NOT IN (${COMMAND_OVER}))`;

/** Movement facts: Amphora or tracking said the parcel left the customer. */
const MOVED_MILESTONES = sql.raw(`'milestone:in_transit', 'milestone:received'`);

/**
 * R3-c: the parcel (alias `r`, a parcel_registrations row) may be collected:
 * live, Amphora's recorded status exactly APROVED, and no movement fact (a
 * receipt observed, or an in-transit / received milestone planned).
 */
export const collectible = (r: SQL) =>
  sql`(${r}.state = 'live' AND ${r}.status = 'APROVED' AND ${r}.received_observed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM shipment_effects mv
                        WHERE mv.registration_id = ${r}.id AND mv.order_id = ${r}.order_id
                          AND mv.command_key IN (${MOVED_MILESTONES})))`;

/** The live member shipments of a parcel, sorted — what a request freezes and compares. */
export const liveMembers = (reg: SQL, order: SQL) =>
  sql`(SELECT array_agg(m.id ORDER BY m.id) FROM return_shipments m
        WHERE m.registration_id = ${reg} AND m.order_id = ${order} AND m.cancelled_at IS NULL)`;

/**
 * R3-a: the request (alias `c`) still names the parcel's current target —
 * the registration is live and still holds the frozen Amphora return, its
 * live members are exactly the frozen ones, and no cancellation command of it
 * is past claim.
 */
export const collectionTargetCurrent = (c: SQL) =>
  sql`(EXISTS (SELECT 1 FROM parcel_registrations tr
                WHERE tr.id = ${c}.registration_id AND tr.order_id = ${c}.order_id AND tr.state = 'live'
                  AND tr.amphora_return_id IS NOT DISTINCT FROM ${c}.amphora_return_id)
       AND ${c}.members = ${liveMembers(sql`${c}.registration_id`, sql`${c}.order_id`)}
       AND NOT ${openCancelCommand(sql`${c}.registration_id`)})`;

export const TARGET_NOT_CURRENT = "the collection request's frozen parcel is no longer the live parcel (reissued, cancelled, or its members changed)";

/** R3-a: the parcel's collection ask is being sent, or its send is unknown. */
export const collectionAskInFlight = (reg: SQL) =>
  sql`EXISTS (SELECT 1 FROM shipment_effects ask
               WHERE ask.registration_id = ${reg} AND ask.kind = 'amphora_pickup'
                 AND ask.state IN ('dispatched', 'unknown'))`;

/** A request may still change what the customer is told: planned | asked | confirmed with its notice unsent. */
export const requestNonTerminal = (c: SQL) =>
  sql`(${c}.state IN ('planned', 'asked')
       OR (${c}.state = 'confirmed'
           AND NOT EXISTS (SELECT 1 FROM shipment_effects sn
                            WHERE sn.collection_request_id = ${c}.id AND sn.kind = 'notify'
                              AND (sn.state IN ('confirmed', 'historical', 'dispatched', 'unknown')
                                   OR (sn.state = 'resolved' AND sn.resolution = 'confirmed')))))`;
