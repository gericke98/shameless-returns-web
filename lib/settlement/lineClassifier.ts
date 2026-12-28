/**
 * F-R4-6 (plan 2026-12-24 M6): the one per-line classification of
 * scripts/reconcile-legacy.ts, with its Shopify reads fetched once each.
 *
 * The census run classifies its whole population through it; the approval
 * invocation (`--approve-file` on the residual census) classifies ONLY the rows
 * its file decides fresh, inside `runResidualApprovals`'s `fresh` — a persisted
 * group resumes with no read at all. Same reads, same classification, same
 * caches: what an approval is checked against is the published run's row
 * (censusRowOf), not a second census.
 */
import type { Classification, LineFacts, LineReads, Read, SharedIdentity } from "@/lib/settlement/reconcile";
import { afterOperatorRejection, classifyLine, nullActionDiagnostics, readsNeeded } from "@/lib/settlement/reconcile";

type R<T> = Promise<Read<T>>;
type ExchangeOrders = NonNullable<LineReads["exchangeOrders"]> extends Read<infer T> ? T : never;

export type LineClassifierDeps = {
  readReturnEvidence: (returnGid: string) => R<NonNullable<LineReads["ret"]> extends Read<infer T> ? T : never>;
  readRootRefunds: (rootOrderId: string) => R<NonNullable<LineReads["rootRefunds"]> extends Read<infer T> ? T : never>;
  readGiftCard: (giftCardId: string) => R<NonNullable<LineReads["giftCard"]> extends Read<infer T> ? T : never>;
  readExchangeOrders: (orderNumber: string) => R<ExchangeOrders>;
  /** The root order of a (possibly replacement) order; throws when unresolvable. */
  rootOf: (orderId: string) => Promise<string>;
  shared: SharedIdentity;
  rejected: { has(productsorderId: number): boolean };
  swapCandidates: { has(productsorderId: number): boolean };
  describeError: (e: unknown) => string;
};

export type ClassifiedLine<L extends LineFacts = LineFacts> = {
  line: L;
  c: Classification;
  customerGid: string | null;
  detail: string[];
};

/** A memoized classifier: each line once, each Shopify read once across lines. */
export function lineClassifier<L extends LineFacts>(deps: LineClassifierDeps) {
  const returnReads = new Map<string, Read<any>>();
  const rootReads = new Map<string, Read<any>>();
  const exchangeReads = new Map<string, Read<ExchangeOrders>>();
  const done = new Map<number, ClassifiedLine<L>>();
  const exchangeOrdersOf = async (orderNumber: string) => {
    if (!exchangeReads.has(orderNumber)) exchangeReads.set(orderNumber, await deps.readExchangeOrders(orderNumber));
    return exchangeReads.get(orderNumber)!;
  };

  const classify = async (line: L): Promise<ClassifiedLine<L>> => {
    const seen = done.get(line.productsorderId);
    if (seen) return seen;
    const r: LineReads = { ret: { ok: false, error: "no return on the line" } };
    if (line.returnId) {
      if (!returnReads.has(line.returnId)) returnReads.set(line.returnId, await deps.readReturnEvidence(line.returnId));
      r.ret = returnReads.get(line.returnId)!;
    }
    const need = readsNeeded(line);
    const detail: string[] = [];
    if (need.rootRefunds) {
      try {
        const root = await deps.rootOf(line.orderId);
        if (!rootReads.has(root)) rootReads.set(root, await deps.readRootRefunds(root));
        r.rootRefunds = rootReads.get(root)!;
      } catch (e) {
        r.rootRefunds = { ok: false, error: `root unresolvable: ${deps.describeError(e)}` };
      }
    }
    if (need.giftCard && line.giftCardId) r.giftCard = await deps.readGiftCard(line.giftCardId);
    if (need.exchangeOrders) r.exchangeOrders = await exchangeOrdersOf(line.orderNumber);
    let c = classifyLine(line, r, deps.shared);
    if (deps.rejected.has(line.productsorderId)) c = afterOperatorRejection(c);
    // R5: a settled null-action line is listed with what Shopify shows for it.
    if (c.cls === "null-action") {
      if (!r.exchangeOrders) r.exchangeOrders = await exchangeOrdersOf(line.orderNumber);
      const d = nullActionDiagnostics(line, r.ret, r.exchangeOrders);
      detail.push(`refunds naming the line: ${d.refunds}`, `exchange orders: ${d.exchangeOrders}`, `native exchange lines: ${d.nativeExchangeLines}`);
    }
    if (deps.swapCandidates.has(line.productsorderId)) detail.push("already recorded paid (exchange order); listed for R2");
    const ret = r.ret.ok ? r.ret.value : null;
    const out: ClassifiedLine<L> = { line, c, customerGid: ret?.order?.customer?.id ?? null, detail };
    done.set(line.productsorderId, out);
    return out;
  };

  /** Every line classified so far, in classification order. */
  const classified = (): ClassifiedLine<L>[] => Array.from(done.values());
  /** The return read a classification used (the write path's ownership check reads the same one). */
  const returnReadOf = (returnGid: string): Read<any> | undefined => returnReads.get(returnGid);
  return { classify, classified, returnReadOf };
}
