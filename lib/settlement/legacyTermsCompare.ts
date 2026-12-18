// Rev 3 R7 / rev 3.1 #5: before the deploy, every legacy basket that legacy
// admission would still value (confirmed rows with no submission) is shown
// with its terms under the OLD code and under V2, side by side. Read-only and
// pure: the V2 side is admission's own result for the basket
// (lib/settlement/legacyTerms.ts `legacyValuedTerms`), computed by the census
// (lib/settlement/legacyCensus.ts) over the basket admission itself builds.
//
// The OLD model is reproduced here, labelled historical, for this comparison
// only (as lib/exchangeOverchargeAudit.ts keeps its own): the ACTIVE offer
// list as the only source of price, owner and weight; an original missing
// from it priced at the order's MEDIAN depth, or at list; a replacement
// missing from it priced at the PAID price; a missing weight counted as
// 500 g. Nothing outside this comparison may import it.
//
// NOT "use server".
import { buildAgreement, type Agreement, type Tender } from "@/lib/agreement";
import type { ValuedLine } from "@/lib/basket";
import { feeLegsForOrder } from "@/lib/feeLegs";
import { resolveFee, type FeeTable } from "@/lib/fees";
import type { OrderAddressFields } from "@/lib/deliveryAddress";
import { variantGid } from "@/lib/shopifyIds";
import type { LegacyHold, LegacyTerms } from "./legacyTerms";
// The weight the old code assumed for a variant it could not weigh: historical, never a money input.
import { HISTORICAL_FALLBACK_ITEM_GRAMS } from "@/lib/exchangeOverchargeAudit";
import type { OrderItem, Product } from "@/types";


export type HistoricalBasis = "paid" | "ratio" | "median" | "none";

/** The fields of a basket's terms the comparison shows (R7: weight, both legs, tender, payout). */
export type TermsView = {
  grams: number;
  returnLegCents: number;
  outboundLegCents: number;
  chargedFeeCents: number;
  tender: Tender;
  netCents: number;
  owedCents: number;
  stripeChargeCents: number;
  lines: Array<{ id: number; action: string; returnedCents: number; replacementCents: number }>;
};

export type BasketComparison = {
  old: TermsView & { bases: Record<number, HistoricalBasis> };
  /** V2's terms, or the typed hold admission refuses the basket with and EVERY failing line (D4). */
  current: { ok: true; terms: TermsView } | { ok: false; held: string; failures: string[] };
  /** Any shown field differs, or V2 holds it. Equal terms still go to D4 (rev 3.1 #5). */
  differs: boolean;
};

type Order = OrderAddressFields & { returnMethod: string | null };

function viewOf(agreement: Agreement, grams: number): TermsView {
  return {
    grams,
    returnLegCents: agreement.returnLegCents,
    outboundLegCents: agreement.outboundLegCents,
    chargedFeeCents: agreement.chargedFeeCents,
    tender: agreement.tender,
    netCents: agreement.netCents,
    owedCents: agreement.owedCents,
    stripeChargeCents: agreement.stripeChargeCents,
    lines: agreement.lines.map((l) => ({
      id: l.id,
      action: l.action,
      returnedCents: l.returnedCents,
      replacementCents: l.replacementCents,
    })),
  };
}

function termsOf(
  order: Order,
  feeTable: FeeTable,
  tender: Tender,
  valued: { lines: readonly ValuedLine[]; hasItems: boolean; netAmount: number; grams: number }
): Agreement {
  const fee = resolveFee(feeLegsForOrder(feeTable, order), valued);
  const built = buildAgreement({
    lines: valued.lines,
    returnLegCents: fee.returnLegCents,
    outboundLegCents: fee.outboundLegCents,
    feeCents: fee.feeCents,
    selfBooked: order.returnMethod === "SELF",
    tender,
  });
  // A read-only report: terms that do not fit an integer column (rev 4.5 F2)
  // have no view to compare, so the report stops and says so.
  if (!built.ok) throw new Error(`historical terms refused: ${built.reason}`);
  return built.agreement;
}

