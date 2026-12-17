/**
 * F4-4a §6 — the cutover to parcel registrations (lib/parcels/cutover.ts),
 * split by schema boundary (F4 cutover B6, plan 2026-12-16 R2-1 / D1-A; the
 * whole order is lib/cutover/runbook.ts, printed by scripts/f4-cutover-runbook.ts).
 *
 *   --phase import    AFTER 0018, BEFORE 0019. Dry run (default) reads the
 *                     census, Shopify `order.returns` (all pages) and Amphora
 *                     (by name, then each by id) and checks b–h. --write
 *                     stores the evidence (write-once), snapshots each order
 *                     (snapshot, notification history, legacy SELF tracking),
 *                     records every pending parcel decision through the
 *                     HISTORICAL IMPORT writer (no language: 0030's census;
 *                     no stock hold: the backfill after 0029), binds open
 *                     shortfalls by their stored Amphora id, then checks b–h.
 *                     Exit 0 → apply 0019.
 *   --phase payments  AFTER 0023. Reads each census order's frozen
 *                     PaymentIntent at Stripe by id; --write stores it. Then
 *                     `registration-ops bind --file <sheet>` binds each
 *                     `payment` and `notification`; re-run until j, k hold.
 *   --phase final     AFTER every migration, the residual decisions and the
 *                     stock backfill. Read-only: every postcondition a–k.
 *
 * Exit 1 when any of the phase's postconditions returns a row; each is
 * printed. The ops items are printed for a person and never block; nothing is
 * sent to a customer. Idempotent: a second --write writes nothing new.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/cutover-registrations.ts \
 *     --phase import|payments|final [--write] [--order <orders.id>]
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: {
      phase: { type: "string" },
      write: { type: "boolean", default: false },
      order: { type: "string" },
    },
  });
  const cutover = await import("@/lib/parcels/cutover");
  const { cutoverProviders } = await import("@/lib/parcels/providers");
  const { systemTarget } = await import("@/lib/server/identity");
  const job = systemTarget("cutover-registrations");
  const opts = { write: values.write ?? false, order: values.order };
  const report =
    values.phase === "import"
      ? await cutover.runRegistrationImport(job, cutoverProviders, opts)
      : values.phase === "payments"
        ? await cutover.runPaymentEvidence(job, cutoverProviders, opts)
        : values.phase === "final" && !values.write
          ? await cutover.checkFinal()
          : null;
  if (!report) throw new Error("--phase import|payments|final is required (final is read-only)");
  console.log(`${report.phase.toUpperCase()} ${values.write ? "WRITE" : "DRY RUN"}: ${report.orders} orders, ${report.evidenceRead} evidence items read, ${report.evidenceWritten} stored`);
  for (const d of report.decisions) console.log(`decision ${d.decisionId}: ${d.outcome}`);
  if (report.shortfalls) console.log(`shortfalls bound: ${report.shortfalls.bound}; unmatched: ${report.shortfalls.unmatched.join(", ") || "none"}`);
  for (const [key, rows] of Object.entries(report.postconditions)) {
    console.log(`(${key}) ${cutover.POSTCONDITIONS[key].what}: ${rows.length}`);
    for (const row of rows.slice(0, 50)) console.log(`    ${JSON.stringify(row)}`);
  }
  for (const [key, rows] of Object.entries(report.opsItems)) {
    console.log(`ops item ${key}: ${rows.length}`);
    for (const row of rows) console.log(`    ${JSON.stringify(row)}`);
  }
  if (!report.ok) {
    console.error(`POSTCONDITIONS FAIL (${report.phase}) — fix each item with its registration-ops command and run again.`);
    process.exit(1);
  }
  console.log(`all ${report.phase} postconditions hold`);
}

main().catch((error) => {
  console.error(describeErrorWithStack(error));
  process.exit(1);
});
