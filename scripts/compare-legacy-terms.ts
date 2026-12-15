/**
 * Rev 3 R7 / rev 3.1 #5 — READ-ONLY, before the deploy: the D4 census.
 *
 * Legacy admission (lib/settlement/legacy.ts `submissionForRow`) values a
 * confirmed row that has no submission at the moment settlement reaches it,
 * so V2 can change that basket's terms after the deploy. This lists, through
 * admission's OWN population, grouping and eligibility contract
 * (lib/settlement/legacyCensus.ts):
 *   - kind=basket: every basket admission would value, its terms under the
 *     OLD code and under V2 side by side (weight, both fee legs, tender,
 *     payout, each line's returned and replacement cents), and — when V2
 *     holds it — the hold and EVERY failing line;
 *   - kind=exception: every row admission would hold before valuing it
 *     (no return identity, mixed tender, a foreign return, …), with that
 *     hold and the rows' productsorder ids.
 *
 * It never writes: no database write, no Shopify mutation, no alert. D4
 * (Santi) decides what happens to EVERY row listed, including baskets whose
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

  const { readFeeTable } = await import("@/db/fees");
  const { getProducts, readVariantFacts } = await import("@/db/queries");
  const { legacyCensus } = await import("@/lib/settlement/legacyCensus");

  const census = await legacyCensus(
    { feeTable: readFeeTable, variantFacts: readVariantFacts, catalogue: getProducts },
    { orderId: values.order }
  );

  const header = [
    "kind", "order_id", "order_number", "return_id", "productsorder_ids", "tender", "differs", "held", "failures",
    "old_grams", "v2_grams", "old_return_leg", "v2_return_leg", "old_outbound_leg", "v2_outbound_leg",
    "old_fee", "v2_fee", "old_net", "v2_net", "old_payout", "v2_payout", "old_stripe", "v2_stripe",
    "old_lines", "v2_lines", "old_bases",
  ];
  const out: string[] = [header.join(",")];
  const lines = (t: { lines: Array<{ id: number; returnedCents: number; replacementCents: number }> } | null) =>
    t ? t.lines.map((l) => `${l.id}:${l.returnedCents}/${l.replacementCents}`).join(" ") : "";
  let differing = 0;
  let held = 0;
  for (const b of census.baskets) {
    const c = b.comparison;
    if (c.differs) differing += 1;
    if (!c.current.ok) held += 1;
    const v2 = c.current.ok ? c.current.terms : null;
    out.push(
      [
        "basket", b.orderId, b.orderNumber, b.returnId, b.productsorderIds.join(" "), b.tender, c.differs,
        c.current.ok ? "" : c.current.held, c.current.ok ? "" : c.current.failures.join(" "),
        c.old.grams, v2?.grams, c.old.returnLegCents, v2?.returnLegCents, c.old.outboundLegCents, v2?.outboundLegCents,
        c.old.chargedFeeCents, v2?.chargedFeeCents, c.old.netCents, v2?.netCents, c.old.owedCents, v2?.owedCents,
        c.old.stripeChargeCents, v2?.stripeChargeCents, lines(c.old), lines(v2),
        Object.entries(c.old.bases).map(([id, basis]) => `${id}:${basis}`).join(" "),
      ]
        .map(csvCell)
        .join(",")
    );
  }
  for (const e of census.exceptions) {
    out.push(["exception", e.orderId, "", e.returnId, e.productsorderIds.join(" "), "", "", e.held].map(csvCell).join(","));
  }

  const csv = out.join("\n") + "\n";
  if (values.out) writeFileSync(values.out, csv);
  else process.stdout.write(csv);
  console.error(
    `${census.baskets.length} legacy baskets (${differing} differ under V2, ${held} held by V2) and ` +
      `${census.exceptions.length} exceptions admission would hold. All go to D4. Nothing was written.`
  );
}

main().catch((error) => {
  console.error(describeErrorWithStack(error));
  process.exit(1);
});
