// The scheduled routes, three ways, as ONE set (plan 2026-12-23-f4-pickup-
// integration.md §5.4, appendix D: "the eight-cron assumption is stale").
//
// Before resume, the cron paths vercel.json schedules, the cron HANDLERS the
// build actually contains and the crons the activation inventory registers
// populations for (lib/cutover/activation.ts POPULATIONS) must be the same
// set, compared in both directions. No count is written anywhere: a cron
// added to vercel.json without a built handler or an inventory, an inventory
// for a cron no longer scheduled, or a built cron handler nothing schedules,
// is a named problem.
//
// The built set (Codex review S4, 23 Dec): Next's
// `.next/app-path-routes-manifest.json` (written by `next build`: app path →
// its normalized pathname) lists pages AND route handlers, and a page and a
// handler normalize to the same pathname. So an entry counts only when Next's
// own classifier says its app path is a route handler
// (next/dist/lib/is-app-route-route: the app path ends in `/route`) and its
// pathname is in the cron namespace `/api/cron/`. Routes outside it are not
// compared.
//
// Pure. scripts/f4-verify-schedule.ts reads the three sources and prints this.

import { isAppRouteRoute } from "next/dist/lib/is-app-route-route";

/** The cron namespace: every scheduled route, and every built handler compared with the schedule. */
export const CRON_NAMESPACE = "/api/cron/";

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

/**
 * The cron handlers the build serves, from `app-path-routes-manifest.json`
 * (app path → pathname): entries whose app path Next classifies as a route
 * handler and whose pathname is under `/api/cron/`. A page at a cron pathname
 * is not a handler. Throws on a malformed file.
 */
export function builtCronHandlers(manifest: unknown): string[] {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("app-path-routes-manifest: not an object");
  const handlers: string[] = [];
  for (const [appPath, pathname] of Object.entries(manifest as Record<string, unknown>)) {
    if (typeof pathname !== "string") throw new Error("app-path-routes-manifest: a value is not a pathname");
    if (isAppRouteRoute(appPath) && pathname.startsWith(CRON_NAMESPACE)) handlers.push(pathname);
  }
  return handlers;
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
    if (!built.has(p)) problems.push(`${p}: scheduled, but the build has no cron handler for it`);
    if (!inventoried.has(p)) problems.push(`${p}: scheduled, but the activation inventory has no population for it`);
  }
  for (const p of Array.from(inventoried).sort()) {
    if (!scheduled.has(p)) problems.push(`${p}: inventoried, but vercel.json does not schedule it`);
    if (!built.has(p)) problems.push(`${p}: inventoried, but the build has no cron handler for it`);
  }
  for (const p of Array.from(built).sort()) {
    if (!scheduled.has(p)) problems.push(`${p}: a built cron handler, but vercel.json does not schedule it`);
    if (!inventoried.has(p)) problems.push(`${p}: a built cron handler, but the activation inventory has no population for it`);
  }
  return problems;
}
