/**
 * Rev 3 R7 / rev 3.1 #5 — READ-ONLY, before the deploy.
 *
 * Legacy admission (lib/settlement/legacy.ts `submissionForRow`) values a
 * confirmed row that has no submission at the moment settlement reaches it,
 * so V2 can change that basket's terms after the deploy. This lists that
 * population — every unsettled confirmed row with no accepted submission and
 * no standing reconciliation record — grouped the way admission groups it
 * (order, Shopify return, tender), and shows each basket's terms under the
 * OLD code and under V2 side by side: weight, both fee legs, tender, payout,
 * and each line's returned and replacement cents
 * (lib/settlement/legacyTermsCompare.ts).
 *
 * It never writes: no database write, no Shopify mutation, no alert. D4
 * (Santi) decides what happens to EVERY basket listed, including those whose
 * terms are equal — equal terms prove neither that the customer agreed nor
 * that Stripe collected (rev 3.1 #5).
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/compare-legacy-terms.ts \
 *     [--out <file.csv>] [--order <orders.id>]
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import React from "react";
import { describeErrorWithStack } from "@/lib/describeError";

// db/queries.ts wraps exports in React's request-scoped cache(), absent outside Next.
const R = React as any;
if (typeof R.cache !== "function") R.cache = (fn: any) => fn;

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" }, order: { type: "string" } } });

  const { default: db, readQuery } = await import("@/db/drizzle");
  const { sql, inArray } = await import("drizzle-orm");
  const { orders, productsOrder } = await import("@/db/schema");
  const { readFeeTable } = await import("@/db/fees");
  const { getProducts, readVariantFacts } = await import("@/db/queries");
  const { factIdsFor } = await import("@/lib/basket");
  const { compareLegacyBasket } = await import("@/lib/settlement/legacyTermsCompare");

  // The population: what admission would still value. The two NOT EXISTS
  // clauses are lib/settlement/legacyTerms.ts `noAcceptedSubmission` and
  // `noStandingReconciliation`, per row.
  const population: any = await readQuery(sql`
    SELECT p.id
      FROM productsorder p
     WHERE p.confirmed = true
       AND p.refunded IS NOT TRUE
       AND p.action IS NOT NULL
       AND p.return_id IS NOT NULL
       AND p.return_line_item_id IS NOT NULL
       ${values.order ? sql`AND p.order_id = ${values.order}` : sql``}
       AND NOT EXISTS (
             SELECT 1 FROM submission_lines sl
               JOIN return_submissions s ON s.id = sl.submission_id
              WHERE sl.productsorder_id = p.id
                AND s.state = 'accepted'
                AND sl.return_line_item_id = p.return_line_item_id)
       AND NOT EXISTS (
             SELECT 1 FROM settlement_operations o
               JOIN return_submissions s ON s.id = o.submission_id AND s.state = 'reconciled'
              WHERE o.state <> 'rejected'
                AND p.id = ANY(o.members))
     ORDER BY p.order_id, p.id`);
  const ids: number[] = (population?.rows ?? population ?? []).map((r: any) => Number(r.id));
  if (ids.length === 0) {
    console.error("No confirmed row is waiting for legacy admission. Nothing to compare.");
    return;
  }

  const rows = await db.select().from(productsOrder).where(inArray(productsOrder.id, ids));
  const orderIds = Array.from(new Set(rows.map((r) => String(r.orderId))));
  const orderRows = await db.select().from(orders).where(inArray(orders.id, orderIds));
  const allRows = await db.select().from(productsOrder).where(inArray(productsOrder.orderId, orderIds));

  // Reads, once each: the fee table, the ACTIVE offer list (the old code's
  // only source), and every row's exact variants (V2's).
  const feeTable = await readFeeTable();
  const catalogue = await getProducts();
  const facts = await readVariantFacts(factIdsFor(rows as any));

  // Admission's grouping: one Shopify return, one tender.
  const baskets = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = `${r.orderId}|${r.return_id}|${r.credit === true ? "credit" : "refund"}`;
    baskets.set(key, [...(baskets.get(key) ?? []), r]);
  }

  const header = [
    "order_id", "order_number", "return_id", "productsorder_ids", "tender", "differs", "v2_held",
    "old_grams", "v2_grams", "old_return_leg", "v2_return_leg", "old_outbound_leg", "v2_outbound_leg",
    "old_fee", "v2_fee", "old_net", "v2_net", "old_payout", "v2_payout", "old_stripe", "v2_stripe",
    "old_lines", "v2_lines", "old_bases",
  ];
  const out: string[] = [header.join(",")];
  let differing = 0;
  let held = 0;
  for (const [key, basket] of Array.from(baskets)) {
    const [orderId, returnId, tender] = key.split("|");
    const order = orderRows.find((o) => String(o.id) === orderId);
    if (!order) {
      out.push([orderId, "", returnId, basket.map((r) => r.id).join(" "), tender, "true", "no-order"].map(csvCell).join(","));
      held += 1;
      continue;
    }
    const all = allRows.filter((r) => String(r.orderId) === orderId);
    const c = compareLegacyBasket({
      order: order as any,
      basket: basket as any,
      all: all as any,
      catalogue,
      facts,
      feeTable,
      tender: tender as "refund" | "credit",
    });
    if (c.differs) differing += 1;
    if (!c.current.ok) held += 1;
    const v2 = c.current.ok ? c.current.terms : null;
    const lines = (t: { lines: Array<{ id: number; returnedCents: number; replacementCents: number }> } | null) =>
      t ? t.lines.map((l) => `${l.id}:${l.returnedCents}/${l.replacementCents}`).join(" ") : "";
    out.push(
      [
        orderId, order.orderNumber, returnId, basket.map((r) => r.id).join(" "), tender, c.differs,
        c.current.ok ? "" : c.current.held,
        c.old.grams, v2?.grams, c.old.returnLegCents, v2?.returnLegCents, c.old.outboundLegCents, v2?.outboundLegCents,
        c.old.chargedFeeCents, v2?.chargedFeeCents, c.old.netCents, v2?.netCents, c.old.owedCents, v2?.owedCents,
        c.old.stripeChargeCents, v2?.stripeChargeCents, lines(c.old), lines(v2),
        Object.entries(c.old.bases).map(([id, b]) => `${id}:${b}`).join(" "),
      ]
        .map(csvCell)
        .join(",")
    );
  }

  const csv = out.join("\n") + "\n";
  if (values.out) writeFileSync(values.out, csv);
  else process.stdout.write(csv);
  console.error(
    `${baskets.size} legacy baskets (${ids.length} rows): ${differing} differ under V2, ${held} held by V2. ` +
      `All ${baskets.size} go to D4. Nothing was written.`
  );
}

main().catch((error) => {
  console.error(describeErrorWithStack(error));
  process.exit(1);
});
