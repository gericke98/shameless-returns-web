// The Shopify facts admission freezes (S2 plan L3, L6), read once and turned
// into the plain shapes lib/settlement/plan.ts takes. Reads only.
//
// NOT "use server".
import { pickRefundTransaction } from "@/lib/refundTransaction";
import type { MoneySet } from "@/lib/returnPayload";
import { ADMISSION_PAYING_ORDER_QUERY, ADMISSION_RETURN_QUERY, read, type ReadResult } from "./reads";
import type { PayingOrder, ReturnFacts } from "./plan";
import type { Budget } from "@/lib/budget";

const moneySetOf = (set: any): MoneySet | null =>
  set
    ? {
        shop_money: { amount: set.shopMoney?.amount, currency_code: set.shopMoney?.currencyCode },
        presentment_money: {
          amount: set.presentmentMoney?.amount,
          currency_code: set.presentmentMoney?.currencyCode,
        },
      }
    : null;

export type ReturnRead = ReturnFacts & {
  /** Return line item gid → the fulfillment line item it returns. */
  fulfillmentByReturnLine: Map<string, string>;
};

/** A count Shopify answered: a non-negative integer, or null (unreadable — never read as 0). */
const countOf = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

/**
 * The return's facts, or no verdict (Codex W4 P1-4): an answer that is
 * missing or contradicts itself is UNREADABLE, never a proven zero — a
 * missing or malformed quantity/processedQuantity, a return line id answered
 * twice, or an absent exchange-line list.
 */
export async function readReturnFacts(returnGid: string, budget?: Budget): Promise<ReadResult<ReturnRead | null>> {
  const result = await read(ADMISSION_RETURN_QUERY, { id: returnGid }, (data) => data?.return ?? null, budget);
  if (!result.ok) return result;
  const ret = result.value;
  if (!ret) return { ok: true, value: null };
  if (ret.returnLineItems?.pageInfo?.hasNextPage || ret.reverseFulfillmentOrders?.pageInfo?.hasNextPage) {
    return { ok: false, error: `return ${returnGid} has more lines than one page` };
  }
  if (!Array.isArray(ret.returnLineItems?.nodes) || !Array.isArray(ret.exchangeLineItems?.nodes)) {
    return { ok: false, error: `return ${returnGid} answered without its return or exchange lines` };
  }
  const returnLines = new Map<string, { quantity: number; processedQuantity: number }>();
  const fulfillmentByReturnLine = new Map<string, string>();
  for (const node of ret.returnLineItems.nodes) {
    const id = node?.id ? String(node.id) : "";
    if (!id) return { ok: false, error: `return ${returnGid} has a return line with no id` };
    if (returnLines.has(id)) return { ok: false, error: `return line ${id} answered twice` };
    const quantity = countOf(node.quantity);
    const processedQuantity = countOf(node.processedQuantity);
    if (quantity === null || processedQuantity === null || processedQuantity > quantity) {
      return { ok: false, error: `return line ${id} has no readable quantity/processedQuantity` };
    }
    returnLines.set(id, { quantity, processedQuantity });
    if (node.fulfillmentLineItem?.id) {
      fulfillmentByReturnLine.set(String(node.id), String(node.fulfillmentLineItem.id));
    }
  }
  const reverseByFulfillment = new Map<string, { id: string; totalQuantity: number }>();
  for (const rfo of ret.reverseFulfillmentOrders?.nodes ?? []) {
    if (rfo?.lineItems?.pageInfo?.hasNextPage) {
      return { ok: false, error: `return ${returnGid} reverse fulfillment has more lines than one page` };
    }
    for (const item of rfo?.lineItems?.nodes ?? []) {
      const fli = item?.fulfillmentLineItem?.id;
      if (!fli) continue;
      if (reverseByFulfillment.has(fli)) {
        return { ok: false, error: `fulfillment line ${fli} is on two reverse-fulfillment lines` };
      }
      const totalQuantity = countOf(item.totalQuantity);
      if (totalQuantity === null) return { ok: false, error: `reverse-fulfillment line ${item.id} has no readable totalQuantity` };
      reverseByFulfillment.set(String(fli), { id: String(item.id), totalQuantity });
    }
  }
  return {
    ok: true,
    value: {
      returnGid: String(ret.id),
      status: String(ret.status),
      hasExchangeLineItems: ret.exchangeLineItems.nodes.length > 0,
      returnLines,
      reverseByFulfillment,
      fulfillmentByReturnLine,
      orderGid: String(ret.order?.id ?? ""),
      customerGid: ret.order?.customer?.id ? String(ret.order.customer.id) : null,
      presentment: moneySetOf(ret.order?.totalPriceSet),
    },
  };
}

/**
 * The order holding the payment a refund goes against. `transactionId` is the
 * one named (a row's stored parent) or, when null, the largest settled
 * payment on that order (`pickRefundTransaction`, as `refundSourceFor` uses).
 */
export async function readPayingOrder(
  orderId: string,
  transactionId: string | null,
  budget?: Budget
): Promise<ReadResult<PayingOrder | null>> {
  const gid = `gid://shopify/Order/${orderId}`;
  const result = await read(ADMISSION_PAYING_ORDER_QUERY, { id: gid }, (data) => data?.order ?? null, budget);
  if (!result.ok) return result;
  const order = result.value;
  if (!order) return { ok: true, value: null };
  const transactions: any[] = order.transactions ?? [];
  const gateways = new Map<string, string>(
    transactions.filter((t) => t?.id && t?.gateway).map((t) => [String(t.id), String(t.gateway)])
  );
  return {
    ok: true,
    value: {
      orderGid: gid,
      presentment: moneySetOf(order.totalPriceSet),
      gateways,
      transactionId: transactionId ?? pickRefundTransaction(transactions)?.id ?? null,
    },
  };
}
