/**
 * R1-A11 (plan 2026-12-16 R2-13, M14) — verify-activation's configuration
 * check, READ-ONLY: the deployed environment and the signed pre-arm report
 * against ONE activation record (lib/cutover/activationConfig.ts).
 *
 *   vercel env pull --environment=production <scratch>/prod.env   (config-type variables)
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/f4-verify-config.ts \
 *     --config <activation-config.json> --env <scratch>/prod.env --report <prearm.json>
 *
 * Exit 0 only when the record is valid (every knob set, cap 5), the deployed
 * environment resolves to it with every knob set, and the report was
 * generated under it. Anything else exits 1 and names what differs.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parse } from "dotenv";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({ options: { config: { type: "string" }, env: { type: "string" }, report: { type: "string" } } });
  if (!values.config || !values.env || !values.report) throw new Error("usage: --config <activation-config.json> --env <pulled env file> --report <prearm.json>");
  const { readActivationConfig, activationProblems } = await import("@/lib/cutover/activationConfig");
  const record = readActivationConfig(JSON.parse(readFileSync(values.config, "utf8")));
  if (!record.ok) {
    console.log(`REFUSED: the activation record:\n  ${record.problems.join("\n  ")}`);
    process.exitCode = 1;
    return;
  }
  const deployed = parse(readFileSync(values.env, "utf8"));
  const report = JSON.parse(readFileSync(values.report, "utf8"));
  const problems = activationProblems(record.config, deployed, report);
  if (problems.length) {
    console.log(`MISMATCH:\n  ${problems.join("\n  ")}`);
    process.exitCode = 1;
    return;
  }
  console.log(`OK: deployed, recorded and forecast agree — cap ${record.config.cap}, grace ${record.config.graceDays} days`);
}

main().catch((error) => {
  console.error(describeErrorWithStack(error));
  process.exitCode = 1;
});
