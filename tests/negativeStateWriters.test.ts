import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// F4-1 T9.4 (F3, R1-2): a definitive negative state — an effect `rejected` or
// `refused`, a submission `failed` — is written only with its consequence and
// its alerts, in one statement (lib/lifecycle/effects.ts `terminalWrite`, and
// the operator's decision in lib/lifecycle/resolveEffect.ts). Any other writer
// could leave a refused Shopify return with a processing submission, or a
// failed submission no one was told about.

const ROOTS = ["lib", "app", "db", "scripts", "actions", "workflows"];
const SOURCE = /\.(ts|tsx)$/;
const ALLOWED = new Set([join("lib", "lifecycle", "effects.ts"), join("lib", "lifecycle", "resolveEffect.ts")]);
const WATCHED_TABLES = new Set(["shipment_effects", "return_submissions"]);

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

/** Every `SET … state = 'rejected'|'refused'|'failed'` on a watched table, as `line: table state`. */
export function negativeStateWrites(text: string): string[] {
  const found: string[] = [];
  for (const m of Array.from(text.matchAll(/\bstate\s*=\s*'(rejected|refused|failed)'/g))) {
    const before = text.slice(0, m.index!);
    const updates = Array.from(before.matchAll(/\bUPDATE\s+(\w+)/gi));
    const clauses = Array.from(before.matchAll(/\b(SET|WHERE)\b/g));
    // An assignment: the nearest clause keyword before it is SET.
    if (!clauses.length || clauses[clauses.length - 1][1] !== "SET" || !updates.length) continue;
    const table = updates[updates.length - 1][1];
    if (WATCHED_TABLES.has(table)) found.push(`${before.split("\n").length}: ${table} ${m[1]}`);
  }
  return found;
}

describe("definitive negative states have one writer (T9.4)", () => {
  it("no `SET state = 'rejected'|'refused'|'failed'` on shipment_effects or return_submissions outside effects.ts and resolveEffect.ts", () => {
    const files = ROOTS.flatMap(walk);
    expect(files.length).toBeGreaterThan(100);
    const offenders = files
      .filter((path) => !ALLOWED.has(path))
      .flatMap((path) => negativeStateWrites(readFileSync(path, "utf8")).map((hit) => `${path}:${hit}`));
    expect(offenders).toEqual([]);
    // The allowed writers are still where the rule says.
    expect(negativeStateWrites(readFileSync(join("lib", "lifecycle", "effects.ts"), "utf8")).length).toBeGreaterThan(0);
  });

  it("catches each writer shape and lets comparisons and other tables through", () => {
    const n = (text: string) => negativeStateWrites(text).length;
    expect(n("sql`UPDATE return_submissions SET state = 'failed', failed_at = now() WHERE id = 1`")).toBe(1);
    expect(n("sql`UPDATE return_submissions s\n SET failed_at = now(), state = 'failed'`")).toBe(1);
    expect(n("sql`UPDATE shipment_effects e SET state = 'refused' WHERE id = 1`")).toBe(1);
    expect(n("sql`UPDATE shipment_effects SET state = 'rejected', last_error = 'x'`")).toBe(1);
    // A comparison, not a write.
    expect(n("sql`UPDATE shipment_effects SET last_error = 'x' WHERE state = 'refused'`")).toBe(0);
    // Another table's states.
    expect(n("sql`UPDATE settlement_operations SET state = 'rejected', error = 'x'`")).toBe(0);
    expect(n("sql`UPDATE tracking_attempts SET state = 'rejected'`")).toBe(0);
  });
});
