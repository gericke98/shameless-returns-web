/**
 * F4 cutover B6 — the ACTIVATION INVENTORY (plan 2026-12-16 R2-5, Rev 3 D4-A;
 * lib/cutover/activation.ts). READ-ONLY: nothing is written, sent or started.
 *
 *   draft a cutover record (every executable item of every cron, by id):
 *     npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/f4-activation-inventory.ts \
 *       --draft <cutover-record.json>
 *   A person reviews every population: an item that must NOT run on resume is
 *   given its native disposition (its own verb) and removed from the record;
 *   each remaining population gets its `why`; the record gets `signedBy` and
 *   `evidence`.
 *   gate (after the last authorized writer, and again immediately before resume):
 *     ... scripts/f4-activation-inventory.ts --expected <cutover-record.json> [--json <inventory.json>]
 *
 * Exit 0 only when every population was read completely and every executable
 * item is named in the signed record; 2 when blocked; 1 on an error.
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({ options: { draft: { type: "string" }, expected: { type: "string" }, json: { type: "string" } } });
  if (!!values.draft === !!values.expected) throw new Error("name exactly one of --draft <file> or --expected <file>");
  const { takeInventory, draftRecord, parseCutoverRecord, judgeActivation, renderActivation } = await import("@/lib/cutover/activation");
  const inventory = await takeInventory();
  if (values.json) writeFileSync(values.json, JSON.stringify(inventory, null, 2));
  if (values.draft) {
    writeFileSync(values.draft, JSON.stringify(draftRecord(inventory), null, 2));
    console.log(renderActivation(inventory, null));
    console.log(`\nDraft written to ${values.draft}: review it, give every item that must not run its native disposition, fill each why, sign it.`);
    process.exitCode = inventory.populations.every((p) => p.complete) ? 0 : 2;
    return;
  }
  const parsed = parseCutoverRecord(JSON.parse(readFileSync(String(values.expected), "utf8")));
  if (!parsed.ok) {
    console.log(`NOT a signed cutover record: ${parsed.problems.join("; ")}`);
    process.exitCode = 2;
    return;
  }
  const verdict = judgeActivation(inventory, parsed.record);
  console.log(renderActivation(inventory, verdict));
  process.exitCode = verdict.pass ? 0 : 2;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
