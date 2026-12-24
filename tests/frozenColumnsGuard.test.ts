import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { FROZEN_ORDER_COLUMNS, orders } from "@/db/schema";

// F4-2/F4-3 §9 + R11 — who may touch the columns the parcel registrations
// replaced.
//
// (1) `orders.*` return / tracking columns are FROZEN at cutover: no writer,
//     and no reader in runtime code but lib/parcels/cutover.ts. Typed code
//     cannot reach them (they are not in the `orders` model, asserted below:
//     a Drizzle select lists only modelled columns, so even a whole-row read
//     never carries them); raw SQL is scanned here.
// (2) `productsorder.confirmed / return_id` are a PROJECTION of the agreement:
//     written only by the Shopify-confirmation transaction and by
//     cancellation; read only by the files allow-listed below, each with why.
// (3) `productsorder.action` is the customer's DRAFT selection: written by the
//     wizard (and the projection / reset writers above), never read as the
//     agreement — the readers are allow-listed the same way.
//
// The allow-list is exact both ways: a new reader or writer fails, and so
// does an entry no file needs any more (a stale permission is a silent one).

const ROOTS = ["lib", "app", "db", "workflows", "actions"];
const SOURCE = /\.(ts|tsx)$/;
const CUTOVER = join("lib", "parcels", "cutover.ts");
// F4 cutover B6: the frozen lane (`return_method`, and only it) has its own
// module, so the cutover phases and the legacy writers both read it without a
// value-import cycle between cutover.ts and legacyParcel.ts. Same rule: the
// cutover's own reads, nowhere else.
const FROZEN_LANE = join("lib", "parcels", "frozenReturnMethod.ts");
const SCHEMA = join("db", "schema.ts");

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

/** Comment lines out (`//`, `/*`, ` * `, SQL `--`): prose may name a column. */
const code = (text: string) =>
  text
    .split("\n")
    .map((line) => (/^\s*(\/\/|\/\*|\*|--)/.test(line) ? "" : line))
    .join("\n");

/** SQL string literals blanked (`'confirmed'` is an effect state, not a column). */
const noLiterals = (text: string) => text.replace(/'[^'\n]*'/g, "''");

const SQL_WORDS = new Set([
  "where", "on", "set", "join", "left", "right", "inner", "full", "cross", "using", "group", "order", "limit",
  "returning", "values", "select", "and", "or", "for", "union", "having", "as", "natural", "lateral", "offset",
]);

type Hit = { column: string; kind: "read" | "write"; line: number };

const lineOf = (text: string, at: number) => text.slice(0, at).split("\n").length;
const alt = (columns: readonly string[]) => columns.join("|");

/** The template-literal piece around `at` (from the previous backtick to the next). */
function windowAt(text: string, at: number): { start: number; text: string } {
  const start = text.lastIndexOf("`", at) + 1;
  const endTick = text.indexOf("`", at);
  const end = endTick < 0 ? text.length : endTick;
  return { start, text: text.slice(start, end) };
}

/**
 * Every raw-SQL access to `table`'s `columns`: `table.col`, `alias.col` for
 * each alias the file binds to the table (FROM / JOIN / UPDATE), bare names
 * inside an unaliased statement on the table, `SET col =` of an UPDATE on it,
 * and the column list of an INSERT INTO it.
 */
