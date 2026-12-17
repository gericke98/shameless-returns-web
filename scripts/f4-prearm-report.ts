/**
 * F4 cutover R2-9 / D9-A — the PRE-ARM REPORT, per submission. READ-ONLY:
 * nothing is written, sent, enqueued or started (lib/cutover/prearm.ts runs
 * the auto-approve decision in manual-dry mode, with read capabilities only).
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/f4-prearm-report.ts \
 *     --protected <path to the protected list JSON> [--json <path to write the full report>]
 *
 * The protected list: [{ "submissionId": "<uuid>", "expectedHoldId": "<uuid>" }, ...] — every
 * submission settled by hand since 2026-11-25T17:39:24Z. Without it the roster gate cannot pass.
 *
 * Exit 0 only when every source is COMPLETE (and the roster passes); 2 when INCOMPLETE.
 * It runs before arming, against the environment's DATABASE_URL — Santi's go for production.
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({ options: { protected: { type: "string" }, json: { type: "string" } } });
  const { prearmReport, renderPrearm } = await import("@/lib/cutover/prearm");
  const { parseProtectedList } = await import("@/lib/server/protectedSubmissions");
  const { autoApproveConfig } = await import("@/lib/server/autoApproveConfig");
  const { Budget } = await import("@/lib/budget");
  const { LISTING_BUDGET_MS } = await import("@/lib/server/amphoraListing");

  const knobs = autoApproveConfig();
  if (!knobs.ok) throw new Error(`invalid auto-approve configuration: ${knobs.invalid.map((k) => `${k.name}=${k.value}`).join(", ")}`);
  const protectedList = values.protected ? parseProtectedList(JSON.parse(readFileSync(values.protected, "utf8"))) : null;
  // A CLI read's budget (plan 2026-12-14 R4), for the run's reads and every prepare.
  const report = await prearmReport({ budget: Budget.of(LISTING_BUDGET_MS * 4), config: knobs.config, protectedList });
  console.log(renderPrearm(report));
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2));
  process.exitCode = report.status === "COMPLETE" ? 0 : 2;
}

main().catch((error) => {
  console.error(describeErrorWithStack(error));
  process.exitCode = 1;
});
