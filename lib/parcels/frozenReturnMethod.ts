import "server-only";
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";

// Its own module so that the legacy writers (legacyParcel, legacyTerms) and
// the cutover phases (cutover.ts) can both read it without a value-import
// cycle between cutover.ts and legacyParcel.ts.

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/**
 * The lane a legacy order recorded before cutover: `orders.return_method`,
 * FROZEN (§9 — no writer; this module is its one reader). The legacy
 * reconstruction (legacyTerms) prices and labels a legacy submission with it.
 */
export async function withFrozenReturnMethod<T extends { id: string }>(order: T): Promise<T & { frozenReturnMethod: string | null }> {
  const [row] = rowsOf(await readQuery(sql`SELECT return_method FROM orders WHERE id = ${order.id}`));
  return { ...order, frozenReturnMethod: row?.return_method == null ? null : String(row.return_method) };
}
