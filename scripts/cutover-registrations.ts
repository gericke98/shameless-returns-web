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
 *                     stock backfill. Read-only: every postcondition a–l.
 *
 * Exit 1 when any of the phase's postconditions returns a row; each is
 * printed. The ops items are printed for a person and never block; nothing is
 * sent to a customer. Idempotent: a second --write writes nothing new.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/cutover-registrations.ts \
 *     --phase import|payments|final [--write] [--order <orders.id>]
 */
import "dotenv/config";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { runCutoverRegistrations } = await import("@/lib/parcels/cutoverRegistrationsCli");
  const { cutoverProviders } = await import("@/lib/parcels/providers");
  const { systemTarget } = await import("@/lib/server/identity");
  const run = await runCutoverRegistrations(process.argv.slice(2), systemTarget("cutover-registrations"), cutoverProviders);
  for (const line of run.lines) console.log(line);
  for (const line of run.errors) console.error(line);
  process.exit(run.exitCode);
}

main().catch((error) => {
  console.error(describeErrorWithStack(error));
  process.exit(1);
});
