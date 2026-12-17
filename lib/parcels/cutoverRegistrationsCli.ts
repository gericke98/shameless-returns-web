// The argv contract and dispatch of scripts/cutover-registrations.ts (R1
// round 2: the runbook's phases run through THIS parser in the tests, with
// the providers injected; the script passes the real Shopify / Amphora /
// Stripe reads). Usage: the script's header. Exit 1 when any postcondition
// of the phase returns a row.
import { parseArgs } from "node:util";
import type { SystemTarget } from "@/lib/server/identity";
import * as cutover from "./cutover";

export type CutoverCliRun = { report: cutover.PhaseReport; lines: string[]; errors: string[]; exitCode: 0 | 1 };

export async function runCutoverRegistrations(
  argv: readonly string[],
  job: SystemTarget,
  providers: cutover.ImportProviders & cutover.PaymentProviders
): Promise<CutoverCliRun> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      phase: { type: "string" },
      write: { type: "boolean", default: false },
      order: { type: "string" },
    },
  });
  const opts = { write: values.write ?? false, order: values.order };
  const report =
    values.phase === "import"
      ? await cutover.runRegistrationImport(job, providers, opts)
      : values.phase === "payments"
        ? await cutover.runPaymentEvidence(job, providers, opts)
        : values.phase === "final" && !values.write
          ? await cutover.checkFinal()
          : null;
  if (!report) throw new Error("--phase import|payments|final is required (final is read-only)");
  const lines: string[] = [];
  const errors: string[] = [];
  lines.push(`${report.phase.toUpperCase()} ${values.write ? "WRITE" : "DRY RUN"}: ${report.orders} orders, ${report.evidenceRead} evidence items read, ${report.evidenceWritten} stored`);
  for (const d of report.decisions) lines.push(`decision ${d.decisionId}: ${d.outcome}`);
  if (report.shortfalls) lines.push(`shortfalls bound: ${report.shortfalls.bound}; unmatched: ${report.shortfalls.unmatched.join(", ") || "none"}`);
  for (const [key, rows] of Object.entries(report.postconditions)) {
    lines.push(`(${key}) ${cutover.POSTCONDITIONS[key].what}: ${rows.length}`);
    for (const row of rows.slice(0, 50)) lines.push(`    ${JSON.stringify(row)}`);
  }
  for (const [key, rows] of Object.entries(report.opsItems)) {
    lines.push(`ops item ${key}: ${rows.length}`);
    for (const row of rows) lines.push(`    ${JSON.stringify(row)}`);
  }
  if (!report.ok) {
    errors.push(`POSTCONDITIONS FAIL (${report.phase}) — fix each item with its registration-ops command and run again.`);
    return { report, lines, errors, exitCode: 1 };
  }
  lines.push(`all ${report.phase} postconditions hold`);
  return { report, lines, errors, exitCode: 0 };
}
