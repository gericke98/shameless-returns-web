import { describe, expect, it } from "vitest";
import { lineClassifier, type LineClassifierDeps } from "@/lib/settlement/lineClassifier";
import { sharedIdentity, type LineFacts } from "@/lib/settlement/reconcile";

// F-R4-6 (plan 2026-12-24 M6): the approval invocation classifies only the rows
// it decides; each Shopify read is made once; a line is classified once.

const line = (id: number, over: Partial<LineFacts> = {}): LineFacts => ({
  productsorderId: id,
  orderId: "100",
  orderNumber: "#100",
  returnId: `gid://shopify/Return/${id}`,
  returnLineItemId: `gid://shopify/ReturnLineItem/${id}`,
  lineItemId: String(700 + id),
  action: "DEVOLUCIÓN",
  newVariantId: null,
  credit: false,
  refunded: false,
  settled: false,
  price: "50.00",
  quantity: 1,
  giftCardId: null,
  isReplacement: false,
  ...over,
});

const counting = (lines: LineFacts[]) => {
  const calls: string[] = [];
  const deps: LineClassifierDeps = {
    readReturnEvidence: async (gid) => {
      calls.push(`ret:${gid}`);
      return {
        ok: true,
        value: {
          id: gid,
          status: "CLOSED",
          order: { id: "gid://shopify/Order/100", presentmentCurrencyCode: "EUR", customer: { id: "gid://shopify/Customer/1" } },
          exchangeLineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
          refunds: { pageInfo: { hasNextPage: false }, nodes: [] },
        } as any,
      };
    },
    readRootRefunds: async (root) => (calls.push(`root:${root}`), { ok: false, error: "unused" }),
    readGiftCard: async (id) => (calls.push(`gc:${id}`), { ok: false, error: "unused" }),
    readExchangeOrders: async (n) => (calls.push(`ex:${n}`), { ok: true, value: { truncated: false, nodes: [] } }),
    rootOf: async (id) => id,
    shared: sharedIdentity(lines),
    rejected: new Set(),
    swapCandidates: new Set(),
    describeError: String,
  };
  return { calls, deps };
};

describe("lineClassifier (M6)", () => {
  it("classifies only the lines asked for, reading only their evidence", async () => {
    const population = [line(1), line(2), line(3)];
    const { calls, deps } = counting(population);
    const k = lineClassifier(deps);
    const out = await k.classify(population[1]);
    expect(out.c.cls).toBe("unpaid");
    expect(calls).toEqual(["ret:gid://shopify/Return/2"]);
    expect(k.classified().map((o) => o.line.productsorderId)).toEqual([2]);
  });

  it("a line is classified once and a shared return is read once", async () => {
    const a = line(1, { returnId: "gid://shopify/Return/9" });
    const b = line(2, { returnId: "gid://shopify/Return/9" });
    const { calls, deps } = counting([a, b]);
    const k = lineClassifier(deps);
    const first = await k.classify(a);
    expect(await k.classify(a)).toBe(first);
    await k.classify(b);
    expect(calls).toEqual(["ret:gid://shopify/Return/9"]);
    expect(k.classified()).toHaveLength(2);
  });

  it("nothing asked, nothing read (a persisted approval group resumes with no read)", async () => {
    const { calls, deps } = counting([line(1)]);
    const k = lineClassifier(deps);
    expect(k.classified()).toEqual([]);
    expect(calls).toEqual([]);
  });
});
