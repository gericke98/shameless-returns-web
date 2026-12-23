/**
 * F-B8R3-4: the ONE definition of a SETTLED productsorder row — settled
 * before the ledger (`refunded`), or by a `done` settlement operation that
 * names it (its received unit is spent). Shared by the approval writer
 * (lib/settlement/legacy.ts, its read and its revalidation under locks), the
 * legacy parcel writer (lib/parcels/legacyParcel.ts) and the residual census
 * (scripts/reconcile-legacy.ts), so the census never offers for payment a row
 * the approval writer refuses (`unsettled-row`).
 */
import { sql, type SQL } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { idListOf } from "./legacyTerms";

/** The settled predicate for the productsorder row aliased `p`. */
export const settledRow = (p: SQL) => sql`(${p}.refunded IS TRUE
  OR EXISTS (SELECT 1 FROM settlement_operations settled_op WHERE settled_op.state = 'done' AND ${p}.id = ANY (settled_op.members)))`;

/** Which of `ids` are settled now (`settledRow`). */
export async function settledRows(ids: number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const result: any = await readQuery(sql`SELECT p.id FROM productsorder p WHERE p.id IN ${idListOf(ids)} AND ${settledRow(sql`p`)}`);
  return new Set((result?.rows ?? result ?? []).map((r: any) => Number(r.id)));
}
