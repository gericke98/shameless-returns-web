// R2-1 start (exchange reservation plan rev 2, rev 3 R3-1): the ONE statement
// that starts the Amphora stock holds of an accepted submission. Included by
// EVERY writer of an accepted submission, in the transaction that accepts it:
//   - the Shopify return's confirmation (providers/shopifyReturn.ts onConfirmed);
//   - a legacy parcel decision (lib/parcels/legacyParcel.ts);
//   - an approved legacy payment (lib/settlement/legacy.ts) — money only, so
//     it holds nothing (every line is `approved`, R3-1);
// and by the cutover backfill (scripts/backfill-stock-holds.ts, R2-6).
// reconcileLedger writes `reconciled` (already settled): nothing to hold.
//
// One hold per CAMBIO line that has NOT ended (exchangeLineEnded, evaluated
// when the statement runs), of a submission no settlement or operator holds
// yet, that never had a hold — and its unplanned `amphora_reserve` effect,
// naming it. The replacement SKU is the caller's, resolved from the line's
// `new_variant_id` (lib/lifecycle/variantSkus.ts) and frozen here — never
// `submission_lines.sku`, which is the RETURNED garment.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { exchangeLineEnded } from "@/lib/settlement/ledger";

/** Amphora's backstop for a hold (`unblock_time`): accepted + 90 days. We release first (R2-1). */
export const HOLD_UNBLOCK_DAYS = 90;
/** R2-1 end at expiry: released (and alerted) this long before `unblock_at`, never renewed. */
export const HOLD_EXPIRY_MARGIN_DAYS = 7;
/** P2-3: a submission accepted this long ago gets no hold — it would be released (expired) at once. */
export const HOLD_MAX_AGE_DAYS = HOLD_UNBLOCK_DAYS - HOLD_EXPIRY_MARGIN_DAYS;

/** One exchange line's replacement, as resolved before the statement. */
export type Replacement = { productsorderId: number; variantId: string; sku: string };

/**
 * The holds and their reserve effects, for `submissionId` of `orderId`.
 * RETURNING the inserted effects' ids: the caller starts their executor after
 * commit (lifecycle recovery covers a crash in between). `guard` is the
 * caller's own condition (an effect's claim guard), or `sql\`true\``.
 */
export function holdStartStatement(submissionId: string, orderId: string, replacements: readonly Replacement[], guard: SQL): SQL {
  const rows = replacements.map((r) => ({ productsorder_id: r.productsorderId, variant_id: r.variantId, sku: r.sku }));
  return sql`
    WITH v AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(productsorder_id integer, variant_id text, sku text)
    ),
    held AS (
      INSERT INTO amphora_stock_holds (submission_id, order_id, productsorder_id, replacement_variant_id, replacement_sku,
                                       units, unblock_at)
      SELECT sl.submission_id, s.order_id, sl.productsorder_id, v.variant_id, v.sku, sl.quantity,
             s.accepted_at + make_interval(days => ${HOLD_UNBLOCK_DAYS})
        FROM submission_lines sl
        JOIN return_submissions s ON s.id = sl.submission_id
        JOIN productsorder p ON p.id = sl.productsorder_id AND p.order_id = s.order_id
        JOIN v ON v.productsorder_id = sl.productsorder_id
       WHERE sl.submission_id = ${submissionId} AND s.order_id = ${orderId}
         AND sl.action = 'CAMBIO'
         AND s.accepted_at IS NOT NULL
         -- P2-3: never a hold that would expire on its first observation.
         AND s.accepted_at + make_interval(days => ${HOLD_MAX_AGE_DAYS}) > now()
         -- Settlement (or an operator) holds it: it never gets a hold it would not release.
         AND s.holder IS NULL
         AND NOT ${exchangeLineEnded(sql`sl`, sql`s`, sql`p`)}
         -- Never a hold without the shipment its effect is owned by.
         AND EXISTS (SELECT 1 FROM return_shipments xs WHERE xs.submission_id = sl.submission_id AND xs.order_id = s.order_id)
         -- Once per line of a submission, ever: a hold that ended is never restarted.
         AND NOT EXISTS (SELECT 1 FROM amphora_stock_holds x
                          WHERE x.submission_id = sl.submission_id AND x.productsorder_id = sl.productsorder_id)
         AND ${guard}
      RETURNING id, submission_id, order_id
    )
    INSERT INTO shipment_effects (shipment_id, kind, command_key, stock_hold_id)
    SELECT sh.id, 'amphora_reserve', 'reserve:' || held.id::text, held.id
      FROM held
      JOIN return_shipments sh ON sh.submission_id = held.submission_id AND sh.order_id = held.order_id
    RETURNING id`;
}
