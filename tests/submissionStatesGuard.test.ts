import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SUBMISSION_STATES } from "@/lib/submissionStates";

// F4 R2: lib/submissionStates.ts is the ONLY place that compares
// `return_submissions.state`. A raw comparison anywhere else is how a new
// state silently changes what a reader means (a negative `state <> 'x'`
// matches it, a positive list misses it). Writers — `SET state = 'x'` and
// INSERT values — are not comparisons and stay where they are.
//
// Only the nine submission states are watched: settlement_operations,
// shipment_effects and tracking_attempts have states of their own (pending,
// claimed, dispatched, done, rejected, unresolved, void, undispatched,
// confirmed, unknown, resolved, submitted, verified), none of them a
// submission state.

const ROOTS = ["lib", "app", "db", "scripts", "actions"];
const SOURCE = /\.(ts|tsx)$/;
const MODULE = join("lib", "submissionStates.ts");
// F4-2: tracking attempts gained `superseded` (drizzle/0020), a name a
// submission state also has; attempt-state comparisons live in their own one
// place, which this guard cannot tell apart by text.
const ATTEMPT_MODULE = join("lib", "trackingAttemptStates.ts");
// F4-3 R8: effects gained `superseded` too (drizzle/0020); same reason.
const EFFECT_MODULE = join("lib", "lifecycle", "effectStates.ts");
// Change-method B2: method changes have `awaiting_payment` and `failed` too
// (drizzle/0025); their comparisons live in their own one place.
const METHOD_CHANGE_MODULE = join("lib", "methodChange", "states.ts");
// Pickup notices: proposals have `accepted`, `rejected` and `superseded` too
// (drizzle/0016c); their comparisons live in their own one place.
const PICKUP_PROPOSAL_MODULE = join("lib", "pickup", "proposalStates.ts");

function walk(dir: string): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return walk(path);
    return SOURCE.test(entry) ? [path] : [];
  });
}

const WATCHED = new Set<string>(SUBMISSION_STATES);

/** Comment lines out (`//`, `/*`, ` * `): prose may quote a comparison. */
const code = (text: string) =>
  text
    .split("\n")
    .map((line) => (/^\s*(\/\/|\/\*|\*)/.test(line) ? "" : line))
    .join("\n");

/** The nearest SQL clause keyword before `at` — SET means an assignment. */
function clauseBefore(text: string, at: number): string | null {
  const before = text.slice(0, at);
  const keywords = Array.from(before.matchAll(/\b(SET|WHERE|AND|OR|ON|WHEN|SELECT|HAVING|NOT|THEN|ELSE)\b/g));
  return keywords.length ? keywords[keywords.length - 1][1] : null;
}

const literalsIn = (list: string) => Array.from(list.matchAll(/'([^']*)'/g)).map((m) => m[1]);

