// The D4 census (rev 3 R7, rev 3.1 #5): every legacy basket admission would
// still value, old terms next to V2's, and every row admission would hold
// before valuing it. READ-ONLY: database reads, Shopify reads (each return,
// each basket's exact variants, the ACTIVE offer list), never a write.
//
// It shares admission's own contract instead of restating it:
//   - population and grouping: lib/settlement/legacy.ts `admissionBasketOf`,
//     asked for every confirmed, unrefunded row that no accepted submission
//     and no standing reconciliation record covers;
//   - eligibility: lib/settlement/legacyTerms.ts `legacyEligibility`;
//   - V2 terms: `legacyValuedTerms`, over the same basket.
// So a mixed-tender return, a foreign return or a row with no return
// identity is listed with the hold admission gives it, never priced.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { Tender } from "@/lib/agreement";
import type { OrderItem, Product } from "@/types";
import { admissionBasketOf } from "./legacy";
import { legacyEligibility, legacyValuedTerms, type LegacyDeps } from "./legacyTerms";
import { compareLegacyBasket, type BasketComparison } from "./legacyTermsCompare";

export type CensusDeps = LegacyDeps & {
  /** The ACTIVE offer list: the OLD code's only source of facts. */
  catalogue: () => Promise<Product[]>;
};

/** An eligible basket: both terms, side by side. */
export type CensusBasket = {
  orderId: string;
  orderNumber: string | null;
  returnId: string;
  productsorderIds: number[];
  tender: Tender;
  comparison: BasketComparison;
};

/** Rows admission holds before valuing them, with the hold it gives. Ids are productsorder ids. */
export type CensusException = {
  orderId: string;
  returnId: string | null;
  productsorderIds: number[];
  held: string;
};

export type Census = { baskets: CensusBasket[]; exceptions: CensusException[] };

/**
 * The rows admission could still be asked to value: confirmed, not refunded,
 * in no accepted submission (by their CURRENT return line, as
 * lib/settlement/ledger.ts `submissionOfRow`) and in no standing
 * reconciliation record. Rows with no action or no return identity stay in:
 * admission holds them, and the census lists that hold.
 */
async function populationOf(orderId?: string): Promise<Array<{ id: number; orderId: string; returnId: string | null }>> {
  const result: any = await readQuery(sql`
    SELECT p.id, p.order_id, p.return_id
      FROM productsorder p
     WHERE p.confirmed IS TRUE
       AND p.refunded IS NOT TRUE
       ${orderId ? sql`AND p.order_id = ${orderId}` : sql``}
       AND NOT EXISTS (
             SELECT 1 FROM submission_lines sl
               JOIN return_submissions s ON s.id = sl.submission_id
              WHERE sl.productsorder_id = p.id
                AND s.state = 'accepted'
                AND sl.return_line_item_id IS NOT NULL
                AND sl.return_line_item_id = p.return_line_item_id)
       AND NOT EXISTS (
             SELECT 1 FROM settlement_operations o
               JOIN return_submissions s ON s.id = o.submission_id AND s.state = 'reconciled'
              WHERE o.state <> 'rejected'
                AND p.id = ANY(o.members))
     ORDER BY p.order_id, p.id`);
  return (result?.rows ?? result ?? []).map((r: any) => ({
    id: Number(r.id),
    orderId: String(r.order_id),
    returnId: r.return_id === null || r.return_id === undefined ? null : String(r.return_id),
  }));
}

export async function legacyCensus(deps: CensusDeps, opts: { orderId?: string } = {}): Promise<Census> {
  const population = await populationOf(opts.orderId);
  const baskets: CensusBasket[] = [];
  const exceptions: CensusException[] = [];
  if (population.length === 0) return { baskets, exceptions };

  const catalogue = await deps.catalogue();
  const feeTable = await deps.feeTable();
  const covered = new Set<number>();
  for (const row of population) {
    if (covered.has(row.id)) continue;
    const found = await admissionBasketOf(row.orderId, row.id);
    if (!found.ok) {
      covered.add(row.id);
      exceptions.push({ orderId: row.orderId, returnId: row.returnId, productsorderIds: [row.id], held: found.held });
      continue;
    }
    const ids = found.basket.map((r) => r.id).sort((a, b) => a - b);
    for (const id of ids) covered.add(id);
    const returnId = String(found.basket[0].return_id);

    const eligible = await legacyEligibility(found.basket);
    if (!eligible.ok) {
      exceptions.push({ orderId: row.orderId, returnId, productsorderIds: ids, held: eligible.held });
      continue;
    }
    const current = await legacyValuedTerms(found.order, found.basket, eligible.value, { ...deps, feeTable: async () => feeTable });
    baskets.push({
      orderId: row.orderId,
      orderNumber: found.order.orderNumber ?? null,
      returnId,
      productsorderIds: ids,
      tender: eligible.value.tender,
      comparison: compareLegacyBasket({
        order: found.order as any,
        basket: found.basket as unknown as OrderItem[],
        all: found.all as unknown as OrderItem[],
        catalogue,
        feeTable,
        tender: eligible.value.tender,
        current,
      }),
    });
  }
  return { baskets, exceptions };
}
