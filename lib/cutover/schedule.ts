// The scheduled routes, three ways, as ONE set (plan 2026-12-23-f4-pickup-
// integration.md §5.4, appendix D: "the eight-cron assumption is stale").
//
// Before resume, the cron paths vercel.json schedules, the routes the build
// actually contains (Next's `.next/app-path-routes-manifest.json`, written by
// `next build`: app path → its normalized pathname) and the crons the
// activation inventory registers populations for (lib/cutover/activation.ts
// POPULATIONS) must be the same set. No count is written anywhere: a cron
// added to vercel.json without a built route or an inventory, or an inventory
// for a cron no longer scheduled, is a named problem.
//
// Pure. scripts/f4-verify-schedule.ts reads the three sources and prints this.

/** The paths vercel.json schedules (`crons[].path`). Throws on a malformed file. */
export function scheduledPaths(vercelJson: unknown): string[] {
  const crons = (vercelJson as { crons?: unknown })?.crons;
  if (!Array.isArray(crons)) throw new Error("vercel.json: no crons array");
  return crons.map((c, i) => {
    const path = (c as { path?: unknown })?.path;
    if (typeof path !== "string" || !path.startsWith("/")) throw new Error(`vercel.json: crons[${i}] has no path`);
    return path;
  });
}

/** The pathnames the build serves, from `app-path-routes-manifest.json` (app path → pathname). Throws on a malformed file. */
export function builtRoutePaths(manifest: unknown): string[] {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("app-path-routes-manifest: not an object");
  return Object.values(manifest as Record<string, unknown>).map((v) => {
    if (typeof v !== "string") throw new Error("app-path-routes-manifest: a value is not a pathname");
    return v;
  });
}

/** Every disagreement between the three sets (empty when they agree). */
export function scheduleProblems(sets: { scheduled: readonly string[]; built: readonly string[]; inventoried: readonly string[] }): string[] {
  const problems: string[] = [];
  const built = new Set(sets.built);
  const scheduled = new Set(sets.scheduled);
  const inventoried = new Set(sets.inventoried);
  const seen = new Set<string>();
  for (const p of sets.scheduled) {
    if (seen.has(p)) problems.push(`${p}: scheduled more than once in vercel.json`);
    seen.add(p);
  }
  for (const p of Array.from(scheduled).sort()) {
    if (!built.has(p)) problems.push(`${p}: scheduled, but the build has no route for it`);
    if (!inventoried.has(p)) problems.push(`${p}: scheduled, but the activation inventory has no population for it`);
  }
  for (const p of Array.from(inventoried).sort()) {
    if (!scheduled.has(p)) problems.push(`${p}: inventoried, but vercel.json does not schedule it`);
  }
  return problems;
}