export function sqlAccesses(source: string, table: string, columns: readonly string[]): Hit[] {
  const text = noLiterals(code(source));
  const hits: Hit[] = [];
  const cols = alt(columns);
  const qualified = (qualifier: string) => {
    for (const m of Array.from(text.matchAll(new RegExp(`(?<![\\w.])${qualifier}\\.(${cols})\\b`, "g")))) {
      hits.push({ column: m[1], kind: "read", line: lineOf(text, m.index!) });
    }
  };
  qualified(`"?${table}"?`);
  const binding = new RegExp(`\\b(FROM|JOIN|UPDATE|INTO)\\s+"?${table}"?(?![\\w.])(?:\\s+(?:AS\\s+)?(\\w+))?`, "gi");
  const aliases = new Set<string>();
  for (const m of Array.from(text.matchAll(binding))) {
    const verb = m[1].toUpperCase();
    const alias = m[2] && !SQL_WORDS.has(m[2].toLowerCase()) ? m[2] : null;
    if (alias) aliases.add(alias);
    const w = windowAt(text, m.index!);
    const after = text.slice(m.index!, w.start + w.text.length);
    if (verb === "INTO") {
      const list = after.match(/^[^(]*\(([^)]*)\)/);
      for (const c of list ? Array.from(list[1].matchAll(new RegExp(`\\b(${cols})\\b`, "g"))) : []) {
        hits.push({ column: c[1], kind: "write", line: lineOf(text, m.index!) });
      }
      continue;
    }
    if (verb === "UPDATE") {
      const set = after.match(/\bSET\b([\s\S]*?)(?:\bWHERE\b|\bFROM\b|\bRETURNING\b|$)/i);
      for (const c of set ? Array.from(set[1].matchAll(new RegExp(`(?<![\\w.])(${cols})\\s*=`, "g"))) : []) {
        hits.push({ column: c[1], kind: "write", line: lineOf(text, m.index!) });
      }
    }
    if (!alias) {
      // An unaliased statement on the table: its bare column names are its own.
      const rest = verb === "UPDATE" ? after.replace(/\bSET\b[\s\S]*?(?=\bWHERE\b|\bFROM\b|\bRETURNING\b|$)/i, "") : w.text;
      for (const c of Array.from(rest.matchAll(new RegExp(`(?<![\\w."])(${cols})\\b(?!\\s*\\()`, "g")))) {
        hits.push({ column: c[1], kind: "read", line: lineOf(text, m.index!) });
      }
    }
  }
  for (const alias of Array.from(aliases)) qualified(alias);
  return hits;
}

// ── (1) frozen order columns ─────────────────────────────────────────────────

const FROZEN = Object.keys(FROZEN_ORDER_COLUMNS);
/** Names no other table has: any occurrence in code is a read of `orders`. */
const ORDERS_ONLY = FROZEN.filter((c) => /^(return_status|return_submitted_at|tracking_\w+)$/.test(c));

export function frozenOrderReads(source: string): Hit[] {
  const hits = sqlAccesses(source, "orders", FROZEN);
  const text = noLiterals(code(source));
  for (const m of Array.from(text.matchAll(new RegExp(`(?<![\\w])(${alt(ORDERS_ONLY)})\\b`, "g")))) {
    hits.push({ column: m[1], kind: "read", line: lineOf(text, m.index!) });
  }
  return hits;
}

// ── (2)(3) productsorder mirror columns ─────────────────────────────────────

const MIRROR = ["confirmed", "return_id", "action"] as const;
type Mirror = (typeof MIRROR)[number];

