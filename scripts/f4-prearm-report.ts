/**
 * F4 cutover R2-9 / D9-A — the PRE-ARM REPORT, per submission. READ-ONLY:
 * nothing is written, sent, enqueued or started (lib/cutover/prearm.ts runs
 * the auto-approve decision in manual-dry mode, with read capabilities only).
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/f4-prearm-report.ts \
 *     --config <activation-config.json> --protected <path to the protected list JSON> [--json <path to write the full report>]
 *
 * R1-A11: the forecast is made under the RECORDED activation configuration
 * (lib/cutover/activationConfig.ts: every knob set, cap 5) — never under the
 * environment this CLI happens to inherit. The report names it, and
 * scripts/f4-verify-config.ts checks the deployment against the same record.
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
  const { values } = parseArgs({ options: { config: { type: "string" }, protected: { type: "string" }, json: { type: "string" } } });
  const { prearmReport, renderPrearm } = await import("@/lib/cutover/prearm");
  const { parseProtectedList } = await import("@/lib/server/protectedSubmissions");
  const { readActivationConfig } = await import("@/lib/cutover/activationConfig");
  const { Budget } = await import("@/lib/budget");
  const { LISTING_BUDGET_MS } = await import("@/lib/server/amphoraListing");

  if (!values.config) throw new Error("--config <activation-config.json> is required: the forecast is made under the recorded activation configuration");
  const knobs = readActivationConfig(JSON.parse(readFileSync(values.config, "utf8")));
  if (!knobs.ok) throw new Error(`the activation record is refused:\n  ${knobs.problems.join("\n  ")}`);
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
