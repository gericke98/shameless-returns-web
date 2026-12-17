// R1-A11 (plan 2026-12-16 R2-9, R2-13, M14; Rev 3 D9-A): THE F4 activation
// configuration, recorded ONCE before the pre-arm report and checked against
// the deployment before resume. The pre-arm report forecasts from this record
// (never from whatever environment the CLI inherits), and verify-activation
// compares the deployed environment, pulled from Vercel, with the SAME record
// and with the configuration the signed report was generated under. A change
// of configuration after the report invalidates the forecast.
//
// The record is keyed by the environment variables' own names and holds their
// text, so the one parser (lib/server/autoApproveConfig.ts) reads both sides.
// Every knob must be SET explicitly — a default is never what was approved.
import { autoApproveConfig, type AutoApproveConfig } from "@/lib/server/autoApproveConfig";

/** M14: the approved F4 activation cap. */
export const F4_ACTIVATION_CAP = 5;

export const ACTIVATION_KNOBS = ["AUTO_APPROVE_MAX_PER_RUN", "AUTO_APPROVE_GRACE_DAYS"] as const;
export type ActivationRecord = Record<(typeof ACTIVATION_KNOBS)[number], string>;

export type ActivationConfigRead = { ok: true; record: ActivationRecord; config: AutoApproveConfig } | { ok: false; problems: string[] };

const unset = (env: Record<string, string | undefined>) => ACTIVATION_KNOBS.filter((k) => (env[k] ?? "").trim() === "");

/** The recorded activation configuration: every knob set, valid, and the cap the approved one. */
export function readActivationConfig(json: unknown): ActivationConfigRead {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { ok: false, problems: ["the activation record is not a JSON object"] };
  const raw = json as Record<string, unknown>;
  const problems: string[] = [];
  const extra = Object.keys(raw).filter((k) => !(ACTIVATION_KNOBS as readonly string[]).includes(k));
  if (extra.length) problems.push(`unknown keys: ${extra.join(", ")}`);
  const record = Object.fromEntries(ACTIVATION_KNOBS.map((k) => [k, typeof raw[k] === "string" ? (raw[k] as string) : ""])) as ActivationRecord;
  for (const k of unset(record)) problems.push(`${k} is not recorded (a default is never the approved value)`);
  const parsed = autoApproveConfig(record);
  if (!parsed.ok) for (const i of parsed.invalid) problems.push(`${i.name}=${i.value}: ${i.rule}`);
  else if (parsed.config.cap !== F4_ACTIVATION_CAP) problems.push(`AUTO_APPROVE_MAX_PER_RUN is ${parsed.config.cap}; the approved F4 activation cap is ${F4_ACTIVATION_CAP}`);
  if (problems.length || !parsed.ok) return { ok: false, problems };
  return { ok: true, record, config: parsed.config };
}

const same = (a: AutoApproveConfig, b: AutoApproveConfig) => a.cap === b.cap && a.graceDays === b.graceDays;
const show = (c: AutoApproveConfig) => `cap ${c.cap}, grace ${c.graceDays} days`;

/**
 * Everything that disagrees with the record (empty when it holds):
 *   - the deployed environment (pulled from Vercel): every knob set, and
 *     resolving to the recorded configuration;
 *   - the signed pre-arm report: generated under the recorded configuration.
 */
export function activationProblems(
  recorded: AutoApproveConfig,
  deployed: Record<string, string | undefined> | null,
  report: { config?: AutoApproveConfig } | null
): string[] {
  const problems: string[] = [];
  if (deployed) {
    for (const k of unset(deployed)) problems.push(`deployed: ${k} is not set (the default would run, not the record)`);
    const d = autoApproveConfig(deployed);
    if (!d.ok) for (const i of d.invalid) problems.push(`deployed: ${i.name}=${i.value}: ${i.rule}`);
    else if (!same(d.config, recorded)) problems.push(`deployed: ${show(d.config)}; recorded: ${show(recorded)}`);
  }
  if (report) {
    if (!report.config) problems.push("the pre-arm report names no configuration: regenerate it with --config");
    else if (!same(report.config, recorded)) problems.push(`the pre-arm report forecast ${show(report.config)}; recorded: ${show(recorded)} — regenerate it`);
  }
  return problems;
}
