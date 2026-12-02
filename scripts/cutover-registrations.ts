/**
 * F4-4a §6 — the cutover to parcel registrations (lib/parcels/cutover.ts).
 * Run INSIDE the pause, after 0018 and before 0019.
 *
 *   dry run (default)  reads the census, Shopify `order.returns` (all pages)
 *                      and Amphora (by name, then each by id), and checks the
 *                      postconditions. Writes NOTHING.
 *   --write            stores the evidence (write-once), records every parcel
 *                      decision with no registration yet (decisions come from
 *                      `registration-ops decide`; nothing links without one),
 *                      snapshots each order (snapshot, notification history,
 *                      legacy SELF tracking), binds open shortfalls by their
 *                      stored Amphora id, then checks the postconditions.
 *                      Idempotent: a second run writes nothing new.
 *   --residual <csv>   reconcile-legacy's `<out>.residual.csv`: postcondition
 *                      (i) checks each listed row now has an approval or a
 *                      `no-payment-decided` disposition.
 *
 * Exit 1 when any postcondition (a–i) returns a row; each is printed.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/cutover-registrations.ts \
 *     [--write] [--order <orders.id>] [--residual <file.csv>]
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: {
      write: { type: "boolean", default: false },
      order: { type: "string" },
      residual: { type: "string" },
    },
  });
  const { runCutover, POSTCONDITIONS } = await import("@/lib/parcels/cutover");
  const { cutoverProviders } = await import("@/lib/parcels/providers");
  const { systemTarget } = await import("@/lib/server/identity");
  const residual = values.residual
    ? readFileSync(values.residual, "utf8")
        .split(/\r?\n/)
        .slice(1)
        .filter((l) => l.trim() !== "")
        .map((l) => Number(l.split(",")[0]))
    : [];
  const report = await runCutover(systemTarget("cutover-registrations"), cutoverProviders, {
    write: values.write ?? false,
    order: values.order,
    residual,
  });
  console.log(`${values.write ? "WRITE" : "DRY RUN"}: ${report.orders} orders, ${report.evidenceRead} evidence items read, ${report.evidenceWritten} stored`);
  for (const d of report.decisions) console.log(`decision ${d.decisionId}: ${d.outcome}`);
  console.log(`shortfalls bound: ${report.shortfalls.bound}; unmatched: ${report.shortfalls.unmatched.join(", ") || "none"}`);
  for (const [key, rows] of Object.entries(report.postconditions)) {
    console.log(`(${key}) ${POSTCONDITIONS[key].what}: ${rows.length}`);
    for (const row of rows.slice(0, 50)) console.log(`    ${JSON.stringify(row)}`);
  }
  if (!report.ok) {
    console.error("POSTCONDITIONS FAIL — fix each item with its registration-ops command and run again.");
    process.exit(1);
  }
  console.log("all postconditions hold");
}

main().catch((error) => {
  console.error(describeErrorWithStack(error));
  process.exit(1);
});
