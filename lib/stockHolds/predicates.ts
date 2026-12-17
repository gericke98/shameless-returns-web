// What a hold at Amphora means to the rest of the code (exchange reservation
// plan rev 2 R2-4, rev 3 R3-3), as SQL over explicit rows — never inferred.
//
// A hold (drizzle/0029 `amphora_stock_holds`) is one accepted exchange line's
// replacement, held at Amphora by a reserve_stock order. Its unit has LEFT
// Amphora's `available` only once the observer read PROCESSING_RESERVED_STOCK
// (`state = 'reserved'`), and it stays out until a release may have reached
// Amphora. So a line counts as held exactly while:
//   - its OWN hold (same submission, same productsorder row) is `reserved`, and
//   - no release of that hold may have been sent (its release effect, if any,
//     is still undispatched or was refused before sending).
// Anything else — requested, short, unknown, a cancel in flight — is not held:
// the line's demand counts as usual. That fails closed: a wrong refusal for a
// few minutes, never an oversell (R2-3).
//
// NOT "use server". Imports nothing request-bound.
import { sql, type SQL } from "drizzle-orm";

/** The hold states in which the hold is live (not yet released). */
export const LIVE_HOLD_STATES = ["requested", "reserved", "short", "unknown"] as const;
export type HoldState = (typeof LIVE_HOLD_STATES)[number] | "released";

/** A release effect in one of these states may have reached Amphora. */
const RELEASE_MAY_HAVE_LANDED = sql.raw(`'dispatched', 'unknown', 'confirmed', 'resolved'`);

/**
 * The line `sl` (a submission_lines alias) is held at Amphora by its own
 * hold: reserved, and no release of it may have landed.
 */
export const lineHeldAtAmphora = (sl: SQL) => sql`EXISTS (
  SELECT 1 FROM amphora_stock_holds hh
   WHERE hh.submission_id = ${sl}.submission_id AND hh.productsorder_id = ${sl}.productsorder_id
     AND hh.state = 'reserved'
     AND NOT EXISTS (SELECT 1 FROM shipment_effects hr
                      WHERE hr.stock_hold_id = hh.id AND hr.kind = 'amphora_reserve_release'
                        AND hr.state IN (${RELEASE_MAY_HAVE_LANDED})))`;

/** The hold `h` is live: not released. */
export const holdLive = (h: SQL) => sql`${h}.state <> 'released'`;

/**
 * The ONE effect of a submission that is dispatched whatever the submission's
 * state or holder: a stock hold's release (`amphora_reserve_release`, unplanned,
 * naming its hold). Releasing a unit at Amphora is owed exactly when the
 * submission no longer is — cancelled, settled, held by a cancellation — so
 * the lifecycle's own gate (`lifecycleMayDispatch`) cannot decide it. An
 * explicit allow-list entry, as `cancellationNotice` is, not a bypass.
 */
export const stockHoldRelease = (e: SQL) =>
  sql`(${e}.seq IS NULL AND ${e}.kind = 'amphora_reserve_release' AND ${e}.stock_hold_id IS NOT NULL)`;

/**
 * R1-A3: where a hold's reserve (its ONE `amphora_reserve` effect) stands, as
 * the explicit effect and hold rows say — the state an operator's ending or
 * attachment of the hold is a transition of:
 *   - `in-flight`  sent, outcome not decided (dispatched / unknown): a reserve
 *                  may still land at Amphora;
 *   - `landed`     Amphora took it: confirmed (or confirmed by an operator),
 *                  acknowledged (`201 {}`), or its order bound to the hold;
 *   - `sendable`   undispatched: the engine may still send it;
 *   - `not-sent`   never sent or proved not to have happened (refused,
 *                  rejected, superseded, an operator's rejection), or the
 *                  hold has no reserve effect.
 */
export type ReservePhase = "in-flight" | "landed" | "sendable" | "not-sent";

export const reservePhase = (h: SQL) => {
  const reserve = (state: SQL) => sql`EXISTS (SELECT 1 FROM shipment_effects rp
                                              WHERE rp.stock_hold_id = ${h}.id AND rp.kind = 'amphora_reserve' AND ${state})`;
  return sql`(CASE
    WHEN ${reserve(sql`rp.state IN ('dispatched', 'unknown')`)} THEN 'in-flight'
    WHEN ${h}.amphora_order_id IS NOT NULL OR ${h}.reserve_acknowledged_at IS NOT NULL
         OR ${reserve(sql`(rp.state = 'confirmed' OR (rp.state = 'resolved' AND rp.resolution = 'confirmed'))`)} THEN 'landed'
    WHEN ${reserve(sql`rp.state = 'undispatched'`)} THEN 'sendable'
    ELSE 'not-sent'
  END)`;
};
