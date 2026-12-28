import { describe, expect, it } from "vitest";
import { builtCronHandlers, scheduledPaths, scheduleProblems } from "@/lib/cutover/schedule";

// Plan 2026-12-23 §5.4: vercel.json's scheduled paths, the build's routes and
// the activation inventory's crons are compared as ONE set; no count is assumed.
// The built set is the cron route HANDLERS only (Codex review S4): a page at a
// scheduled path is not a handler, and an extra built handler is named.

const A = "/api/cron/a";
const B = "/api/cron/b";

describe("the schedule verified against the build and the inventory", () => {
  it("agrees: no problem, whatever the number of crons", () => {
    expect(scheduleProblems({ scheduled: [A, B], built: [A, B], inventoried: [B, A] })).toEqual([]);
    expect(scheduleProblems({ scheduled: [], built: [], inventoried: [] })).toEqual([]);
  });

  it("a scheduled path the build does not serve is named", () => {
    expect(scheduleProblems({ scheduled: [A, B], built: [A], inventoried: [A, B] })).toEqual([
      `${B}: scheduled, but the build has no cron handler for it`,
      `${B}: inventoried, but the build has no cron handler for it`,
    ]);
  });

  it("a scheduled path with no inventory is named", () => {
    expect(scheduleProblems({ scheduled: [A, B], built: [A, B], inventoried: [A] })).toEqual([
      `${B}: scheduled, but the activation inventory has no population for it`,
      `${B}: a built cron handler, but the activation inventory has no population for it`,
    ]);
  });

  it("an inventoried cron vercel.json no longer schedules is named", () => {
    expect(scheduleProblems({ scheduled: [A], built: [A, B], inventoried: [A, B] })).toEqual([
      `${B}: inventoried, but vercel.json does not schedule it`,
      `${B}: a built cron handler, but vercel.json does not schedule it`,
    ]);
  });

  it("a path scheduled twice is named", () => {
    expect(scheduleProblems({ scheduled: [A, A], built: [A], inventoried: [A] })).toEqual([`${A}: scheduled more than once in vercel.json`]);
  });

  it("reads vercel.json's crons and the build manifest's pathnames; refuses malformed files", () => {
    expect(scheduledPaths({ crons: [{ path: A, schedule: "0 * * * *" }, { path: B, schedule: "0 1 * * *" }] })).toEqual([A, B]);
    expect(() => scheduledPaths({})).toThrow(/no crons array/);
    expect(() => scheduledPaths({ crons: [{ schedule: "x" }] })).toThrow(/crons\[0\] has no path/);
    expect(builtCronHandlers({ "/api/cron/a/route": A, "/page": "/", "/api/other/route": "/api/other" })).toEqual([A]);
    expect(() => builtCronHandlers([])).toThrow(/not an object/);
    expect(() => builtCronHandlers({ x: 1 })).toThrow(/not a pathname/);
  });

  it("a page occupying a scheduled path is not a cron handler: the schedule fails", () => {
    // The manifest's shape after `next build` (app path → normalized pathname):
    // /api/cron/b is served by a page, so both normalize to the same pathname.
    const manifest = { "/api/cron/a/route": A, "/api/cron/b/page": B, "/(shop)/page": "/" };
    const built = builtCronHandlers(manifest);
    expect(built).toEqual([A]);
    expect(scheduleProblems({ scheduled: [A, B], built, inventoried: [A, B] })).toEqual([
      `${B}: scheduled, but the build has no cron handler for it`,
      `${B}: inventoried, but the build has no cron handler for it`,
    ]);
  });

  it("an extra built cron handler that neither the schedule nor the inventory knows fails", () => {
    const C = "/api/cron/c";
    const manifest = { "/api/cron/a/route": A, "/api/cron/b/route": B, "/api/cron/c/route": C, "/api/admin/x/route": "/api/admin/x" };
    const built = builtCronHandlers(manifest);
    expect(built).toEqual([A, B, C]);
    expect(scheduleProblems({ scheduled: [A, B], built, inventoried: [A, B] })).toEqual([
      `${C}: a built cron handler, but vercel.json does not schedule it`,
      `${C}: a built cron handler, but the activation inventory has no population for it`,
    ]);
  });

  it("a route group in the app path is normalized by the manifest: the handler counts", () => {
    expect(builtCronHandlers({ "/(cron)/api/cron/a/route": A })).toEqual([A]);
  });
});
