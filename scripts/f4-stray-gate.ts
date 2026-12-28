/**
 * F4 cutover B6 — the STRAY GATE before drizzle/0017 (plan 2026-12-16 M11,
 * R2-11, Rev 3 D10-A; lib/cutover/strayGate.ts). READ-ONLY, against the
 * database as main left it (schema through 0016a), AFTER main's own
 * cancel-stray-submission.ts (at the cutover sha) has run inside the pause.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/f4-stray-gate.ts \
 *     --dispositions <stray-record.json> [--json <report.json>]
 *
 * The record: { "signedBy": "...", "evidence": "...", "dispositions": [
 *   { "submissionId": "<uuid>", "decision": "<what happens to it>", "by": "<name>", "evidence": "<why>" } ] }
 * — one per census row main's command did not cancel (every lane, not only SELF).
 *
 * Exit 0 only when every census row has a disposition, every hand-cancel is
 * audited, and 0017's two duplicate checks are empty; 2 when blocked.
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({ options: { dispositions: { type: "string" }, json: { type: "string" } } });
  if (!values.dispositions) throw new Error("--dispositions <stray-record.json> is required (an empty dispositions list when nothing remains)");
  const { parseStrayRecord, strayGate, renderStrayGate } = await import("@/lib/cutover/strayGate");
  const parsed = parseStrayRecord(JSON.parse(readFileSync(values.dispositions, "utf8")));
  if (!parsed.ok) {
    console.log(`NOT a signed stray record: ${parsed.problems.join("; ")}`);
    process.exitCode = 2;
    return;
  }
  const report = await strayGate(parsed.record);
  console.log(renderStrayGate(report));
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2));
  process.exitCode = report.pass ? 0 : 2;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
