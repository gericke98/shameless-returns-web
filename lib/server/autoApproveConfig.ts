import "server-only";
// The auto-approve knobs, read ONE way (review F3): the cron in every mode
// (manual-dry, unarmed, armed) resolves the same environment to the same cap
// and grace, so a dry report cannot forecast with numbers the armed run does
// not use.
//
// F4 cutover D2-A: a value that is SET but invalid is refused, never replaced
// by the default — "5.5" or "-1" for the cap is an operator's mistake, and
// quietly running with 25 would admit five times what they meant. The cap is
// a count of admissions, so it is a non-negative INTEGER; grace is a
// non-negative number of days.

export type AutoApproveConfig = {
  /** AUTO_APPROVE_MAX_PER_RUN: submissions admitted per run (0 admits nothing). */
  cap: number;
  /** AUTO_APPROVE_GRACE_DAYS: days after Amphora's receipt before a line may settle. */
  graceDays: number;
};

export type InvalidKnob = { name: "AUTO_APPROVE_MAX_PER_RUN" | "AUTO_APPROVE_GRACE_DAYS"; value: string; rule: string };

export type AutoApproveConfigRead = { ok: true; config: AutoApproveConfig } | { ok: false; invalid: InvalidKnob[] };

type Knob = { name: InvalidKnob["name"]; fallback: number; integer: boolean };

const CAP: Knob = { name: "AUTO_APPROVE_MAX_PER_RUN", fallback: 25, integer: true };
const GRACE: Knob = { name: "AUTO_APPROVE_GRACE_DAYS", fallback: 2, integer: false };

/**
 * Absent or blank → the default. The empty string is checked BEFORE
 * `Number()`, because `Number("")` is 0: a variable added in the Vercel
 * dashboard and left blank is an absent value, not "grace period: none".
 */
function read(env: Record<string, string | undefined>, knob: Knob): { ok: true; value: number } | { ok: false; invalid: InvalidKnob } {
  const text = (env[knob.name] ?? "").trim();
  if (text === "") return { ok: true, value: knob.fallback };
  const value = Number(text);
  const valid = knob.integer ? Number.isSafeInteger(value) && value >= 0 : Number.isFinite(value) && value >= 0;
  if (valid) return { ok: true, value };
  return {
    ok: false,
    invalid: { name: knob.name, value: text, rule: knob.integer ? "a non-negative integer" : "a non-negative number" },
  };
}

export function autoApproveConfig(env: Record<string, string | undefined> = process.env): AutoApproveConfigRead {
  const cap = read(env, CAP);
  const graceDays = read(env, GRACE);
  if (cap.ok && graceDays.ok) return { ok: true, config: { cap: cap.value, graceDays: graceDays.value } };
  return { ok: false, invalid: [cap, graceDays].flatMap((r) => (r.ok ? [] : [r.invalid])) };
}
