// A person's extension of ONE order's return window (drizzle/0038). The portal
// reads it in every window check (lib/server/orderWindow.ts); an operator
// records it with scripts/extend-window.ts.
//
// The row is the decision: the order, the last Madrid day a return may start,
// why, and who approved it. A second decision for the same order is refused
// unless the operator says it replaces the first (`replace`), so a date is
// never rewritten by accident.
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
      SELECT order_id, order_name, to_char(returns_until, 'YYYY-MM-DD') AS returns_until, reason, approved_by, approved_at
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
  if (!d.reason.trim()) return "--reason is required";
  if (!d.approvedBy.trim()) return "--by is required";
  return null;
}

export type RecordOutcome =
  | { ok: true; written: boolean; previous: WindowExtension | null }
  | { ok: false; reason: string; previous: WindowExtension | null };

/**
 * Record the decision. Dry run unless `write`. With a row already there it is
 * refused unless `replace`, which overwrites it (the previous decision is
 * returned so the caller can print what it replaced).
 */
export async function recordWindowExtension(
  cap: WriteCapability,
  d: ExtensionDecision,
  opts: { write: boolean; replace: boolean }
): Promise<RecordOutcome> {
  const invalid = validateExtension(d);
  const previous = await readWindowExtension(d.orderId);
  if (invalid) return { ok: false, reason: invalid, previous };
  if (previous && !opts.replace) {
    return { ok: false, reason: `order ${d.orderName} already extended to ${previous.returnsUntil} by ${previous.approvedBy}; pass --replace to change it`, previous };
  }
  if (!opts.write) return { ok: true, written: false, previous };
  // The insert refuses a row that appeared since the read above unless
  // replacing, so two operators never silently overwrite each other.
  const conflict = opts.replace
    ? sql`ON CONFLICT (order_id) DO UPDATE SET order_name = EXCLUDED.order_name, returns_until = EXCLUDED.returns_until,
           reason = EXCLUDED.reason, approved_by = EXCLUDED.approved_by, approved_at = now()`
    : sql`ON CONFLICT (order_id) DO NOTHING`;
  const rows = rowsOf(
    await writeDb(cap).execute(sql`
      INSERT INTO return_window_extensions (order_id, order_name, returns_until, reason, approved_by)
      VALUES (${d.orderId}, ${d.orderName}, ${d.returnsUntil}::date, ${d.reason}, ${d.approvedBy})
      ${conflict}
      RETURNING order_id`)
  );
  if (rows.length === 0) return { ok: false, reason: `order ${d.orderName} was extended by someone else meanwhile; re-run to see it`, previous };
  return { ok: true, written: true, previous };
}
