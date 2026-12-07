import "server-only";
// R2-6: the cutover backfill of Amphora stock holds (exchange reservation
// plan rev 2). Every open accepted exchange line that has never had a hold —
// lifecycle and legacy submissions alike — in `accepted_at` order, per SKU:
//   - Amphora's `available` (less the units of holds already requested and not
//     yet allocated) covers it → its hold and reserve, through the ONE start
//     statement and so the effect engine (lifecycle recovery's unplanned phase
//     sends the reserves);
//   - it does not → a `short` hold, released at once (nothing was sent, so
//     nothing is held) and alerted; no settlement hold before the parcel
//     arrives — settlement's own stock check decides then;
//   - its replacement has no SKU → not held, alerted.
// Dry run unless `write`. Run inside the cutover pause.
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";
import { readAvailable } from "@/lib/server/amphoraStock";
import { exchangeLineEnded } from "@/lib/settlement/ledger";
import { settlementEligible } from "@/lib/submissionStates";
import { variantGid } from "@/lib/shopifyIds";
import { noSkuAlert, replacementsOf } from "./replacements";
import { holdStartStatement, HOLD_UNBLOCK_DAYS } from "./start";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type BackfillLine = {
  submissionId: string;
  orderId: string;
  shipmentId: string;
  productsorderId: number;
  newVariantId: string;
  units: number;
};
export type BackfillDecision =
  | { line: BackfillLine; verdict: "hold"; sku: string }
  | { line: BackfillLine; verdict: "short"; sku: string; available: number }
  | { line: BackfillLine; verdict: "no-sku" };
export type BackfillPlan = { ok: true; decisions: BackfillDecision[] } | { ok: false; reason: string };

