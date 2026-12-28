import "server-only";
// The replacements a LEGACY acceptance writer hands the hold start statement
// (lib/stockHolds/start.ts): each exchange line's replacement variant and its
// SKU, read on the lifecycle's own authoritative client (variantSkus: a read
// that cannot establish the SKU throws — nothing is written on a guess).
//
// A replacement Shopify authoritatively answers with no SKU (a discontinued
// variant of an old order) cannot be held at Amphora: that line gets no hold
// and is reported to ops — the writer is not refused, because the legacy
// acceptance records a return that already exists. The line still counts as
// open demand, and settlement's own stock check decides its replacement order.
// (The lifecycle's own acceptance refuses instead: lib/lifecycle/agreementCheck.ts.)
import { readVariantSkus } from "@/lib/lifecycle/variantSkus";
import { variantNumericId } from "@/lib/shopifyIds";
import type { Replacement } from "./start";

export async function replacementsOf(
  lines: ReadonlyArray<{ productsorderId: number; action: string | null; newVariantId: string | null }>
): Promise<
  | { ok: true; replacements: Replacement[]; noSku: Array<{ productsorderId: number; variantId: string }> }
  | { ok: false; error: string }
> {
  const exchanges = lines.filter((l) => l.action === "CAMBIO" && l.newVariantId);
  if (exchanges.length === 0) return { ok: true, replacements: [], noSku: [] };
  const numeric = (id: string) => variantNumericId(id) ?? "";
  // Rev 5 R5-2a: a SKU read that could not answer is the caller's typed
  // refusal — never "no SKU" (authoritative absence stays `noSku`).
  const read = await readVariantSkus(exchanges.map((l) => numeric(String(l.newVariantId))));
  if (!read.ok) return { ok: false, error: read.error };
  const replacements: Replacement[] = [];
  const noSku: Array<{ productsorderId: number; variantId: string }> = [];
  for (const l of exchanges) {
    const variantId = String(l.newVariantId);
    const sku = read.skus[numeric(variantId)];
    if (sku) replacements.push({ productsorderId: l.productsorderId, variantId, sku });
    else noSku.push({ productsorderId: l.productsorderId, variantId });
  }
  return { ok: true, replacements, noSku };
}

/** The ops alert for exchange lines a legacy acceptance could not hold (no SKU). */
export function noSkuAlert(orderId: string, noSku: ReadonlyArray<{ productsorderId: number; variantId: string }>) {
  return {
    dedupeKey: `stock-hold-no-sku:${orderId}:${noSku.map((n) => n.productsorderId).join(",")}`,
    subject: `[returns] EXCHANGE NOT HELD AT AMPHORA — replacement has no SKU — order ${orderId}`,
    body: [
      `An accepted exchange's replacement could not be held at Amphora: Shopify gives its variant no SKU.`,
      ``,
      ...noSku.map((n) => `  row ${n.productsorderId}: replacement ${n.variantId}`),
      ``,
      `Nothing holds the unit. Fix the variant's SKU, or decide the exchange by hand; settlement's`,
      `stock check refuses the replacement order while the SKU is missing.`,
    ].join("\n"),
  };
}
