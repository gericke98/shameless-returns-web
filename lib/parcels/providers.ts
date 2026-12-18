import "server-only";
// The REAL providers the cutover and registration-ops scripts inject
// (lib/parcels/cutover.ts, lib/parcels/ops.ts). Tests inject fakes instead;
// nothing here is called by the app.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { Budget } from "@/lib/budget";
import { getAmphoraReturnsByIds, getAmphoraReturnsByOrderNames } from "@/lib/server/amphora";
import { LISTING_BUDGET_MS } from "@/lib/server/amphoraListing";
import { amphoraCancelClassified } from "@/lib/cancellation/customer";
import type { CancelRecoveryDeps } from "@/lib/cancellation/recovery";
import { settleCheckoutSession } from "@/lib/server/checkoutSettlement";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { finishCancellation, submissionOf } from "@/lib/server/submissionScope";
import { startEffectDispatch } from "@/lib/lifecycle/run";
import { shopifyGraphQL } from "@/lib/settlement/shopify";
import { cancelShopifyReturn } from "@/lib/submissionCancellation";
import { stripeRefundSender } from "@/lib/payments/refundLedger";
import { describeError } from "@/lib/describeError";
import { stripeClient } from "@/lib/stripe";
import { readFeeTable } from "@/db/fees";
import { getProducts } from "@/db/queries";
import type { LegacyDeps } from "@/lib/settlement/legacyTerms";
import type { Product } from "@/types";
import type { CutoverProviders, ShopifyReturnRead } from "./cutover";
import type { CancelProviders, StaleSettler } from "./ops";

// Admin API: `ReturnLineItemType.quantity: Int!`; the SKU is the fulfilled
// line item's. Every connection is read to its last page, or the read fails.
const ORDER_RETURNS = `
  query CutoverOrderReturns($id: ID!, $after: String) {
    order(id: $id) {
      returns(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          status
          returnLineItems(first: 250) {
            pageInfo { hasNextPage }
            nodes {
              id
              quantity
              ... on ReturnLineItem { fulfillmentLineItem { lineItem { sku } } }
            }
          }
        }
      }
    }
  }
`;

async function orderReturns(orderGid: string): ReturnType<CutoverProviders["orderReturns"]> {
  const returns: ShopifyReturnRead[] = [];
  let after: string | null = null;
  for (;;) {
    const answer = await shopifyGraphQL(ORDER_RETURNS, { id: orderGid, after });
    if (answer.kind !== "answer") return { ok: false, error: answer.error };
    if (answer.body?.errors) return { ok: false, error: JSON.stringify(answer.body.errors) };
    const page = answer.body?.data?.order?.returns;
    if (!page) return { ok: false, error: "order not found" };
    // Rev 5 (Codex round 2): an answer without its connection is not "no returns".
    if (!Array.isArray(page.nodes) || typeof page.pageInfo?.hasNextPage !== "boolean") return { ok: false, error: "returns connection missing from the answer" };
    // Rev 5 code review (P2): a complete answer only — stable ids, a complete
    // line connection, whole quantities, and a cursor that moves.
    for (const r of page.nodes) {
      if (typeof r?.id !== "string" || !r.id.startsWith("gid://shopify/Return/")) return { ok: false, error: "a return without its id in the answer" };
      if (typeof r.status !== "string") return { ok: false, error: `${r.id}: status missing from the answer` };
      if (!Array.isArray(r.returnLineItems?.nodes) || typeof r.returnLineItems?.pageInfo?.hasNextPage !== "boolean") {
        return { ok: false, error: `${r.id}: return lines missing from the answer` };
      }
      if (r.returnLineItems.pageInfo.hasNextPage) return { ok: false, error: `${r.id}: more than 250 return lines` };
      for (const n of r.returnLineItems.nodes) {
        if (typeof n?.id !== "string" || !n.id) return { ok: false, error: `${r.id}: a return line without its id` };
        if (!Number.isInteger(n.quantity) || n.quantity < 0) return { ok: false, error: `${r.id}: line ${n.id} without a whole quantity` };
      }
      returns.push({
        id: r.id,
        status: r.status,
        lines: r.returnLineItems.nodes.map((n: any) => ({
          returnLineItemId: n.id,
          quantity: n.quantity,
          sku: String(n.fulfillmentLineItem?.lineItem?.sku ?? ""),
        })),
      });
    }
    if (!page.pageInfo.hasNextPage) return { ok: true, returns };
    const next = page.pageInfo.endCursor;
    if (typeof next !== "string" || !next || next === after) return { ok: false, error: "the returns connection's cursor did not move" };
    after = next;
  }
}

/** The pass's pricing inputs could not be read: the pass refuses before any decision. */
export class LegacyDepsUnreadable extends Error {
  constructor(readonly input: "fee-table" | "catalogue", detail: string) {
    super(`legacy pricing input unreadable (${input}): ${detail}`);
    this.name = "LegacyDepsUnreadable";
  }
}

/**
 * Rev 5 R5-1 (F-B8-1): the legacy terms' pricing inputs for ONE CLI run, read
 * once, before any decision — the uncached fee table (db/fees.ts
 * readFeeTable; the app's `getFeeTable` is Next's cache, which has no store
 * outside a Next request) and the catalogue. Every decision of the run prices
 * from this one read. A failed read refuses the run: it is the pass's input,
 * not one decision's.
 */
