import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SEND_FENCE_SECONDS } from "@/lib/lifecycle/effects";

// The engine module is read for its constants only; no database here.
vi.mock("@/db/drizzle", () => ({ readQuery: vi.fn(), writeDb: vi.fn() }));

// T7 §1a: an operator may redispatch an `unknown` effect only after
// `dispatched_at + SEND_FENCE_SECONDS`, because until then its original
// sender may still be alive. The fence must exceed the longest any function of
// ours can run: Vercel's documented ceiling (800 s for maxDuration "max",
// 1800 s for the per-function beta — the Workflow flow handler is pinned at
// "max" by @workflow/next) and every maxDuration this repo configures.

const VERCEL_CEILING_SECONDS = 1800;

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === ".well-known" ? [] : routeFiles(path);
    return /^route\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("send fence", () => {
  it("is at least Vercel's documented function ceiling", () => {
    expect(SEND_FENCE_SECONDS).toBeGreaterThanOrEqual(VERCEL_CEILING_SECONDS);
  });

  it("is longer than every maxDuration configured in the repo (route exports and vercel.json)", () => {
    const configured: Array<{ where: string; seconds: number }> = [];
    for (const file of routeFiles("app")) {
      const m = readFileSync(file, "utf8").match(/export const maxDuration\s*=\s*(\d+)/);
      if (m) configured.push({ where: file, seconds: Number(m[1]) });
    }
    const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
    for (const [pattern, fn] of Object.entries<any>(vercel.functions ?? {})) {
      if (typeof fn?.maxDuration === "number") configured.push({ where: `vercel.json ${pattern}`, seconds: fn.maxDuration });
    }
    expect(configured.length).toBeGreaterThan(0);
    expect(configured.filter((c) => c.seconds >= SEND_FENCE_SECONDS)).toEqual([]);
  });
});
