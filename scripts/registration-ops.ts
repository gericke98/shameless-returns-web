/**
 * F4-4a §6 table — the one audited command per cutover refusal class
 * (lib/parcels/ops.ts). Dry run by default; --write to apply. Every command
 * names who ran it (--by) and, where it decides something, its --evidence.
 *
 *   sheet                 --stage decide|bind --out <file.csv> [--order <id>]
 *                         decide: after 0018 (no payment columns); bind: after 0023
 *                         (each submission's recorded payment, and suggestions apart)
 *   decide                --file <edited sheet.csv> --by <name>
 *                         one decision per sheet parcel; NOTHING is recorded here
 *                         (F4 cutover B6, D1-A). In the pause the import phase
 *                         records them (cutover-registrations --phase import --write).
 *   record                [--order <id>] --write — AFTER the cutover only: every pending
 *                         decision through the live writer (language + stock holds)
 *   bind                  --file <edited sheet.csv> --by <name> — AFTER drizzle/0023:
 *                         the `notification` confirmation (Q4) and each `payment` — a
 *                         PaymentIntent or `free` — on a `submission` row (Q1/F4). Run
 *                         `sheet` again once the parcels are recorded: it then lists one
 *                         row per legacy submission, by id
 *   link                  --registration <id> --submission <id> --return <gid> --by --evidence
 *   dispose               --decision <file.json> — Rev 7.1 changes 3 + 4 (Q7): one or more
 *                         REVIEWED decisions (lib/parcels/dispositions.ts): a row, a
 *                         Shopify return, an Amphora record, a label or a mapped
 *                         notification; each with its own decision_id (replay: the same
 *                         id and decision is "already recorded"; anything else refuses).
 *                         A file holds only independent decisions; dependent ones (the
 *                         same target, a carried return, a duplicate's twin) go in
 *                         separate files, each run dry then --write before the next
 *   allocate              --registration <id> --sku <sku> --rows <po,po>  (each row's whole quantity) --by --evidence
 *   awaiting-registration --registration <id> --by
 *   release-stale         --submission <id> --by
 *   release-failed        --submission <id> --by --evidence   (failed → cancelled; money stays a human decision)
 *   release-number        --order <id> --attempt <id> --by --evidence   (Q6: free a verified tracking number)
 *   resolve-shortfall     --shortfall <id> --by --evidence
 *   bind-shortfall        --shortfall <id> --registration <id> --by
 *   reissue               --registration <id> [--label <id>] [--locator <x> --carrier <x>] --by --evidence
 *   cancel                --registration <id> --by
 *   resolve-cancel        --command <id> --confirmed|--rejected --by --evidence   (an unknown Amphora cancel)
 *   resolve-investigation --investigation <id> --resolution settled|disposition:<id>|transferred:<id> --by --evidence
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/registration-ops.ts <command> ... [--write]
 */
import "dotenv/config";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { runRegistrationOps } = await import("@/lib/parcels/registrationOpsCli");
  const { systemTarget } = await import("@/lib/server/identity");
  const run = await runRegistrationOps(process.argv.slice(2), systemTarget);
  for (const line of run.lines) console.log(line);
  for (const line of run.errors) console.error(line);
  process.exitCode = run.exitCode;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((error) => {
    console.error(describeErrorWithStack(error));
    process.exit(1);
  });
