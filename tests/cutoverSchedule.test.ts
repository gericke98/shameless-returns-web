import { describe, expect, it } from "vitest";
import { builtRoutePaths, scheduledPaths, scheduleProblems } from "@/lib/cutover/schedule";

// Plan 2026-12-23 §5.4: vercel.json's scheduled paths, the build's routes and
// the activation inventory's crons are compared as ONE set; no count is assumed.

const A = "/api/cron/a";
const B = "/api/cron/b";

describe("the schedule verified against the build and the inventory", () => {
  it("agrees: no problem, whatever the number of crons", () => {
    expect(scheduleProblems({ scheduled: [A, B], built: [A, B, "/api/other"], inventoried: [B, A] })).toEqual([]);
    expect(scheduleProblems({ scheduled: [], built: [], inventoried: [] })).toEqual([]);
  });

  it("a scheduled path the build does not serve is named", () => {
    expect(scheduleProblems({ scheduled: [A, B], built: [A], inventoried: [A, B] })).toEqual([`${B}: scheduled, but the build has no route for it`]);
  });

  it("a scheduled path with no inventory is named", () => {
    expect(scheduleProblems({ scheduled: [A, B], built: [A, B], inventoried: [A] })).toEqual([
      `${B}: scheduled, but the activation inventory has no population for it`,
    ]);
  });

  it("an inventoried cron vercel.json no longer schedules is named", () => {
    expect(scheduleProblems({ scheduled: [A], built: [A, B], inventoried: [A, B] })).toEqual([`${B}: inventoried, but vercel.json does not schedule it`]);
  });

  it("a path scheduled twice is named", () => {
    expect(scheduleProblems({ scheduled: [A, A], built: [A], inventoried: [A] })).toEqual([`${A}: scheduled more than once in vercel.json`]);
  });

  it("reads vercel.json's crons and the build manifest's pathnames; refuses malformed files", () => {
    expect(scheduledPaths({ crons: [{ path: A, schedule: "0 * * * *" }, { path: B, schedule: "0 1 * * *" }] })).toEqual([A, B]);
    expect(() => scheduledPaths({})).toThrow(/no crons array/);
    expect(() => scheduledPaths({ crons: [{ schedule: "x" }] })).toThrow(/crons\[0\] has no path/);
    expect(builtRoutePaths({ "/api/cron/a/route": A, "/page": "/" })).toEqual([A, "/"]);
    expect(() => builtRoutePaths([])).toThrow(/not an object/);
    expect(() => builtRoutePaths({ x: 1 })).toThrow(/not a pathname/);
  });
});