/** The old code's valuation of `basket`, its median taken over every row of the order (`all`), as legacyTerms did. */
export function historicalValuation(basket: readonly OrderItem[], all: readonly OrderItem[], catalogue: readonly Product[]) {
  const price = new Map<string, number>();
  const owner = new Map<string, string>();
  const grams = new Map<string, number | null | undefined>();
  for (const product of catalogue) {
    const bareProduct = product.id.split("/").pop() ?? "";
    for (const edge of product.variants.edges) {
      const key = variantGid(edge.node.id);
      if (!key) continue;
      const p = parseFloat(edge.node.price);
      if (Number.isFinite(p)) price.set(key, p);
      owner.set(key, bareProduct);
      grams.set(key, edge.node.grams);
    }
  }
  const key = (id: string | null | undefined) => variantGid(id);
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const ratioOf = (line: OrderItem): number | null => {
    const paid = parseFloat(String(line.price));
    const k = key(line.variant_id);
    const list = k ? price.get(k) ?? null : null;
    if (!Number.isFinite(paid) || list === null || list <= 0) return null;
    const r = paid / list;
    return r > 0 ? Math.min(1, r) : null;
  };
  const ratios = all.map(ratioOf).filter((r): r is number => r !== null).sort((a, b) => a - b);
  const mid = Math.floor(ratios.length / 2);
  const median = ratios.length === 0 ? null : ratios.length % 2 === 1 ? ratios[mid] : (ratios[mid - 1] + ratios[mid]) / 2;

  const bases: Record<number, HistoricalBasis> = {};
  const lines: ValuedLine[] = basket.map((item) => {
    const id = Number(item.id);
    const quantity = Math.max(1, Number(item.quantity) || 1);
    const returnedCents = Math.round((parseFloat(String(item.price ?? "")) || 0) * quantity * 100);
    if (item.action !== "CAMBIO") {
      return { id, action: String(item.action), quantity, returnedCents, replacementCents: 0 };
    }
    const paid = round2(parseFloat(String(item.price)) || 0);
    const nk = key(item.new_variant_id);
    let basis: HistoricalBasis;
    let unit: number;
    if (!nk || (owner.get(nk) ?? null) === String(item.productId) || !price.has(nk)) {
      basis = "paid";
      unit = paid;
    } else {
      const list = price.get(nk)!;
      const own = ratioOf(item);
      if (own !== null) [basis, unit] = ["ratio", round2(list * own)];
      else if (median !== null) [basis, unit] = ["median", round2(list * median)];
      else [basis, unit] = ["none", round2(list)];
    }
    bases[id] = basis;
    const replacementCents = basis === "paid" ? returnedCents : Math.round(round2(unit) * 100) * quantity;
    return { id, action: "CAMBIO", quantity, returnedCents, replacementCents };
  });
  const returned = lines.reduce((s, l) => s + l.returnedCents, 0);
  const replacement = lines.reduce((s, l) => s + l.replacementCents, 0);
  const parcel = basket.reduce((sum, item) => {
    const k = key(item.variant_id);
    const g = (k ? grams.get(k) : undefined) ?? HISTORICAL_FALLBACK_ITEM_GRAMS;
    return sum + g * Math.max(1, Number(item.quantity) || 1);
  }, 0);
  return {
    lines,
    bases,
    hasItems: lines.length > 0,
    netAmount: (returned - replacement) / 100,
    grams: parcel,
  };
}

/** One refused line as the census lists it: `<productsorder id>:<role>:<reason>[:<variant>]`. */
export function failureLabel(f: NonNullable<LegacyHold["failures"]>[number]): string {
  const { role, reason, variantId } = f.failure;
  return [f.id, role, reason, ...(variantId === null ? [] : [variantId])].join(":");
}

/**
 * One ELIGIBLE legacy basket — the rows admission itself groups, one Shopify
 * return, one tender — under the old code and under V2. `all` is every row
 * of the order (the old median's population); `current` is admission's own
 * result for the same basket (`legacyValuedTerms`).
 */
export function compareLegacyBasket(input: {
  order: Order;
  basket: readonly OrderItem[];
  all: readonly OrderItem[];
  catalogue: readonly Product[];
  feeTable: FeeTable;
  tender: Tender;
  current: { ok: true; terms: LegacyTerms; grams: number } | LegacyHold;
}): BasketComparison {
  const { order, basket, feeTable, tender } = input;
  const old = historicalValuation(basket, input.all, input.catalogue);
  const oldView = { ...viewOf(termsOf(order, feeTable, tender, old), old.grams), bases: old.bases };

  const current: BasketComparison["current"] = input.current.ok
    ? { ok: true, terms: viewOf(input.current.terms.agreement, input.current.grams) }
    : { ok: false, held: input.current.held, failures: (input.current.failures ?? []).map(failureLabel) };

  const strip = ({ bases: _b, ...rest }: typeof oldView) => rest;
  const differs = !current.ok || JSON.stringify(strip(oldView)) !== JSON.stringify(current.terms);
  return { old: oldView, current, differs };
}
