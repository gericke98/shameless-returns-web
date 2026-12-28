// Does Amphora's stock cover a replacement? (FX plan rev 2, §#2.) Pure: the
// read comes from lib/server/amphoraStock.ts `readAvailable`, the open demand
// from lib/settlement/ledger.ts `openExchangeDemand`; this only does the sums.
//
// Identity is the SKU, the identifier both systems declare for a product
// (Amphora == Shopify variant SKU). Demand is summed PER SKU over every line
// mapped to it: two lines × 1 against 1 available is short, and so is one
// line × 2.
//
// Covered ⇔ available − earlier ≥ need, per SKU, where `earlier` is demand
// already promised (open exchange lines of earlier-accepted submissions). An
// unreadable stock read is a value of its own — never 0, never "enough" — and
// a structured one (`StockFailure`), never an error's text.
import { variantGid } from "@/lib/shopifyIds";

export type StockRow = { productId: string; locationId: string; available: number };

/**
 * Why stock could not be judged (review F9): a closed classification, the
 * identities it concerns (the variant or SKU asked for) and safe status
 * metadata — never an error's message or a response body, which can carry
 * customer details. The diagnostic detail is logged where the read failed
 * (lib/server/amphoraStock.ts), never carried in this value.
 */
export type StockFailure =
  | { kind: "amphora-not-configured" }
  | { kind: "amphora-http"; status: number }
  /** No HTTP answer: `class` is the error's library code or constructor name (lib/server/safeError.ts). */
  | { kind: "amphora-transport"; class: string }
  | { kind: "amphora-body" }
  | { kind: "shopify-skus"; class: string; status: number | null }
  | { kind: "bad-variant"; variant: string }
  | { kind: "no-sku"; variant: string }
  | { kind: "not-at-amphora" | "ambiguous" | "not-item" | "bad-count"; sku: string }
  /** Settlement's own preconditions for a stock judgement (stockGate, run). */
  | { kind: "no-submission"; submissionId: string }
  | { kind: "no-accepted-at"; submissionId: string }
  /** F4-3 R2-9: the caller's run Budget was spent before the read: nothing was asked, a wait. */
  | { kind: "budget-exhausted" };

/**
 * The failure as the one-token reason holds and alerts have always named it
 * (`amphora-http:503`, `not-at-amphora:<sku>`), built from the structured
 * fields only — never from error text.
 */
export function stockFailureReason(f: StockFailure): string {
  switch (f.kind) {
    case "amphora-not-configured":
    case "amphora-body":
    // The submission is named by the operation or hold the reason sits on.
    case "no-submission":
    case "no-accepted-at":
    case "budget-exhausted":
      return f.kind;
    case "amphora-http":
      return `amphora-http:${f.status}`;
    case "amphora-transport":
      return `amphora-transport:${f.class}`;
    case "shopify-skus":
      return `shopify-skus:${f.class}${f.status !== null ? `:${f.status}` : ""}`;
    case "bad-variant":
    case "no-sku":
      return `${f.kind}:${f.variant}`;
    default:
      return `${f.kind}:${f.sku}`;
  }
}

export type StockRead =
  | {
      ok: true;
      /** One row per SKU, at the warehouse that ships Shopify orders. */
      bySku: Map<string, StockRow>;
      /** Variant gid → its SKU, for every variant the read was asked about. */
      skuOf: Map<string, string>;
    }
  | { ok: false; failure: StockFailure };

/** One line asking for a replacement variant. */
export type DemandLine = { variantGid: string; quantity: number };

export type Shortfall = { sku: string; need: number; available: number; earlier: number };

export type Coverage = { ok: true } | { ok: false; short: Shortfall[] };

export type Assessment =
  | { kind: "covered" }
  | { kind: "short"; short: Shortfall[] }
  | { kind: "unreadable"; failure: StockFailure };

/** Units per SKU over these lines. A line whose variant has no SKU is a reason, not a zero. */
export function need(
  lines: readonly DemandLine[],
  skuOf: ReadonlyMap<string, string>
): { ok: true; bySku: Map<string, number> } | { ok: false; failure: StockFailure } {
  const bySku = new Map<string, number>();
  for (const line of lines) {
    // Either stored shape of a variant id (bare or gid) names the same variant.
    const sku = skuOf.get(variantGid(line.variantGid) ?? "");
    if (!sku) return { ok: false, failure: { kind: "no-sku", variant: line.variantGid } };
    bySku.set(sku, (bySku.get(sku) ?? 0) + line.quantity);
  }
  return { ok: true, bySku };
}

/** Covered ⇔ available − earlier ≥ need, for every SKU needed. */
export function covers(
  needed: ReadonlyMap<string, number>,
  available: ReadonlyMap<string, number>,
  earlier: ReadonlyMap<string, number>
): Coverage {
  const short: Shortfall[] = [];
  for (const [sku, units] of Array.from(needed)) {
    const have = available.get(sku) ?? 0;
    const promised = earlier.get(sku) ?? 0;
    if (have - promised < units) short.push({ sku, need: units, available: have, earlier: promised });
  }
  return short.length === 0 ? { ok: true } : { ok: false, short };
}

/**
 * The whole judgement: this basket against the read, net of earlier demand.
 * Earlier lines on SKUs this basket does not need cannot change the answer.
 */
export function assess(read: StockRead, basket: readonly DemandLine[], earlier: readonly DemandLine[]): Assessment {
  if (!read.ok) return { kind: "unreadable", failure: read.failure };
  const needed = need(basket, read.skuOf);
  if (!needed.ok) return { kind: "unreadable", failure: needed.failure };
  const promised = need(earlier, read.skuOf);
  if (!promised.ok) return { kind: "unreadable", failure: promised.failure };
  const available = new Map<string, number>();
  for (const sku of Array.from(needed.bySku.keys())) {
    const row = read.bySku.get(sku);
    if (!row) return { kind: "unreadable", failure: { kind: "not-at-amphora", sku } };
    available.set(sku, row.available);
  }
  const verdict = covers(needed.bySku, available, promised.bySku);
  return verdict.ok ? { kind: "covered" } : { kind: "short", short: verdict.short };
}
