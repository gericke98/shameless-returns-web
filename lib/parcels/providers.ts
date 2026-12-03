import "server-only";
// The REAL providers the cutover and registration-ops scripts inject
// (lib/parcels/cutover.ts, lib/parcels/ops.ts). Tests inject fakes instead;
// nothing here is called by the app.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { cancelAmphoraReturn, getAmphoraReturnsByIds, getAmphoraReturnsByOrderNames } from "@/lib/server/amphora";
import { settleCheckoutSession } from "@/lib/server/checkoutSettlement";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { finishCancellation, submissionOf } from "@/lib/server/submissionScope";
import { startEffectDispatch } from "@/lib/lifecycle/run";
import { shopifyGraphQL } from "@/lib/settlement/shopify";
import { cancelShopifyReturn } from "@/lib/submissionCancellation";
import { refundPayment } from "@/lib/server/refundPayment";
import { describeError } from "@/lib/describeError";
import { stripeClient } from "@/lib/stripe";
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
    for (const r of page.nodes ?? []) {
      if (r.returnLineItems?.pageInfo?.hasNextPage) return { ok: false, error: `${r.id}: more than 250 return lines` };
      returns.push({
        id: String(r.id),
        status: String(r.status),
        lines: (r.returnLineItems?.nodes ?? []).map((n: any) => ({
          returnLineItemId: String(n.id),
          quantity: Number(n.quantity),
          sku: String(n.fulfillmentLineItem?.lineItem?.sku ?? ""),
        })),
      });
    }
    if (!page.pageInfo?.hasNextPage) return { ok: true, returns };
    after = page.pageInfo.endCursor;
  }
}

export const cutoverProviders: CutoverProviders = {
  orderReturns,
  amphoraByOrderNames: (names) => getAmphoraReturnsByOrderNames(names),
  amphoraByIds: async (ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) out.push(...(await getAmphoraReturnsByIds(ids.slice(i, i + 50))));
    return out;
  },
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
  amphoraCancel: async (returnId) => {
    // The customer cancel's semantics (handlers/customer/cancelReturn.ts): a
    // 2xx IS the cancellation. An HTTP answer that refuses (axios sets
    // `response`) is a rejection — nothing moved; no answer at all (timeout,
    // network) may or may not have landed: unknown, never retried blindly.
    try {
      await cancelAmphoraReturn(returnId);
      return { kind: "confirmed" };
    } catch (error: any) {
      const status = error?.response?.status;
      return typeof status === "number"
        ? { kind: "rejected", detail: `HTTP ${status}: ${describeError(error)}` }
        : { kind: "unknown", detail: describeError(error) };
    }
  },
  shopifyCancel: async (gid) => {
    const r = await cancelShopifyReturn(gid);
    return { ok: r.success, detail: r.success ? undefined : JSON.stringify(r.errors ?? null) };
  },
  // The customer cancel's refund (handlers/customer/cancelReturn.ts step 3):
  // the payment the members own (R6), keyed payment-refund:<payment id>.
  refundFee: async (_orderId, _key, payment) => {
    if (payment.kind === "none") return { ok: true, detail: "free: nothing to refund" };
    const out = await refundPayment(payment.payment);
    return out.refunded ? { ok: true, detail: "refunded" } : { ok: false, detail: "Stripe refund failed" };
  },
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
