/**
 * F4-4a §6 — the cutover to parcel registrations (lib/parcels/cutover.ts),
 * split by schema boundary (F4 cutover B6, plan 2026-12-16 R2-1 / D1-A; the
 * whole order is lib/cutover/runbook.ts, printed by scripts/f4-cutover-runbook.ts).
 *
 *   --phase import    AFTER 0018, BEFORE 0019 (Rev 5). Reads the census,
 *                     Amphora for the whole census (by name in batches of 50,
 *                     then each by id, owned by order_id) and Shopify
 *                     `order.returns` per order. Dry run (default): reports
 *                     what --write would capture. --write CAPTURES each order
 *                     not yet captured — its evidence, snapshot and
 *                     notification history in ONE transaction, published only
 *                     over a complete, consistent membership. It records NO
 *                     decision. A captured order is compared, never rewritten.
 *   --phase record    AFTER the decisions (`registration-ops decide`), BEFORE
 *                     0019. Refuses while any census order is uncaptured.
 *                     --write records every pending parcel decision through
 *                     the HISTORICAL IMPORT writer from the captured evidence
 *                     (no language, no stock hold), the legacy SELF attempts,
 *                     binds open shortfalls by their stored Amphora id; then
 *                     checks b–h. Exit 0 → `--phase verify`.
 *   --phase verify    AFTER record, BEFORE 0019. Read-only cutoff check: the
 *                     captured population against the census now, both ways,
 *                     and every captured order re-read for drift. Exit 0 →
 *                     apply 0019.
 *   --phase payments  AFTER 0023. Reads each census order's frozen
 *                     PaymentIntent at Stripe by id; --write stores it. Then
 *                     `registration-ops bind --file <sheet>` binds each
 *                     `payment` and `notification`; re-run until j, k hold.
 *   --phase carriers  AFTER import, BEFORE the decisions (F-R4-1). Reads
 *                     Correos for every captured label and CORREOS Amphora
 *                     record (stored as read, outcome unknown) and stores the
 *                     people's observations (--observations <file>); a
 *                     physical disposition cites one by id. Re-run just
 *                     before verify (carrier drift).
 *   --phase declined  AFTER import, BEFORE the decisions (S3 / Q10).
 *                     Read-only: --list <tsv> --sha256 <hex> (the reviewed
 *                     list, pinned in lib/cutover/runbook.ts DECLINED_LIST);
 *                     every listed return read live by id must be DECLINED on
 *                     its order and agree with the census and capture.
 *   --phase declined-cutoff  the same, inside evidence-drift (after
 *                     import-record): each captured listed return must also
 *                     be disposed declined-request.
 *   --phase final     AFTER every migration, the residual decisions and the
 *                     stock backfill. Read-only: every postcondition a–n.
 *
 * Exit 1 when any of the phase's postconditions returns a row; each is
 * printed. The ops items are printed for a person and never block; nothing is
 * sent to a customer. Idempotent: a second --write writes nothing new.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/cutover-registrations.ts \
 *     --phase import|carriers|declined|declined-cutoff|record|verify|payments|final [--write] [--order <orders.id>] [--json <file>]
 *     [--observations <file>] [--list <tsv> --sha256 <hex>]
 */
import "dotenv/config";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { runCutoverScript } = await import("@/lib/parcels/cutoverRegistrationsCli");
  const { cutoverProviders } = await import("@/lib/parcels/providers");
  const { readCorreosEvidence } = await import("@/lib/server/shipping");
  const { systemTarget } = await import("@/lib/server/identity");
  const { readReturnFacts } = await import("@/lib/settlement/facts");
  const run = await runCutoverScript(process.argv.slice(2), systemTarget("cutover-registrations"), {
    ...cutoverProviders,
    readCorreos: readCorreosEvidence,
    // S3 / Q10: a listed return read by its own id (status and order).
    returnById: async (gid: string) => {
      const read = await readReturnFacts(gid);
      if (!read.ok) return read;
      return { ok: true as const, value: read.value ? { returnGid: read.value.returnGid, orderGid: read.value.orderGid, status: read.value.status } : null };
    },
  });
  for (const line of run.lines) console.log(line);
  for (const line of run.errors) console.error(line);
  process.exit(run.exitCode);
}

main().catch((error) => {
  console.error(describeErrorWithStack(error));
  process.exit(1);
});
