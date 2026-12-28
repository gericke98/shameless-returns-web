/**
 * F4 cutover B6 — print THE cutover runbook (lib/cutover/runbook.ts), checked
 * against drizzle/ on disk first. Read-only; touches no database.
 *
 *   npx tsx --tsconfig tsconfig.scripts.json scripts/f4-cutover-runbook.ts
 */
import { readdirSync } from "node:fs";
import { CUTOVER_RUNBOOK, runbookProblems } from "@/lib/cutover/runbook";

const problems = runbookProblems(readdirSync("drizzle").filter((f) => f.endsWith(".sql")));
if (problems.length) {
  for (const p of problems) console.error(`RUNBOOK INCONSISTENT: ${p}`);
  process.exit(1);
}
CUTOVER_RUNBOOK.forEach((s, i) => {
  const n = String(i + 1).padStart(2, " ");
  if (s.kind === "migration") {
    console.log(`${n}. MIGRATION drizzle/${s.file}\n      psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/${s.file}\n      checks: ${s.checks}\n      aborts: ${s.aborts}`);
  } else {
    console.log(`${n}. ${s.id} [${s.sha}]${s.before ? ` (before ${s.before})` : ""}\n      runs:   ${s.runs}\n      checks: ${s.checks}\n      aborts: ${s.aborts}`);
  }
});
