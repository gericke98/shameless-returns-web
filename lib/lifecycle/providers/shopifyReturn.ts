import "server-only";
// The `shopify_return` effect (F4 plan rev 3 §A step 1, R3; F4-1 B2, T4): the
// Shopify return for one submission, and — in the SAME transaction as the
// effect's `confirmed` — the submission's `accepted` and its line ids.
//
// No reconcile: `returnCreate` has no correlation key, so a dispatch with no
// recorded outcome becomes `unknown` for a human (R3), never a second create.
import { sql, type SQL } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import { getOrderByIdFresh, getOrderTotal, RETURN_CREATE_MUTATION, shopifyGraphQL, type ShopifyGraphQLResponse } from "@/db/queries";
import { centsToEuros } from "@/lib/fees";
import { refundableQuantities } from "@/lib/fulfillmentLines";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import { pickRefundTransaction } from "@/lib/refundTransaction";
import {
  buildReturnInput,
  matchReturnLineItems,
  presentmentRateFromOrder,
  type ReturnableLine,
  type ReturnCreateInput,
} from "@/lib/returnPayload";
import { refundSourceFor } from "@/lib/server/replacementOrder";
import { recordConfirmationStatement } from "@/lib/server/submissionScope";
import { isConfirmable, mayBeConfirmed } from "@/lib/submissionStates";
import { providerConfig } from "./config";
import { classifyTransportError, describeBody, PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";
import { describeErrorWithStack } from "@/lib/describeError";

/** The frozen request: what is sent, and which row each fulfillment line is. */
export type ShopifyReturnRequest = {
  input: ReturnCreateInput;
  lines: Array<{ productsorderId: number; fulfillmentLineItemId: string }>;
};

export type ConfirmedLine = { productsorderId: number; fulfillmentLineItemId: string; returnLineItemId: string };

export type ShopifyReturnEvidence = {
  returnLineItems: Array<{ id: string; fulfillmentLineItemId: string | null }>;
  refundSource: { transactionId: string | null; transactionAmount: string | null };
  /** The return line items matched to our rows by fulfillment line item id. */
  lines: ConfirmedLine[];
};

const orderGid = (orderId: string) => `gid://shopify/Order/${orderId}`;

/** A return customer-requested in Shopify (Inbox) and not yet opened by the merchant. */
const REQUESTED = "REQUESTED";

const ORDER_RETURNS = `
  query OrderReturns($id: ID!, $after: String) {
    order(id: $id) {
      returns(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          status
          returnLineItems(first: 250) {
            pageInfo { hasNextPage }
            nodes { ... on ReturnLineItem { fulfillmentLineItem { id } } }
          }
        }
      }
    }
  }
`;

const RETURN_BY_ID = `
  query ReturnById($id: ID!) {
    node(id: $id) {
      ... on Return {
        id
        order {
          id
          transactions(first: 10) { id kind status amountSet { shopMoney { amount currencyCode } } }
        }
        returnLineItems(first: 250) {
          nodes { id ... on ReturnLineItem { fulfillmentLineItem { id } } }
        }
      }
    }
  }
`;

type ReturnNode = {
  id: string;
  order?: { id?: string; transactions?: unknown } | null;
  returnLineItems?: { nodes?: Array<{ id: string; fulfillmentLineItem?: { id?: string | null } | null }> } | null;
};

/**
 * What Shopify's answer to a GraphQL call means, before looking at the data:
 * throttled (not executed: not-sent), a server fault (ambiguous), a refusal,
 * or a readable body to go on with.
 */
export function classifyGraphQL(
  res: ShopifyGraphQLResponse
): Exclude<DispatchOutcome, { kind: "confirmed" }> | { kind: "answer"; data: any } {
  if (res.status === 429) return { kind: "not-sent", reason: "Shopify 429 (throttled, not executed)" };
  if (res.status >= 500) return { kind: "ambiguous", reason: `Shopify ${res.status}`, evidence: { body: describeBody(res.body) } };
  if (res.status >= 400) {
    return { kind: "rejected", reason: `Shopify ${res.status}: ${describeBody(res.body?.errors ?? res.body)}`, evidence: { status: res.status } };
  }
  if (!res.body || typeof res.body !== "object") return { kind: "ambiguous", reason: `Shopify ${res.status}: unreadable body` };
  const errors: any[] = Array.isArray(res.body.errors) ? res.body.errors : res.body.errors ? [res.body.errors] : [];
  if (errors.length > 0) {
    const codes = errors.map((e) => e?.extensions?.code);
    if (codes.every((c) => c === "THROTTLED")) return { kind: "not-sent", reason: "Shopify THROTTLED (not executed)" };
    if (codes.includes("INTERNAL_SERVER_ERROR")) {
      return { kind: "ambiguous", reason: `Shopify internal error: ${describeBody(errors)}`, evidence: { errors } };
    }
    return { kind: "rejected", reason: errors.map((e) => e?.message ?? String(e)).join("; "), evidence: { errors } };
  }
  return { kind: "answer", data: res.body.data };
}

export function shopifyReturnEffect(scope: LifecycleScope): ProviderEffect<ShopifyReturnRequest> {
  const { submissionId, orderId } = scope;

  /** The submission's agreed lines, scoped to its order. */
  async function agreedLines() {
    return rowsOf(
      await readQuery(sql`
        SELECT sl.productsorder_id, sl.fulfillment_line_item_id, sl.quantity, sl.action,
               sl.reason, sl.notes, sl.new_variant_id, p.variant_id
          FROM submission_lines sl
          JOIN return_submissions s ON s.id = sl.submission_id AND s.order_id = ${orderId}
          LEFT JOIN productsorder p ON p.id = sl.productsorder_id AND p.order_id = ${orderId}
         WHERE sl.submission_id = ${submissionId}
         ORDER BY sl.productsorder_id`)
    );
  }

  /** The evidence of a created return: its lines matched to our rows, and the refund source. */
  async function evidenceOf(ret: ReturnNode, lines: ShopifyReturnRequest["lines"]): Promise<ShopifyReturnEvidence> {
    const nodes = ret.returnLineItems?.nodes ?? [];
    const tx = pickRefundTransaction(ret.order?.transactions as any);
    const fromReturn = { transactionId: tx?.id ?? null, transactionAmount: tx?.amountSet?.shopMoney?.amount ?? null };
    // As confirmSubmission does today: the return exists, so a failure to find
    // the root order's payment stores nulls (settlement holds and alerts),
    // never throws past the created return.
    let refundSource: ShopifyReturnEvidence["refundSource"];
    try {
      refundSource = await refundSourceFor(await getOrderByIdFresh(orderId), fromReturn);
    } catch (error) {
      console.error(`Order ${orderId}: refundSourceFor failed after returnCreate — storing no refund transaction:`, describeErrorWithStack(error));
      refundSource = { transactionId: null, transactionAmount: null };
    }
    const asReturnable: ReturnableLine[] = lines.map((l) => ({ ...l, variant_id: "" }));
    const byFulfillment = matchReturnLineItems(nodes, asReturnable);
    const confirmed = lines.flatMap((l) => {
      const returnLineItemId = byFulfillment[l.fulfillmentLineItemId];
      if (!returnLineItemId) {
        console.error(`Order ${orderId}: Shopify returned no return line item for row ${l.productsorderId} — row left unconfirmed`);
        return [];
      }
      return [{ productsorderId: l.productsorderId, fulfillmentLineItemId: l.fulfillmentLineItemId, returnLineItemId }];
    });
    return {
      returnLineItems: nodes.map((n) => ({ id: n.id, fulfillmentLineItemId: n.fulfillmentLineItem?.id ?? null })),
      refundSource,
      lines: confirmed,
    };
  }

  return {
    async prepare() {
      providerConfig("shopify_return"); // D3: refuses before anything is claimed
      const [sub] = rowsOf(
        await readQuery(sql`
          SELECT s.state, s.return_method, s.return_leg_cents
            FROM return_submissions s
           WHERE s.id = ${submissionId} AND s.order_id = ${orderId}`)
      );
      if (!sub) throw new FatalError(`submission ${submissionId} of order ${orderId} does not exist`);
      if (!isConfirmable(String(sub.state))) {
        throw new FatalError(`submission ${submissionId} is ${sub.state}: only the lifecycle confirms, and only while processing`);
      }
      const agreed = await agreedLines();
      if (agreed.length === 0) throw new FatalError(`submission ${submissionId} has no lines`);

      // The leg declared to Shopify is the one agreed at checkout: zero for a
      // self-booked return, which pays its own courier.
      const returnFeeEuros = sub.return_method === "SELF" ? 0 : centsToEuros(Number(sub.return_leg_cents));
      const totalOrder = await getOrderTotal(orderId);
      if (!totalOrder) throw new FatalError(`Shopify has no order ${orderId}`);

      // The fulfillment line items are the ones agreed at checkout; only how
      // many of each Shopify will still take back is read live.
      const refundable = await refundableQuantities(
        agreed.map((l) => String(l.fulfillment_line_item_id ?? "")).filter(Boolean)
      );
      const lines: ReturnableLine[] = agreed.map((l) => {
        const fulfillmentLineItemId: string | null = l.fulfillment_line_item_id ?? null;
        if (!fulfillmentLineItemId || !refundable.has(fulfillmentLineItemId)) {
          // A paid line cannot quietly drop out of its return. Thrown before
          // anything is claimed: nothing has been sent.
          throw new FatalError(
            `Order ${orderId}: row ${l.productsorder_id} was agreed with fulfillment line item ` +
              `${fulfillmentLineItemId ?? "(none)"}, which Shopify no longer has`
          );
        }
        return {
          productsorderId: Number(l.productsorder_id),
          variant_id: String(l.variant_id ?? ""),
          fulfillmentLineItemId,
          quantity: Number(l.quantity),
          refundableQuantity: refundable.get(fulfillmentLineItemId) ?? null,
          action: l.action,
          reason: l.reason ?? undefined,
          notes: l.notes ?? undefined,
          new_variant_id: l.new_variant_id ?? undefined,
        };
      });

      // ONE return for the whole parcel, in the order's presentment currency;
      // native exchanges stay behind NATIVE_EXCHANGES (lib/submissionConfirmation.ts).
      const input = buildReturnInput(String(totalOrder.id), lines, returnFeeEuros, {
        includeExchangeItems: process.env.NATIVE_EXCHANGES === "true",
        presentment: presentmentRateFromOrder(totalOrder.total_price_set),
      });
      if (input.returnLineItems.length === 0) {
        throw new FatalError(`Order ${orderId}: every agreed line is already refunded in Shopify — nothing to return`);
      }
      return {
        input,
        lines: lines.map((l) => ({ productsorderId: l.productsorderId!, fulfillmentLineItemId: l.fulfillmentLineItemId! })),
      };
    },

    async dispatch(request) {
      // Plan §G call 1: a return the customer REQUESTED in Shopify holds the
      // quantity; refuse with reason, never create around it. Read first —
      // nothing is sent until this answers.
      const agreed = new Set(request.lines.map((l) => l.fulfillmentLineItemId));
      const holding: string[] = [];
      let after: string | null = null;
      for (;;) {
        let res: ShopifyGraphQLResponse;
        try {
          res = await shopifyGraphQL(ORDER_RETURNS, { id: orderGid(orderId), after }, { timeoutMs: PROVIDER_TIMEOUT_MS });
        } catch (error) {
          return { kind: "not-sent", reason: `could not read the order's returns: ${classifyTransportError(error).reason}` };
        }
        const read = classifyGraphQL(res);
        if (read.kind !== "answer") return { kind: "not-sent", reason: `could not read the order's returns: ${read.reason}` };
        const page = read.data?.order?.returns;
        if (!page) return { kind: "not-sent", reason: `could not read the order's returns: no order ${orderId}` };
        for (const ret of page.nodes ?? []) {
          if (ret?.returnLineItems?.pageInfo?.hasNextPage) {
            return { kind: "not-sent", reason: `return ${ret.id} has more line items than one read returns` };
          }
          if (ret?.status !== REQUESTED) continue;
          const lines: any[] = ret.returnLineItems?.nodes ?? [];
          if (lines.some((n) => agreed.has(n?.fulfillmentLineItem?.id))) holding.push(String(ret.id));
        }
        if (!page.pageInfo?.hasNextPage) break;
        after = page.pageInfo.endCursor;
      }
      if (holding.length > 0) {
        return { kind: "rejected", reason: "shopify-request-open", evidence: { returnIds: holding } };
      }

      let res: ShopifyGraphQLResponse;
      try {
        res = await shopifyGraphQL(RETURN_CREATE_MUTATION, { input: request.input }, { timeoutMs: PROVIDER_TIMEOUT_MS });
      } catch (error) {
        return classifyTransportError(error);
      }
      const answer = classifyGraphQL(res);
      if (answer.kind !== "answer") return answer;
      const userErrors: any[] = answer.data?.returnCreate?.userErrors ?? [];
      if (userErrors.length > 0) {
        return { kind: "rejected", reason: userErrors.map((e) => e?.message ?? String(e)).join("; "), evidence: { userErrors } };
      }
      const ret: ReturnNode | undefined = answer.data?.returnCreate?.return;
      if (!ret?.id) return { kind: "ambiguous", reason: "returnCreate answered with no return and no userErrors", evidence: { body: describeBody(res.body) } };
      return { kind: "confirmed", externalId: ret.id, evidence: await evidenceOf(ret, request.lines) };
    },

    async adopt(returnId) {
      const res = await shopifyGraphQL(RETURN_BY_ID, { id: returnId }, { timeoutMs: PROVIDER_TIMEOUT_MS });
      const read = classifyGraphQL(res);
      if (read.kind !== "answer") throw new Error(`could not read Shopify return ${returnId}: ${read.reason}`);
      const ret: ReturnNode | undefined = read.data?.node;
      if (!ret?.id) throw new FatalError(`Shopify has no return ${returnId}`);
      if (ret.order?.id !== orderGid(orderId)) {
        throw new FatalError(`Shopify return ${returnId} belongs to ${ret.order?.id ?? "(no order)"}, not order ${orderId}`);
      }
      const lines = (await agreedLines())
        .filter((l) => l.fulfillment_line_item_id)
        .map((l) => ({ productsorderId: Number(l.productsorder_id), fulfillmentLineItemId: String(l.fulfillment_line_item_id) }));
      return { externalId: ret.id, evidence: await evidenceOf(ret, lines) };
    },

    onConfirmed(outcome, guard) {
      const evidence = outcome.evidence as ShopifyReturnEvidence;
      const returnId = String(outcome.externalId);
      const tenderIsCredit: SQL = sql`(SELECT r.tender = 'credit' FROM return_submissions r
                                         WHERE r.id = ${submissionId} AND r.order_id = ${orderId})`;
      return [
        // (a) the lines and their rows, exactly as recordConfirmation writes them.
        recordConfirmationStatement(
          { id: submissionId, orderId },
          {
            returnId,
            transactionId: evidence.refundSource.transactionId,
            transactionAmount: evidence.refundSource.transactionAmount,
            credit: tenderIsCredit,
            lines: evidence.lines,
          },
          guard
        ),
        // (b) accepted is written only here, with the Shopify return (B2).
        sql`
          UPDATE return_submissions
             SET state = 'accepted', accepted_at = now(), shopify_return_id = ${returnId}
           WHERE id = ${submissionId} AND order_id = ${orderId}
             AND ${mayBeConfirmed(sql`return_submissions`)}
             AND ${guard}`,
      ];
    },
  };
}
