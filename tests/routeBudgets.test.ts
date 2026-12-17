// F4 cutover D8-A: every route's internal budget fits its platform limit, from
// ONE table (lib/routeBudgets.ts). The receipt sweep once ran a 120 s budget
// inside a 60 s route; this file fails on any such mismatch.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { Budget } from "@/lib/budget";
import { MIN_RESERVE_MS, MIN_RESERVE_SHARE, ROUTE_BUDGETS, routeBudget, shareOf, type RouteBudgetSpec } from "@/lib/routeBudgets";

const ROOT = join(__dirname, "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const routeFiles = walk(join(ROOT, "app"))
  .filter((p) => /\/(route\.ts|page\.tsx)$/.test(p))
  .map((p) => relative(ROOT, p));

/** The literal Next.js reads (get-page-static-info.js): only a numeric literal counts. */
function maxDurationOf(source: string): number | "not-literal" | null {
  const m = source.match(/export\s+const\s+maxDuration\s*=\s*([^;\n]+)/);
  if (!m) return null;
  const value = m[1].trim();
  return /^\d+$/.test(value) ? Number(value) : "not-literal";
}

const specs = Object.entries(ROUTE_BUDGETS) as [string, RouteBudgetSpec][];

describe("route budgets (one table, each fits its route)", () => {
  it.each(specs)("%s: the route file states the same literal maxDuration", (_name, spec) => {
    expect(maxDurationOf(readFileSync(join(ROOT, spec.file), "utf8"))).toBe(spec.maxDurationS);
  });

  it.each(specs)("%s: work + reserve fits the limit", (_name, spec) => {
    if (spec.workMs === null) {
      expect(spec.unbudgeted, "an unbudgeted route says why it is bounded").toBeTruthy();
      return;
    }
    const limitMs = spec.maxDurationS * 1000;
    const reserve = Math.max(MIN_RESERVE_MS, MIN_RESERVE_SHARE * limitMs);
    expect(spec.workMs + reserve).toBeLessThanOrEqual(limitMs);
  });

  it.each(specs.filter(([, s]) => s.shares))("%s: every share fits inside the work budget", (_name, spec) => {
    for (const ms of Object.values(spec.shares!)) {
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(spec.workMs as number);
    }
  });

  it("every route that declares maxDuration or uses a budget is in the table", () => {
    const listed = new Set(specs.map(([, s]) => s.file));
    const missing = routeFiles.filter((f) => {
      const src = readFileSync(join(ROOT, f), "utf8");
      return (maxDurationOf(src) !== null || /\bBudget\b|routeBudget\(/.test(src)) && !listed.has(f);
    });
    expect(missing).toEqual([]);
  });

  it("no route builds a budget of its own (Budget.of / a literal budget constant)", () => {
    const own = routeFiles.filter((f) => /Budget\.of\(|_BUDGET_MS\s*=/.test(readFileSync(join(ROOT, f), "utf8")));
    expect(own).toEqual([]);
  });

  it("a budgeted route starts its budget from the table, and an unbudgeted one does not", () => {
    for (const [name, spec] of specs) {
      const src = readFileSync(join(ROOT, spec.file), "utf8");
      if (spec.workMs === null) expect(src, name).not.toMatch(/routeBudget\(/);
      else expect(src, name).toContain(`routeBudget("${name}")`);
    }
  });

  it("a share never runs past the route's own deadline", () => {
    let t = 0;
    const clock = () => t;
    const budget = routeBudget("cron/receipt-shortfalls", clock);
    t = 40_000; // 5 s of the 45 s left
    const refresh = shareOf(budget, "cron/receipt-shortfalls", "refresh");
    expect(refresh.deadlineAt()).toBe(budget.deadlineAt());
    expect(refresh.remaining()).toBe(5_000);
    const early = shareOf(routeBudget("cron/receipt-shortfalls", clock), "cron/receipt-shortfalls", "shopify");
    expect(early.deadlineAt()).toBe(40_000 + 10_000);
  });

  it("a call's timeout says which limit set it: the deadline (a time-out is the budget's) or the 10 s cap (the provider's)", () => {
    let t = 0;
    const b = Budget.of(25_000, () => t);
    expect(b.timeoutFor("x")).toEqual({ ms: 10_000, setBy: "call-cap" });
    t = 17_000;
    expect(b.timeoutFor("x")).toEqual({ ms: 8_000, setBy: "deadline" });
    t = 25_000;
    expect(() => b.timeoutFor("x")).toThrow(/budget exhausted/);
  });

  it("the receipt sweep's old 120 s budget would fail the fit check", () => {
    const limitMs = ROUTE_BUDGETS["cron/receipt-shortfalls"].maxDurationS * 1000;
    expect(120_000 + Math.max(MIN_RESERVE_MS, MIN_RESERVE_SHARE * limitMs)).toBeGreaterThan(limitMs);
    // And a sweep budget can never outlive the route's, whatever a caller asks for.
    const route = Budget.of(45_000, () => 0);
    expect(route.share(120_000).deadlineAt()).toBe(45_000);
  });
});
