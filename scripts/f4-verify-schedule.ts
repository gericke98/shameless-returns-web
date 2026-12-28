/**
 * F4 cutover — runbook step `verify-activation`, the scheduled routes
 * (lib/cutover/schedule.ts). Read-only, after `next build` of the cutover sha:
 * vercel.json's crons, the build's cron route handlers (manifest entries Next
 * classifies as route handlers under /api/cron/) and the activation
 * inventory's crons must be one set, compared both ways. No count is assumed.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/f4-verify-schedule.ts [--manifest .next/app-path-routes-manifest.json]
 *
 * Exit 0 only when the three agree; 2 when they do not; 1 when a source cannot be read.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({ options: { manifest: { type: "string", default: ".next/app-path-routes-manifest.json" } } });
  const { builtCronHandlers, scheduledPaths, scheduleProblems } = await import("@/lib/cutover/schedule");
  const { POPULATIONS } = await import("@/lib/cutover/activation");
  const scheduled = scheduledPaths(JSON.parse(readFileSync("vercel.json", "utf8")));
  const built = builtCronHandlers(JSON.parse(readFileSync(values.manifest!, "utf8")));
  const inventoried = Array.from(new Set(POPULATIONS.map((p) => p.cron)));
  const problems = scheduleProblems({ scheduled, built, inventoried });
  console.log(`scheduled routes: ${problems.length === 0 ? "AGREE" : "BLOCKED"} (${scheduled.length} scheduled in vercel.json, ${built.length} cron handlers built)`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = problems.length === 0 ? 0 : 2;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
