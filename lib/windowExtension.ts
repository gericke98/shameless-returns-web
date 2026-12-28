// A person's extension of ONE order's return window (drizzle/0038). The portal
// reads it in every window check (lib/server/orderWindow.ts); an operator
// records it with scripts/extend-window.ts.
//
// The row is the decision: the order, the last Madrid day a return may start,
// why, who approved it, and its revision. A second decision for the same order
// is refused unless the operator names the revision it replaces, and the
// update applies only while that revision is still the one stored, so two
// people never silently overwrite each other.
//
// NOT "use server". Moves no money, sends nothing.
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type WindowExtension = {
  orderId: string;
  orderName: string;
  returnsUntil: string;
  reason: string;
  approvedBy: string;
  approvedAt: Date;
  revision: number;
};

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date written YYYY-MM-DD (rejects 2027-02-30). */
export function isCalendarDate(ymd: string): boolean {
  if (!YMD.test(ymd)) return false;
  const d = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

/** The extension recorded for a Shopify order id, or null. */
export async function readWindowExtension(orderId: string): Promise<WindowExtension | null> {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT order_id, order_name, to_char(returns_until, 'YYYY-MM-DD') AS returns_until, reason, approved_by, approved_at, revision
        FROM return_window_extensions WHERE order_id = ${orderId}`)
  );
  if (!row) return null;
  return {
    orderId: row.order_id,
    orderName: row.order_name,
    returnsUntil: row.returns_until,
    reason: row.reason,
    approvedBy: row.approved_by,
    approvedAt: new Date(row.approved_at),
    revision: Number(row.revision),
  };
}

export type ExtensionDecision = {
  orderId: string;
  orderName: string;
  returnsUntil: string;
  reason: string;
  approvedBy: string;
};

/** Why a decision cannot be recorded, or null when it can. */
export function validateExtension(d: ExtensionDecision): string | null {
  if (!/^\d+$/.test(d.orderId)) return `order id "${d.orderId}" is not a Shopify order id`;
  if (!d.orderName.trim()) return "the order number is missing";
  if (!isCalendarDate(d.returnsUntil)) return `--until "${d.returnsUntil}" is not a date (YYYY-MM-DD)`;
  if (!/\S/.test(d.reason)) return "--reason is required";
  if (!/\S/.test(d.approvedBy)) return "--by is required";
  return null;
}

export type RecordOutcome =
  | { ok: true; written: boolean; previous: WindowExtension | null }
  | { ok: false; reason: string; previous: WindowExtension | null };

/**
 * Record the decision. Dry run unless `write`.
 *   replaces: undefined  a FIRST decision; refused if the order already has one.
 *   replaces: n          replaces revision n, and only while n is still stored
 *                        (the new row is revision n + 1).
 * Invalid input is refused before anything is read.
 */
export async function recordWindowExtension(
  cap: WriteCapability,
  d: ExtensionDecision,
  opts: { write: boolean; replaces?: number }
): Promise<RecordOutcome> {
  const invalid = validateExtension(d);
  if (invalid) return { ok: false, reason: invalid, previous: null };
  if (opts.replaces !== undefined && !(Number.isInteger(opts.replaces) && opts.replaces > 0)) {
    return { ok: false, reason: `--replaces ${opts.replaces} is not a revision number`, previous: null };
  }
  const previous = await readWindowExtension(d.orderId);
  const stale = (now: WindowExtension | null) =>
    now
      ? `order ${d.orderName} is extended to ${now.returnsUntil} by ${now.approvedBy} (revision ${now.revision}); to change it pass --replaces ${now.revision}`
      : `order ${d.orderName} has no extension to replace; drop --replaces`;
  if (opts.replaces === undefined ? previous !== null : previous?.revision !== opts.replaces) {
    return { ok: false, reason: stale(previous), previous };
  }
  if (!opts.write) return { ok: true, written: false, previous };
  // ONE statement decides: a first decision inserts only if no row exists; a
  // replacement updates only the revision it names. A row that changed since
  // the read above makes it write nothing, and the caller is told so.
  const statement =
    opts.replaces === undefined
      ? sql`INSERT INTO return_window_extensions (order_id, order_name, returns_until, reason, approved_by)
            VALUES (${d.orderId}, ${d.orderName}, ${d.returnsUntil}::date, ${d.reason}, ${d.approvedBy})
            ON CONFLICT (order_id) DO NOTHING RETURNING order_id`
      : sql`UPDATE return_window_extensions
               SET order_name = ${d.orderName}, returns_until = ${d.returnsUntil}::date, reason = ${d.reason},
                   approved_by = ${d.approvedBy}, approved_at = now(), revision = revision + 1
             WHERE order_id = ${d.orderId} AND revision = ${opts.replaces}
            RETURNING order_id`;
  const rows = rowsOf(await writeDb(cap).execute(statement));
  if (rows.length === 0) {
    const now = await readWindowExtension(d.orderId);
    return { ok: false, reason: `changed meanwhile — ${stale(now)}`, previous: now };
  }
  return { ok: true, written: true, previous };
}
