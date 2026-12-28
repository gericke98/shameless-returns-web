// How a hold ENDS (exchange reservation plan R2-1, R2-5, R3-1, R3-2): one set
// of CTEs, used by every writer that decides a hold is over —
//   - settlement admission (reason `settled`, lib/settlement/ledger.ts
//     insertAdmission, in the admission's own statement and locks);
//   - the observer (lib/stockHolds/observe.ts): a line that ended (the first
//     exchangeLineEnded clause), a hold at unblock_at − 7 days (`expired`), a
//     reservation Amphora put in EXCEPTION (`short`).
// The caller holds the submission → shipment locks (R3-5), so a reserve's
// claim cannot land between the read of its state and this write.
//
// Per live hold not already being released:
//   - its reserve never may have reached Amphora (no effect, or undispatched,
//     refused, rejected, superseded, resolved rejected): nothing is held there,
//     so the hold is `released` HERE, with no call, and an undispatched
//     reserve is superseded (never sent);
//   - otherwise: the reason and the moment are recorded on the hold, and its
//     ONE `amphora_reserve_release` effect is inserted; that effect's
//     confirmation (CANCELLED read back) is what makes it `released`.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";

/** A reserve in one of these may have created the order at Amphora. */
const reserveMayHaveLanded = (e: SQL) =>
  sql`(${e}.state IN ('dispatched', 'unknown', 'confirmed') OR (${e}.state = 'resolved' AND ${e}.resolution = 'confirmed'))`;

/**
 * The CTEs `<name>_t`, `_d`, `_s`, `_r`, `_e` (to follow a `WITH` or a comma).
 * `which` and `reason` (text) may read `h` (the hold), `sl`, `s`, `p` (its
 * line, submission, row). Nothing is written unless `gate` holds. `<name>_e`
 * returns the inserted release effects' ids.
 */
export function holdReleaseCtes(
  name: string,
  which: SQL,
  reason: SQL,
  gate: SQL,
  /** P2-6: settlement's admission names the replacement order its released units are for. */
  settledForOp: SQL = sql`NULL`
): SQL {
  const t = sql.raw(`${name}_t`);
  return sql`
    ${t} AS (
      SELECT h.id, h.submission_id, h.order_id, (${reason})::text AS reason,
             EXISTS (SELECT 1 FROM shipment_effects rv
                      WHERE rv.stock_hold_id = h.id AND rv.kind = 'amphora_reserve' AND ${reserveMayHaveLanded(sql`rv`)}) AS sent
        FROM amphora_stock_holds h
        JOIN submission_lines sl ON sl.submission_id = h.submission_id AND sl.productsorder_id = h.productsorder_id
        JOIN return_submissions s ON s.id = h.submission_id AND s.order_id = h.order_id
        JOIN productsorder p ON p.id = h.productsorder_id AND p.order_id = h.order_id
       WHERE h.state <> 'released' AND h.release_requested_at IS NULL
         AND (${which}) AND (${gate})
    ),
    ${sql.raw(`${name}_d`)} AS (
      UPDATE amphora_stock_holds h
         SET state = 'released', released_at = now(), release_reason = t.reason, release_requested_at = now(),
             settled_for_op = (${settledForOp})::uuid
        FROM ${t} t
       WHERE h.id = t.id AND NOT t.sent
      RETURNING h.id
    ),
    ${sql.raw(`${name}_s`)} AS (
      UPDATE shipment_effects r
         SET state = 'superseded', outcome_at = now(), last_error = 'the hold ended before its reservation was sent'
        FROM ${t} t
       WHERE r.stock_hold_id = t.id AND r.kind = 'amphora_reserve' AND r.state = 'undispatched' AND NOT t.sent
      RETURNING r.id
    ),
    ${sql.raw(`${name}_r`)} AS (
      UPDATE amphora_stock_holds h
         SET release_reason = t.reason, release_requested_at = now(), settled_for_op = (${settledForOp})::uuid
        FROM ${t} t
       WHERE h.id = t.id AND t.sent
      RETURNING h.id
    ),
    ${sql.raw(`${name}_e`)} AS (
      INSERT INTO shipment_effects (shipment_id, kind, command_key, stock_hold_id)
      SELECT sh.id, 'amphora_reserve_release', 'release:' || t.id::text, t.id
        FROM ${t} t
        JOIN return_shipments sh ON sh.submission_id = t.submission_id AND sh.order_id = t.order_id
       WHERE t.sent
      ON CONFLICT DO NOTHING
      RETURNING id
    )`;
}

/** `holdReleaseCtes` as one statement: the release effects it inserted (start them after commit). */
export function holdReleaseStatement(which: SQL, reason: SQL): SQL {
  return sql`WITH ${holdReleaseCtes("rel", which, reason, sql`true`)}
             SELECT id FROM rel_e`;
}