/** The open accepted exchange lines with no hold ever, oldest acceptance first. */
async function candidates(): Promise<BackfillLine[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT sl.submission_id, s.order_id, sh.id AS shipment_id, sl.productsorder_id, sl.new_variant_id, sl.quantity
        FROM submission_lines sl
        JOIN return_submissions s ON s.id = sl.submission_id
        JOIN productsorder p ON p.id = sl.productsorder_id AND p.order_id = s.order_id
        JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
       WHERE sl.action = 'CAMBIO' AND sl.new_variant_id IS NOT NULL
         AND ${settlementEligible(sql`s`)} AND s.holder IS NULL AND s.accepted_at IS NOT NULL
         AND NOT ${exchangeLineEnded(sql`sl`, sql`s`, sql`p`)}
         AND NOT EXISTS (SELECT 1 FROM amphora_stock_holds x
                          WHERE x.submission_id = sl.submission_id AND x.productsorder_id = sl.productsorder_id)
       ORDER BY s.accepted_at, sl.submission_id, sl.productsorder_id`)
  ).map((r) => ({
    submissionId: String(r.submission_id),
    orderId: String(r.order_id),
    shipmentId: String(r.shipment_id),
    productsorderId: Number(r.productsorder_id),
    newVariantId: String(r.new_variant_id),
    units: Number(r.quantity),
  }));
}

/** Units of holds sent to Amphora and not yet allocated, per SKU: they will leave `available`. */
async function pendingBySku(): Promise<Map<string, number>> {
  const rows = rowsOf(
    await readQuery(sql`SELECT replacement_sku, sum(units)::int AS units FROM amphora_stock_holds
                         WHERE state = 'requested' GROUP BY replacement_sku`)
  );
  return new Map(rows.map((r) => [String(r.replacement_sku), Number(r.units)]));
}

export async function planBackfill(): Promise<BackfillPlan> {
  const lines = await candidates();
  if (lines.length === 0) return { ok: true, decisions: [] };
  const { replacements } = await replacementsOf(
    lines.map((l) => ({ productsorderId: l.productsorderId, action: "CAMBIO", newVariantId: l.newVariantId }))
  );
  // A productsorder row can be a line of only one live submission: its SKU is the row's.
  const skuOfRow = new Map(replacements.map((r) => [r.productsorderId, r.sku]));
  const read = await readAvailable(Array.from(new Set(lines.map((l) => l.newVariantId))));
  if (!read.ok) return { ok: false, reason: `amphora-unreadable:${read.reason}` };
  const pending = await pendingBySku();
  const left = new Map<string, number>();
  const decisions: BackfillDecision[] = [];
  for (const line of lines) {
    const sku = skuOfRow.get(line.productsorderId);
    if (!sku) {
      decisions.push({ line, verdict: "no-sku" });
      continue;
    }
    if (!left.has(sku)) {
      const stockSku = read.skuOf.get(variantGid(line.newVariantId) ?? "");
      const row = stockSku ? read.bySku.get(stockSku) : undefined;
      if (!row) return { ok: false, reason: `not-at-amphora:${sku}` };
      left.set(sku, row.available - (pending.get(sku) ?? 0));
    }
    const available = left.get(sku)!;
    if (available >= line.units) {
      left.set(sku, available - line.units);
      decisions.push({ line, verdict: "hold", sku });
    } else {
      decisions.push({ line, verdict: "short", sku, available });
    }
  }
  return { ok: true, decisions };
}

export type BackfillWritten = { held: string[]; short: string[]; noSku: number[] };

/** Write the plan: each line under its submission's lock prefix (R3-5). */
export async function writeBackfill(mint: (orderId: string) => VerifiedOrderId, plan: BackfillDecision[]): Promise<BackfillWritten> {
  const out: BackfillWritten = { held: [], short: [], noSku: [] };
  for (const d of plan) {
    const { line } = d;
    const locks = lifecycleLockPrefix({ submissionId: line.submissionId, orderId: line.orderId }, line.shipmentId);
    if (d.verdict === "no-sku") {
      out.noSku.push(line.productsorderId);
      await enqueueOpsAlert(noSkuAlert(line.orderId, [{ productsorderId: line.productsorderId, variantId: line.newVariantId }]));
      continue;
    }
    if (d.verdict === "hold") {
      const results = await writeDb(mint(line.orderId)).transact([
        ...locks,
        holdStartStatement(line.submissionId, line.orderId, [{ productsorderId: line.productsorderId, variantId: line.newVariantId, sku: d.sku }], sql`true`),
      ]);
      if (rowsOf(results[results.length - 1]).length > 0) out.held.push(`${line.submissionId}:${line.productsorderId}`);
      continue;
    }
    // Short: nothing is sent, so nothing is held — the hold is released at once.
    const results = await writeDb(mint(line.orderId)).transact([
      ...locks,
      sql`
        INSERT INTO amphora_stock_holds (submission_id, order_id, productsorder_id, replacement_variant_id, replacement_sku, units,
                                         unblock_at, state, short_at, release_reason, release_requested_at, released_at)
        SELECT s.id, s.order_id, ${line.productsorderId}, ${line.newVariantId}, ${d.sku}, ${line.units},
               s.accepted_at + make_interval(days => ${HOLD_UNBLOCK_DAYS}), 'released', now(), 'short', now(), now()
          FROM return_submissions s
         WHERE s.id = ${line.submissionId} AND s.order_id = ${line.orderId}
           AND NOT EXISTS (SELECT 1 FROM amphora_stock_holds x
                            WHERE x.submission_id = s.id AND x.productsorder_id = ${line.productsorderId})
        RETURNING id`,
    ]);
    const [row] = rowsOf(results[results.length - 1]);
    if (!row) continue;
    out.short.push(String(row.id));
    await enqueueOpsAlert({
      dedupeKey: `stock-hold-short:${row.id}`,
      subject: `[returns] EXCHANGE NOT HELD AT AMPHORA — short at cutover — order ${line.orderId}`,
      body: [
        `At the stock-hold cutover, Amphora's available stock did not cover this accepted exchange's replacement`,
        `(${d.sku}: ${d.available} left for ${line.units} needed, earlier acceptances first). Nothing holds it.`,
        ``,
        `Order:       ${line.orderId}`,
        `Submission:  ${line.submissionId}`,
        `Row:         ${line.productsorderId}`,
        ``,
        `No settlement hold now: settlement re-checks Amphora when the parcel arrives and holds it if still short.`,
      ].join("\n"),
    });
  }
  return out;
}
