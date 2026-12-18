// The argv contract and dispatch of scripts/cutover-registrations.ts (R1
// round 2: the runbook's phases run through THIS parser in the tests, with
// the providers injected; the script passes the real Shopify / Amphora /
// Stripe reads). Usage: the script's header. Exit 1 when any postcondition
// of the phase returns a row.
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { SystemTarget } from "@/lib/server/identity";
import * as cutover from "./cutover";

export type CutoverCliRun = { report: cutover.PhaseReport; lines: string[]; errors: string[]; exitCode: 0 | 1 };

export async function runCutoverRegistrations(
  argv: readonly string[],
  job: SystemTarget,
  providers: cutover.ImportProviders & cutover.PaymentProviders & cutover.RecordProviders
): Promise<CutoverCliRun> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      phase: { type: "string" },
      write: { type: "boolean", default: false },
      order: { type: "string" },
      // Rev 5 R5-5: the WHOLE report (every row of every postcondition, every
      // decision, every capture failure and drift) as JSON, for review.
      json: { type: "string" },
    },
  });
  const opts = { write: values.write ?? false, order: values.order };
  let report: cutover.PhaseReport | null;
  try {
    report =
    values.phase === "import"
      ? await cutover.runRegistrationImport(job, providers, opts)
      : values.phase === "verify" && !values.write
        ? await cutover.runEvidenceVerify(providers, opts)
      : values.phase === "record"
        ? await cutover.runRegistrationRecord(job, providers, opts)
        : values.phase === "payments"
        ? await cutover.runPaymentEvidence(job, providers, opts)
        : values.phase === "final" && !values.write
          ? await cutover.checkFinal()
          : null;
  } catch (error: any) {
    // Rev 5 code review (P3): a pass that throws still leaves its report for review.
    if (values.json) writeFileSync(values.json, JSON.stringify({ phase: values.phase, write: values.write ?? false, threw: String(error?.name ?? "Error"), message: String(error?.message ?? error) }, null, 2));
    throw error;
  }
  if (!report) throw new Error("--phase import|verify|record|payments|final is required (verify and final are read-only)");
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2));
  const lines: string[] = [];
  const errors: string[] = [];
  lines.push(`${report.phase.toUpperCase()} ${values.write ? "WRITE" : "DRY RUN"}: ${report.orders} orders, ${report.evidenceRead} evidence items read, ${report.evidenceWritten} stored`);
  if (report.capture) {
    const c = report.capture;
    lines.push(`capture: ${c.captured} captured now, ${c.alreadyCaptured} already captured, ${c.failed.length} failed, ${c.drift.length} drifted`);
    for (const f of c.failed) lines.push(`    capture failed ${f.orderId}: ${f.reason} (${f.detail})`);
    for (const d of c.drift) lines.push(`    drift ${d.orderId}: ${d.drift.join("; ")}`);
  }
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
    const held = report.decisions.filter((d) => d.kind === "held").length;
    errors.push(
      report.phase === "import" || report.phase === "verify"
        ? `${report.phase === "verify" ? "VERIFY FAILS" : "CAPTURE INCOMPLETE"} — ${report.capture?.failed.length ?? 0} orders not captured, ${report.capture?.drift.length ?? 0} drifted.`
        : `${report.phase.toUpperCase()} FAILS — ${held} decisions held; postconditions: fix each item with its registration-ops command and run again.`
    );
    return { report, lines, errors, exitCode: 1 };
  }
  lines.push(
    report.phase === "verify"
      ? "the captured population is the census, no drift"
      : report.phase === "import"
        ? values.write
          ? "every census order captured, no drift"
          : "every uncaptured census order capturable, no drift"
        : `all ${report.phase} postconditions hold`
  );
  return { report, lines, errors, exitCode: 0 };
}
