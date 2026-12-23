/**
 * F4 cutover — runbook step `verify-0016b` (lib/cutover/preflight.ts).
 * READ-ONLY, inside the pause, before main's stray command and drizzle/0017.
 * It proves the MERGED main baseline F4 starts from: drizzle/0016b and
 * drizzle/0016c (pickup-point notices), each from the catalog, plus the
 * rows 0016b and 0030 constrain and F4's 0018 never applied.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/f4-verify-preflight.ts [--json <report.json>]
 *
 * Exit 0 only when every check passes; 2 when blocked.
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({ options: { json: { type: "string" } } });
  const { preflight, renderPreflight } = await import("@/lib/cutover/preflight");
  const report = await preflight();
  console.log(renderPreflight(report));
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2));
  process.exitCode = report.pass ? 0 : 2;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