export function mirrorAccesses(source: string): Hit[] {
  const hits = sqlAccesses(source, "productsorder", MIRROR);
  const text = code(source);
  // Drizzle column references.
  for (const m of Array.from(text.matchAll(/\bproductsOrder\.(confirmed|return_id|action)\b/g))) {
    hits.push({ column: m[1], kind: "read", line: lineOf(text, m.index!) });
  }
  // Drizzle writes: `.update(productsOrder)…set({ … })`, `.insert(productsOrder).values({ … })`.
  for (const m of Array.from(text.matchAll(/\.(update|insert)\(productsOrder\)[\s\S]*?\.(set|values)\(\{/g))) {
    let depth = 1;
    let i = m.index! + m[0].length;
    while (i < text.length && depth > 0) depth += text[i] === "{" ? 1 : text[i] === "}" ? -1 : 0, (i += 1);
    const body = text.slice(m.index! + m[0].length, i);
    for (const c of Array.from(body.matchAll(/(?<![\w.])(confirmed|return_id|action)\s*:/g))) {
      hits.push({ column: c[1], kind: "write", line: lineOf(text, m.index!) });
    }
  }
  // Row properties: only productsorder has columns named `confirmed` and
  // `return_id` (`.action` is also submission_lines' — the agreement — so a
  // row's `.action` cannot be told apart by text and is not scanned). Text
  // inside a "…" string is no property access: cutover/preflight.ts names
  // other tables' columns there (`"column legacy_terms_approvals.return_id …"`).
  // A "…" string ends at the first quote that is not escaped (`\"` stays inside).
  const properties = noLiterals(text).replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
  for (const m of Array.from(properties.matchAll(/\.(confirmed|return_id)\b/g))) {
    hits.push({ column: m[1], kind: "read", line: lineOf(text, m.index!) });
  }
  return hits;
}

type Allowed = { read?: Mirror[]; write?: Mirror[]; why: string };

/**
 * Every file that reads or writes the mirror, and why. Writers of
 * `confirmed / return_id` are the confirmation transaction and cancellation
 * (plus the row's creation); everything else here only reads.
 */
export const MIRROR_ALLOWED: Record<string, Allowed> = {
  // ── writers ──
  [join("lib", "server", "submissionScope.ts")]: {
    write: ["confirmed", "return_id", "action"],
    why: "the Shopify-confirmation transaction projects the agreement (submission_lines) onto the rows; cancellation resets the cancelled submission's rows; both under the submission lock",
  },
  [join("lib", "parcels", "ops.ts")]: {
    write: ["confirmed", "return_id", "action"],
    why: "release-failed (§6): a failed submission's cancellation resets its rows under the R3-5 locks",
  },
  [join("lib", "server", "orderScope.ts")]: {
    read: ["confirmed", "action"],
    write: ["action"],
    why: "the wizard's DRAFT selection: writes action only on rows not yet confirmed",
  },
  [join("lib", "settlement", "lineAction.ts")]: {
    read: ["confirmed", "return_id", "action"],
    write: ["action"],
    why: "registration-ops set-line-action (R3-3 null-action repair): an operator's audited action on a legacy confirmed row with none",
  },
  [join("db", "repository.ts")]: {
    write: ["confirmed"],
    why: "the row's creation at portal lookup: its initial value (a line Shopify already changed is not returnable)",
  },
  // ── readers ──
  [join("lib", "basket.ts")]: {
    read: ["confirmed"],
    why: "the draft basket the portal prices: lines not yet in a return",
  },
  [join("lib", "parcels", "cutover.ts")]: {
    read: ["confirmed", "return_id"],
    why: "the cutover census and its postconditions (legacy rows)",
  },
  [join("lib", "parcels", "legacyParcel.ts")]: {
    read: ["confirmed", "return_id"],
    why: "legacy reconstruction: before submissions, the row was the only record",
  },
  [join("lib", "parcels", "receipt.ts")]: {
    read: ["return_id"],
    why: "receipt investigations name a legacy line's Shopify return (ledger row selection)",
  },
  [join("lib", "settlement", "legacy.ts")]: {
    read: ["confirmed", "return_id"],
    why: "legacy approvals (S3): the confirmed legacy row is the input",
  },
  [join("lib", "settlement", "legacyTerms.ts")]: {
    read: ["return_id"],
    why: "legacy reconstruction: the row's Shopify return",
  },
  [join("lib", "settlement", "admission.ts")]: {
    read: ["return_id"],
    why: "ledger row selection: a legacy line's return for its Shopify reads",
  },
  [join("lib", "settlement", "effectDecisions.ts")]: {
    read: ["confirmed"],
    why: "ledger row selection: an operator effect decision refuses a row still selected",
  },
  [join("lib", "submissionCancellation.ts")]: {
    read: ["return_id"],
    why: "cancellation lists the Shopify returns its rows carry, to cancel them",
  },
  [join("app", "[id]", "components", "productLineClient.tsx")]: {
    read: ["confirmed"],
    why: "the wizard shows a row already in a return as locked",
  },
  [join("app", "[id]", "components", "dialogForm.tsx")]: {
    read: ["confirmed"],
    why: "the wizard shows a row already in a return as locked",
  },
  [join("app", "[id]", "components", "secondWindowForm.tsx")]: {
    read: ["confirmed"],
    why: "the wizard's draft: rows not yet in a return",
  },
  [join("app", "[id]", "components", "summary", "summary.tsx")]: {
    read: ["confirmed"],
    why: "the wizard's draft summary: rows not yet in a return",
  },
  [join("app", "[id]", "windows", "lastWindow.tsx")]: {
    read: ["confirmed"],
    why: "the wizard's draft: rows not yet in a return",
  },
  // ── main #63 (rev 3 R6, merged in F4 Rev 6) ──
  [join("app", "[id]", "page.tsx")]: {
    read: ["confirmed"],
    why: "#63 R6: reads the persisted amounts only when the order has a confirmed line",
  },
  [join("lib", "server", "confirmedAmounts.ts")]: {
    read: ["confirmed"],
    why: "#63 R6: a confirmed line shows what was persisted for it (display only)",
  },
  [join("lib", "valuationDisplay.ts")]: {
    read: ["confirmed"],
    why: "#63 R6: a confirmed line is displayed from its persisted record, never priced",
  },
  [join("lib", "settlement", "legacyCensus.ts")]: {
    read: ["confirmed", "return_id"],
    why: "#63 D4 census (read-only): admission's legacy population, confirmed rows by their Shopify return",
  },
  // ── F4 merge Rev 7.1 change 3 ──
  [join("lib", "parcels", "dispositions.ts")]: {
    read: ["confirmed", "return_id"],
    why: "a row decision's target must equal the row as persisted (its Shopify return), and the evidence copies it; F-R4-1 no-shopify-return (plan 2026-12-24 M2) refuses an order with any row the confirmation transaction projected (confirmed)",
  },
};

const sortedSet = (xs: Iterable<string>) => Array.from(new Set(xs)).sort();

describe("frozen order columns (§9)", () => {
  it("the orders model does not carry them, and the list is the spec's", () => {
    const modelled = getTableConfig(orders).columns.map((c) => c.name);
    expect(modelled.filter((c) => FROZEN.includes(c))).toEqual([]);
    expect(sortedSet(FROZEN)).toEqual(
      sortedSet([
        "return_method", "return_submitted_at", "locator", "carrier", "carrier_url", "return_status",
        "tracking_submitted_at", "tracking_verified_at", "tracking_verified_by", "tracking_submission_id",
        "last_tracking_key", "last_tracking_locator", "stripe_payment_intent", "tracking_nudge_stage",
      ])
    );
  });

  it("no runtime code reads them by SQL outside lib/parcels/cutover.ts (and its frozen-lane reader)", () => {
    const files = ROOTS.flatMap(walk).filter((p) => p !== CUTOVER && p !== FROZEN_LANE && p !== SCHEMA);
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.flatMap((p) =>
      frozenOrderReads(readFileSync(p, "utf8")).map((h) => `${p}:${h.line}: ${h.column}`)
    );
    expect(offenders).toEqual([]);
  });

  it("the frozen-lane reader reads return_method and nothing else frozen", () => {
    expect(sortedSet(frozenOrderReads(readFileSync(FROZEN_LANE, "utf8")).map((h) => h.column))).toEqual(["return_method"]);
  });

  it("the cutover module is where they are read (the scanner sees it)", () => {
    const seen = sortedSet(frozenOrderReads(readFileSync(CUTOVER, "utf8")).map((h) => h.column));
    expect(seen).toEqual(expect.arrayContaining(["locator", "return_method", "last_tracking_key", "tracking_nudge_stage"]));
  });

  it("catches each read shape, and lets other tables' same-named columns through", () => {
    const n = (t: string) => frozenOrderReads(t).length;
    expect(n("sql`SELECT o.locator FROM orders o WHERE o.id = 1`")).toBe(1);
    expect(n("sql`SELECT x.carrier_url FROM foo f JOIN orders AS x ON x.id = f.order_id`")).toBe(1);
    expect(n("sql`SELECT locator, carrier FROM orders WHERE id = 1`")).toBe(2);
    expect(n("sql`SELECT orders.stripe_payment_intent FROM orders`")).toBe(1);
    expect(n("sql`UPDATE orders SET return_method = 'SELF' WHERE id = 1`")).toBe(1);
    expect(n("sql`SELECT 1 FROM foo WHERE tracking_nudge_stage > 0`")).toBe(1);
    // Other tables.
    expect(n("sql`SELECT r.locator, r.carrier FROM parcel_registrations r JOIN orders o ON o.id = r.order_id`")).toBe(0);
    expect(n("sql`SELECT s.return_method, s.stripe_payment_intent FROM return_submissions s`")).toBe(0);
    expect(n("sql`SELECT o.order_number, o.email FROM orders o`")).toBe(0);
    expect(n("sql`SELECT id FROM order_payments WHERE stripe_payment_intent = 'x'`")).toBe(0);
    expect(n("// the old orders.locator read")).toBe(0);
  });
});

describe("productsorder mirror columns (R11)", () => {
  const actual = () => {
    const out: Record<string, { read: string[]; write: string[] }> = {};
    for (const p of ROOTS.flatMap(walk)) {
      if (p === SCHEMA) continue;
      const hits = mirrorAccesses(readFileSync(p, "utf8"));
      if (hits.length === 0) continue;
      out[p] = {
        read: sortedSet(hits.filter((h) => h.kind === "read").map((h) => h.column)),
        write: sortedSet(hits.filter((h) => h.kind === "write").map((h) => h.column)),
      };
    }
    return out;
  };

  it("every reader and writer is the allow-list, exactly", () => {
    const expected = Object.fromEntries(
      Object.entries(MIRROR_ALLOWED).map(([p, a]) => [p, { read: sortedSet(a.read ?? []), write: sortedSet(a.write ?? []) }])
    );
    expect(actual()).toEqual(expected);
  });

  it("confirmed / return_id are written only by the confirmation, cancellation and row creation", () => {
    const writers = Object.entries(MIRROR_ALLOWED)
      .filter(([, a]) => (a.write ?? []).some((c) => c === "confirmed" || c === "return_id"))
      .map(([p]) => p)
      .sort();
    expect(writers).toEqual(
      [join("db", "repository.ts"), join("lib", "parcels", "ops.ts"), join("lib", "server", "submissionScope.ts")].sort()
    );
  });

  it("no agreement, settlement-decision or lifecycle module reads the draft action", () => {
    const actionReaders = Object.entries(MIRROR_ALLOWED)
      .filter(([, a]) => (a.read ?? []).includes("action"))
      .map(([p]) => p);
    for (const p of actionReaders) {
      expect(p).not.toMatch(/agreement|submissionProposal|selectionTerms|ledger|plan|lifecycle|autoApprove/);
    }
  });

  it("catches each shape", () => {
    const kinds = (t: string) => sortedSet(mirrorAccesses(t).map((h) => `${h.kind}:${h.column}`));
    expect(kinds("sql`SELECT p.id FROM productsorder p WHERE p.confirmed = true AND p.return_id IS NOT NULL`")).toEqual(
      ["read:confirmed", "read:return_id"]
    );
    expect(kinds("sql`UPDATE productsorder p SET action = NULL, confirmed = false WHERE p.id = 1`")).toEqual(
      ["write:action", "write:confirmed"].sort()
    );
    expect(kinds("sql`SELECT x.action FROM foo f JOIN productsorder x ON x.id = f.po`")).toEqual(["read:action"]);
    expect(kinds("db.update(productsOrder).set({ action: 'CAMBIO' }).where(eq(productsOrder.id, 1))")).toEqual(["write:action"]);
    expect(kinds("eq(productsOrder.confirmed, true)")).toEqual(["read:confirmed"]);
    expect(kinds("if (row.confirmed && row.return_id) {}")).toEqual(["read:confirmed", "read:return_id"]);
    // Not the mirror: the agreement's lines, an effect state, a comment.
    expect(kinds("sql`SELECT sl.action FROM submission_lines sl WHERE e.state = 'confirmed'`")).toEqual([]);
    expect(kinds("// productsorder.confirmed is a projection")).toEqual([]);
    // Nor is another table's column named inside a string; the same line's real access still is.
    expect(kinds('const facts = ["column legacy_terms_approvals.return_id text not null"];')).toEqual([]);
    expect(kinds('log("legacy_terms_approvals.return_id", row.return_id, row["x"].confirmed)')).toEqual(["read:confirmed", "read:return_id"]);
    expect(kinds('sql`SELECT "productsorder".return_id FROM "productsorder"`')).toEqual(["read:return_id"]);
    // An escaped quote does not end the string early (or late): the column named
    // inside stays inside, and a real access after the string is still caught.
    expect(kinds('const note = "the \\"legacy_terms_approvals.return_id\\" fact";')).toEqual([]);
    expect(kinds('log("a \\"quoted\\" word", row.return_id)')).toEqual(["read:return_id"]);
    expect(kinds('log("ends with a backslash \\\\", row.confirmed)')).toEqual(["read:confirmed"]);
  });
});
