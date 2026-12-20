// Reviewed disposition decisions for tests (lib/parcels/dispositions.ts): a
// row decision is built from the row as persisted — exactly what a person
// would copy into the decision file — with a fresh stable decision id.
import { randomUUID } from "node:crypto";
import type { DispositionDecision, DispositionTarget } from "@/lib/parcels/dispositions";

type Q = { query: (text: string, params?: any[]) => Promise<any> };

export const decisionOf = (
  target: DispositionTarget,
  disposition: string,
  extra: Partial<Pick<DispositionDecision, "facts" | "note" | "decided_by" | "decided_on" | "decision_id">> = {}
): DispositionDecision => ({
  decision_id: extra.decision_id ?? randomUUID(),
  target,
  disposition,
  decided_by: extra.decided_by ?? "santi",
  decided_on: extra.decided_on ?? "2026-12-18",
  facts: extra.facts ?? {},
  note: extra.note ?? "test",
});

/** A row target exactly as the row is persisted. */
export async function rowTarget(pg: Q, productsorderId: number): Promise<DispositionTarget> {
  const {
    rows: [r],
  } = await pg.query(`SELECT id, order_id, return_id, return_line_item_id, quantity FROM productsorder WHERE id = $1`, [productsorderId]);
  if (!r) throw new Error(`no row ${productsorderId}`);
  return {
    kind: "row",
    productsorder_id: Number(r.id),
    order_id: String(r.order_id),
    shopify_return_gid: r.return_id ?? null,
    return_line_item_gid: r.return_line_item_id ?? null,
    quantity: Number(r.quantity),
  };
}

export async function rowDecision(pg: Q, productsorderId: number, disposition: string, extra: Parameters<typeof decisionOf>[2] = {}) {
  return decisionOf(await rowTarget(pg, productsorderId), disposition, extra);
}

/** The file text `registration-ops dispose --decision` reads. */
export const fileOf = (...decisions: DispositionDecision[]) => JSON.stringify(decisions.length === 1 ? decisions[0] : decisions);
