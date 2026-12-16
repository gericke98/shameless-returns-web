import "server-only";
// The auto-approve knobs, read ONE way (review F3): the cron, `?dry=1` and the
// reconciliation all resolve the same environment to the same cap and grace,
// so a preview cannot forecast with numbers the armed run does not use.

/**
 * Read a non-negative number from the environment.
 *
 * The empty string is checked BEFORE `Number()`, because `Number("")` is 0 and
 * `0 >= 0` passes — so a variable added in the Vercel dashboard and left blank
 * would silently mean "grace period: none", and a return marked RECEIVED sixty
 * seconds ago would settle. Blank is not a number; it is an absent value, and
 * an absent value takes the default.
 */
function numberEnv(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const value = (env[name] ?? "").trim();
  if (value === "") return fallback;
  const raw = Number(value);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

export type AutoApproveConfig = {
  /** AUTO_APPROVE_MAX_PER_RUN: lines settled per run (0 settles nothing). */
  cap: number;
  /** AUTO_APPROVE_GRACE_DAYS: days after Amphora's receipt before a line may settle. */
  graceDays: number;
};

export function autoApproveConfig(env: Record<string, string | undefined> = process.env): AutoApproveConfig {
  return {
    cap: numberEnv(env, "AUTO_APPROVE_MAX_PER_RUN", 25),
    graceDays: numberEnv(env, "AUTO_APPROVE_GRACE_DAYS", 2),
  };
}
