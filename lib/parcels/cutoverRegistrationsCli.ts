// The argv contract and dispatch of scripts/cutover-registrations.ts (R1
// round 2: the runbook's phases run through THIS parser in the tests, with
// the providers injected; the script passes the real Shopify / Amphora /
// Stripe reads). Usage: the script's header. Exit 1 when any postcondition
// of the phase returns a row.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { SystemTarget } from "@/lib/server/identity";
import * as cutover from "./cutover";
import { parseObservations, runCarrierEvidence, type CarrierProviders } from "./carrierObservations";
import { parseDeclinedList, verifyDeclined, type DeclinedProviders } from "./declinedReturns";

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
        ? await cutover.runRegistrationRecord(job, opts)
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

/**
 * F-R4-1: `--phase carriers [--observations <file>] [--write] [--order <id>] [--json <file>]`
 * (lib/parcels/carrierObservations.ts). Exit 1 when a Correos read failed or a
 * file entry was refused; a refused file stores nothing.
 */
export async function runCarrierEvidenceCli(
  argv: readonly string[],
  job: SystemTarget,
  providers: CarrierProviders
): Promise<{ lines: string[]; errors: string[]; exitCode: 0 | 1 }> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      phase: { type: "string" },
      write: { type: "boolean", default: false },
      order: { type: "string" },
      observations: { type: "string" },
      json: { type: "string" },
    },
  });
  if (values.phase !== "carriers") throw new Error("--phase carriers is required");
  let observations;
  if (values.observations) {
    const parsed = parseObservations(readFileSync(values.observations, "utf8"));
    if (!parsed.ok) return { lines: [], errors: ["--observations refused, nothing read or stored:", ...parsed.problems.map((p) => `  ${p}`)], exitCode: 1 };
    observations = parsed.observations;
  }
  const report = await runCarrierEvidence(job, providers, { write: values.write ?? false, order: values.order, observations });
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2));
  const lines = [`CARRIERS ${report.write ? "WRITE" : "DRY RUN"}: ${report.reads.length} Correos reads, ${report.observations.length} observations`];
  for (const r of report.reads) lines.push(`  read ${r.subject} ${r.number}: ${r.error ? `FAILED ${r.error}` : `${r.readStatus}${r.id ? ` (${r.id})` : ""}`}`);
  for (const o of report.observations) lines.push(`  observation ${o.id}: ${o.result}${o.refused ? ` ${o.refused}` : ""}`);
  lines.push(`subjects with no affirmative observation: ${report.withoutOutcome.length}`);
  for (const n of report.withoutOutcome) lines.push(`    ${n}`);
  if (!report.ok) return { lines, errors: ["CARRIERS FAILS — a read failed or an observation was refused"], exitCode: 1 };
  return { lines, errors: [], exitCode: 0 };
}

/**
 * S3 / Q10 (plan 2026-12-24 Addendum A4): `--phase declined|declined-cutoff --list <tsv> --sha256 <hex> [--json <file>]`
 * (lib/parcels/declinedReturns.ts). `declined` runs after import-evidence;
 * `declined-cutoff` inside evidence-drift (after import-record) also requires
 * each captured listed return disposed `declined-request`. Read-only: `--write` and `--order` are
 * refused (the reviewed population is checked whole). The file's bytes must
 * equal the sha256 the runbook pins; then every listed return is read live by
 * id and reconciled with the census. Exit 1 on any refusal.
 */
export async function runDeclinedCli(
  argv: readonly string[],
  providers: DeclinedProviders
): Promise<{ lines: string[]; errors: string[]; exitCode: 0 | 1 }> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      phase: { type: "string" },
      list: { type: "string" },
      sha256: { type: "string" },
      json: { type: "string" },
      write: { type: "boolean", default: false },
      order: { type: "string" },
    },
  });
  if (values.phase !== "declined" && values.phase !== "declined-cutoff") throw new Error("--phase declined or declined-cutoff is required");
  const stage = values.phase === "declined" ? "evidence" : "cutoff";
  const refuse = (why: string) => ({ lines: [], errors: [`DECLINED REFUSED — ${why}; nothing read`], exitCode: 1 as const });
  if (values.write || values.order !== undefined) return refuse(`--phase ${values.phase} is read-only and checks the whole list (no --write, no --order)`);
  if (!values.list || !values.sha256) return refuse("--list <tsv> and --sha256 <hex> (the reviewed list as the runbook pins it) are required");
  const bytes = readFileSync(values.list);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== values.sha256.trim().toLowerCase()) return refuse(`${values.list} has sha256 ${actual}, not the pinned ${values.sha256}`);
  const parsed = parseDeclinedList(bytes.toString("utf8"));
  if (!parsed.ok) return { lines: [], errors: ["--list refused, nothing read:", ...parsed.problems.map((p) => `  ${p}`)], exitCode: 1 };
  const report = await verifyDeclined(providers, parsed.entries, stage);
  if (values.json) writeFileSync(values.json, JSON.stringify({ phase: values.phase, file: values.list, sha256: actual, ...report }, null, 2));
  const lines = [`DECLINED (${stage}): ${report.outcomes.length} listed returns read live by id at ${report.checkedAt}`];
  for (const o of report.outcomes) {
    lines.push(`  ${o.returnGid} (${o.orderGid}): live ${o.live ? `${o.live.status} on ${o.live.orderGid}` : "none"}; ${o.census}` +
      `${o.capturedStatus ? ` ${o.capturedStatus}` : ""}${o.disposition ? `, disposed ${o.disposition}` : ""}` +
      `${o.refused.length ? ` — REFUSED ${o.refused.join(", ")}` : ""}`);
  }
  if (!report.ok) return { lines, errors: ["DECLINED FAILS — a listed return is not DECLINED on its order, unreadable, or contradicts the capture"], exitCode: 1 };
  return { lines, errors: [], exitCode: 0 };
}

/** The script's dispatch: the carriers phase, the declined check, or the registration phases. */
export async function runCutoverScript(
  argv: readonly string[],
  job: SystemTarget,
  providers: cutover.ImportProviders & cutover.PaymentProviders & CarrierProviders & DeclinedProviders
): Promise<{ lines: string[]; errors: string[]; exitCode: 0 | 1 }> {
  const at = argv.indexOf("--phase");
  if (at >= 0 && argv[at + 1] === "carriers") return runCarrierEvidenceCli(argv, job, providers);
  if (at >= 0 && (argv[at + 1] === "declined" || argv[at + 1] === "declined-cutoff")) return runDeclinedCli(argv, providers);
  return runCutoverRegistrations(argv, job, providers);
}