/** Every raw submission-state comparison in `text`, as `line: snippet`. */
export function rawStateComparisons(text: string): string[] {
  const src = code(text);
  const found: Array<{ at: number; snippet: string }> = [];
  // (a) SQL: `[alias.]state = 'x'`, `<> 'x'`, `!= 'x'`.
  for (const m of Array.from(src.matchAll(/(?<![\w.])(?:\w+\.)?state\s*(=|<>|!=)\s*'([^']*)'/g))) {
    if (!WATCHED.has(m[2])) continue;
    if (m[1] === "=" && clauseBefore(src, m.index!) === "SET") continue;
    found.push({ at: m.index!, snippet: m[0] });
  }
  // (a) SQL: `[alias.]state [NOT] IN (…)` naming any submission state.
  for (const m of Array.from(src.matchAll(/(?<![\w.])(?:\w+\.)?state\s+(?:NOT\s+)?IN\s*\(([^)]*)\)/gi))) {
    if (literalsIn(m[1]).some((l) => WATCHED.has(l))) found.push({ at: m.index!, snippet: m[0] });
  }
  // (b) TS: `….state === "x"`, `!==`, `==`, `!=` (any identifier ending in `state`), either side.
  for (const m of Array.from(src.matchAll(/\b\w*state\s*(?:===|!==|==|!=)\s*["'`]([^"'`]*)["'`]/gi))) {
    if (WATCHED.has(m[1])) found.push({ at: m.index!, snippet: m[0] });
  }
  for (const m of Array.from(src.matchAll(/["'`]([^"'`]*)["'`]\s*(?:===|!==|==|!=)\s*[\w.]*state\b/gi))) {
    if (WATCHED.has(m[1])) found.push({ at: m.index!, snippet: m[0] });
  }
  return found.map((f) => `${src.slice(0, f.at).split("\n").length}: ${f.snippet}`);
}

describe("submission states guard", () => {
  it("no raw submission-state comparison outside lib/submissionStates.ts", () => {
    const files = ROOTS.flatMap(walk).filter((path) => path !== MODULE && path !== ATTEMPT_MODULE && path !== EFFECT_MODULE && path !== METHOD_CHANGE_MODULE && path !== PICKUP_PROPOSAL_MODULE);
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.flatMap((path) =>
      rawStateComparisons(readFileSync(path, "utf8")).map((hit) => `${path}:${hit}`)
    );
    expect(offenders).toEqual([]);
  });

  it("catches each comparison shape, and lets assignments and other tables' states through", () => {
    const flagged = (text: string) => rawStateComparisons(text).length;
    // SQL comparisons, with and without an alias.
    expect(flagged("sql`SELECT 1 FROM return_submissions WHERE state = 'accepted'`")).toBe(1);
    expect(flagged("sql`... AND s.state = 'processing'`")).toBe(1);
    expect(flagged("sql`... AND rs.state <> 'cancelled'`")).toBe(1);
    expect(flagged("sql`... AND s.state IN ('accepted', 'reconciled')`")).toBe(1);
    expect(flagged("sql`... AND s.state NOT IN ('superseded', 'abandoned')`")).toBe(1);
    expect(flagged("sql`UPDATE return_submissions SET holder = NULL WHERE holder = 'x' AND state = 'accepted'`")).toBe(1);
    expect(flagged("sql`UPDATE return_submissions SET state = 'cancelled' WHERE id = 1 AND state = 'accepted'`")).toBe(1);
    // TS comparisons.
    expect(flagged(`if (row.state === "accepted") {}`)).toBe(1);
    expect(flagged(`if (s.state !== 'reconciled') {}`)).toBe(1);
    expect(flagged(`if (r.submission_state === "voided") {}`)).toBe(1);
    expect(flagged(`if ("failed" == x.state) {}`)).toBe(1);
    // Writers.
    expect(flagged("sql`UPDATE return_submissions SET state = 'superseded' WHERE id = 1`")).toBe(0);
    expect(flagged("sql`UPDATE return_submissions s SET state = 'voided'`")).toBe(0);
    expect(flagged("sql`UPDATE return_submissions SET admission_seq = 1, state = 'accepted', accepted_at = now()`")).toBe(0);
    expect(flagged("sql`INSERT INTO return_submissions (id, state) VALUES (1, 'accepted')`")).toBe(0);
    // Other tables' states.
    expect(flagged("sql`... AND o.state IN ('pending', 'rejected') AND o.state <> 'void' AND e.state = 'dispatched'`")).toBe(0);
    expect(flagged(`if (op.state === "done" || t.state !== "verified") {}`)).toBe(0);
    // A comparison quoted in a comment is prose.
    expect(flagged("// the old `state = 'accepted'` check")).toBe(0);
  });

  it("SUBMISSION_STATES is exactly drizzle/0017's return_submissions_state_check", () => {
    const migration = readFileSync("drizzle/0017_return_lifecycle.sql", "utf8");
    const check = migration.match(
      /ADD CONSTRAINT "return_submissions_state_check"\s*CHECK \("state" IN \(([^)]*)\)\)/
    );
    expect(check).not.toBeNull();
    expect(literalsIn(check![1])).toEqual([...SUBMISSION_STATES]);
  });
});