export async function loadLegacyDeps(): Promise<LegacyDeps> {
  let feeTable: Awaited<ReturnType<typeof readFeeTable>>;
  try {
    feeTable = await readFeeTable();
  } catch (error) {
    throw new LegacyDepsUnreadable("fee-table", describeError(error));
  }
  let catalogue: Product[];
  try {
    catalogue = (await getProducts()) as Product[];
  } catch (error) {
    throw new LegacyDepsUnreadable("catalogue", describeError(error));
  }
  return { feeTable: async () => feeTable, catalogue: async () => catalogue };
}

/** One complete listing read of the census, within the CLI listing budget. */
const censusRead = () => ({ caller: "parcel-cutover-census" as const, budget: Budget.of(LISTING_BUDGET_MS) });

export const cutoverProviders: CutoverProviders = {
  orderReturns,
  // Each read is complete or throws its typed failure: the census refuses the
  // order (readEvidence), never records a partial answer.
  // Rev 5 R5-4: the WHOLE census's names / ids, chunked at the spec's 50 per
  // request; each chunk is a complete read (every page) or its typed failure.
  amphoraByOrderNames: async (names) => {
    const out = [];
    for (let i = 0; i < names.length; i += 50) out.push(...(await getAmphoraReturnsByOrderNames(names.slice(i, i + 50), censusRead())));
    return out;
  },
  amphoraByIds: async (ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) out.push(...(await getAmphoraReturnsByIds(ids.slice(i, i + 50), censusRead())));
    return out;
  },
  legacyDeps: loadLegacyDeps,
  // Q1: a read BY ID — never a search — so the evidence is exactly the intent
  // the order recorded.
  paymentIntent: async (id) => {
    try {
      const pi = await stripeClient().paymentIntents.retrieve(id);
      return {
        ok: true,
        intent: {
          id: pi.id,
          status: pi.status,
          amount: pi.amount,
          amountReceived: pi.amount_received,
          currency: pi.currency,
          created: pi.created,
          metadata: { ...(pi.metadata ?? {}) },
        },
      };
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  },
};

export const cancelProviders: Omit<CancelProviders, "finish"> = {
  // THE classification both cancel paths use (lib/cancellation/customer.ts).
  amphoraCancel: (returnId) => amphoraCancelClassified(returnId),
  shopifyCancel: async (gid) => {
    const r = await cancelShopifyReturn(gid);
    return { ok: r.success, detail: r.success ? undefined : JSON.stringify(r.errors ?? null) };
  },
  // cm R3-2: the refund ledger's sender — the cancel records obligations, the
  // ledger sends them (payment-refund:<payment id>), as the customer's cancel.
  refundSender: stripeRefundSender,
};

/** The registration cancel's final write, its capability minted by the caller (rule 4). */
export function registrationCancelFinisher(mint: (orderId: string) => VerifiedOrderId): CancelProviders["finish"] {
  return async (orderId, submissionIds, commandId) => {
    const order = mint(orderId);
    const subs = [];
    for (const id of submissionIds) {
      const sub = await submissionOf(order, id);
      if (!sub) throw new Error(`submission ${id} is not order ${orderId}'s`);
      subs.push(sub);
    }
    const notices = await finishCancellation(order, subs, { id: commandId });
    // F7: the customers' cancellation notices, after the commit; recovery's
    // unplanned phase owns any start that fails.
    for (const effectId of notices) {
      try {
        await startEffectDispatch(order, effectId);
      } catch (error) {
        console.error(`Cancellation notice ${effectId} for ${orderId} not started (recovery owns it):`, describeError(error));
      }
    }
  };
}

/** K1: what settlement-recovery needs to resume a cancel command of either kind (lib/cancellation/recovery.ts). */
export function cancelRecoveryDeps(mint: (orderId: string) => VerifiedOrderId): CancelRecoveryDeps {
  return {
    mintOrder: mint,
    registration: { ...cancelProviders, finish: registrationCancelFinisher(mint) },
    customer: {
      shopifyCancel: cancelProviders.shopifyCancel,
      refundSender: stripeRefundSender,
      startNotice: (order, effectId) => startEffectDispatch(order, effectId),
    },
  };
}

/** Settle a stale proposal on Stripe's word (the existing abandonment path). */
export function staleSettler(mint: (orderId: string) => VerifiedOrderId): StaleSettler {
  return async (submissionId) => {
    const [row] = ((await readQuery(sql`SELECT order_id, stripe_session_id FROM return_submissions WHERE id = ${submissionId}`)) as any)?.rows ?? [];
    if (!row) return { kind: "unsettled", detail: "no such submission" };
    if (!row.stripe_session_id) return { kind: "unsettled", detail: "no Stripe session: the abandonment job settles it" };
    const orderId = mint(String(row.order_id));
    const sub = await submissionOf(orderId, submissionId);
    if (!sub) return { kind: "unsettled", detail: "submission not of its order" };
    const out = await settleCheckoutSession(orderId, sub, String(row.stripe_session_id));
    return out.kind === "unsettled" ? { kind: "unsettled", detail: out.detail } : { kind: out.kind };
  };
}
