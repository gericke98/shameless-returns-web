/**
 * F4-4a §6 — the cutover to parcel registrations (lib/parcels/cutover.ts).
 * Run INSIDE the pause, after 0018 and before 0019.
 *
 *   dry run (default)  reads the census, Shopify `order.returns` (all pages)
 *                      and Amphora (by name, then each by id), and each order's
 *                      frozen PaymentIntent at Stripe (by id), and checks the
 *                      postconditions. Writes NOTHING.
 *   --write            stores the evidence (write-once), records every parcel
 *                      decision with no registration yet (decisions come from
 *                      `registration-ops decide`; nothing links without one),
 *                      snapshots each order (snapshot, notification history,
 *                      legacy SELF tracking), binds open shortfalls by their
 *                      stored Amphora id, then checks the postconditions.
 *                      Idempotent: a second run writes nothing new.
 *   Postcondition (i) reads the residual census the database holds
 *   (`reconcile-legacy --population residual-census --write`), never a file.
 *
 * Exit 1 when any postcondition (a–j) returns a row; each is printed. The ops
 * items (unbound Stripe payments, unmapped / unbound notification history,
 * legacy SELF returns awaiting tracking — A3) are printed for a person and
 * never block; nothing is sent to a customer.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/cutover-registrations.ts \
 *     [--write] [--order <orders.id>]
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: {
      write: { type: "boolean", default: false },
      order: { type: "string" },
    },
  });
  const { runCutover, POSTCONDITIONS } = await import("@/lib/parcels/cutover");
  const { cutoverProviders } = await import("@/lib/parcels/providers");
  const { systemTarget } = await import("@/lib/server/identity");
  const report = await runCutover(systemTarget("cutover-registrations"), cutoverProviders, {
    write: values.write ?? false,
    order: values.order,
  });
  console.log(`${values.write ? "WRITE" : "DRY RUN"}: ${report.orders} orders, ${report.evidenceRead} evidence items read, ${report.evidenceWritten} stored`);
  for (const d of report.decisions) console.log(`decision ${d.decisionId}: ${d.outcome}`);
  console.log(`shortfalls bound: ${report.shortfalls.bound}; unmatched: ${report.shortfalls.unmatched.join(", ") || "none"}`);
  for (const [key, rows] of Object.entries(report.postconditions)) {
    console.log(`(${key}) ${POSTCONDITIONS[key].what}: ${rows.length}`);
    for (const row of rows.slice(0, 50)) console.log(`    ${JSON.stringify(row)}`);
  }
  for (const [key, rows] of Object.entries(report.opsItems)) {
    console.log(`ops item ${key}: ${rows.length}`);
    for (const row of rows) console.log(`    ${JSON.stringify(row)}`);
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
