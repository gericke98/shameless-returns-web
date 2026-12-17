/**
 * Exchange reservation plan R2-6 — the cutover backfill of Amphora stock holds
 * (lib/stockHolds/backfill.ts). Run INSIDE the cutover pause, after 0029.
 * Dry run by default (reads Shopify SKUs and Amphora's stock, writes nothing);
 * --write to record the holds. Lifecycle recovery's unplanned phase then sends
 * the reserves (within its next pass).
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/backfill-stock-holds.ts [--write]
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({ options: { write: { type: "boolean", default: false } } });
  const { planBackfill, renderBackfillRefusal, writeBackfill } = await import("@/lib/stockHolds/backfill");
  // Its write capability per order, minted here (F1 spec §11): the operator running it.
  const { systemTarget } = await import("@/lib/server/identity");
  const plan = await planBackfill();
  if (!plan.ok) {
    console.log(`NOT planned: ${renderBackfillRefusal(plan.refusal)} — nothing written`);
    process.exitCode = 1;
    return;
  }
  for (const d of plan.decisions) {
    const at = `order ${d.line.orderId} submission ${d.line.submissionId} row ${d.line.productsorderId} × ${d.line.units}`;
    if (d.verdict === "hold") console.log(`HOLD   ${d.sku}  ${at}`);
    else if (d.verdict === "short") console.log(`SHORT  ${d.sku}  ${at} (${d.available} left)`);
    else console.log(`NO-SKU ${d.line.newVariantId}  ${at}`);
  }
  console.log(`${plan.decisions.length} open exchange line(s) with no hold.`);
  if (!values.write) {
    console.log("DRY: nothing written. Pass --write.");
    return;
  }
  const out = await writeBackfill((orderId) => systemTarget(orderId, "backfill-stock-holds"), plan.decisions);
  console.log(`held ${out.held.length}, short ${out.short.length} (released, alerted), no SKU ${out.noSku.length} (alerted)`);
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
