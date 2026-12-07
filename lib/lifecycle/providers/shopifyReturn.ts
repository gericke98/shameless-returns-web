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
import { checkAgreement, type Booking } from "@/lib/lifecycle/agreementCheck";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import { pickRefundTransaction } from "@/lib/refundTransaction";
import { buildReturnInput, presentmentRateFromOrder, type ReturnCreateInput } from "@/lib/returnPayload";
import { refundSourceFor } from "@/lib/server/replacementOrder";
import { recordConfirmationStatement } from "@/lib/server/submissionScope";
import { isConfirmable, mayBeConfirmed } from "@/lib/submissionStates";
import { providerConfig } from "./config";
import { classifyTransportError, describeBody, PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";
import { describeErrorWithStack } from "@/lib/describeError";
import { holdStartStatement, type Replacement } from "@/lib/stockHolds/start";

/** One checked line, frozen (T9.5): its row, its fulfillment line item, the agreed quantity, its SKU. */
export type FrozenLine = { productsorderId: number; fulfillmentLineItemId: string; quantity: number; sku: string };

/**
 * The frozen request (T9.5, R1-5/R1-7): what is sent, the checked lines, and
 * — when the plan books a Correos label — the checked booking. It is the ONLY
 * input downstream: `onConfirmed` writes `submission_lines.sku` and
 * `return_shipments.booking` from it, on every path (dispatch, adoption).
 */
export type ShopifyReturnRequest = {
  input: ReturnCreateInput;
  lines: FrozenLine[];
  booking: Booking | null;
  /**
   * Exchange reservation plan R2-1/R2-2: each exchange line's replacement as
   * checked (variant and SKU), frozen — what its Amphora stock hold holds.
   * Absent from a request frozen before drizzle/0029: such a submission's
   * holds are started by the cutover backfill (scripts/backfill-stock-holds.ts).
   */
  replacements?: Replacement[];
};

export type ConfirmedLine = { productsorderId: number; fulfillmentLineItemId: string; returnLineItemId: string };

export type ShopifyReturnEvidence = {
  returnLineItems: Array<{ id: string; fulfillmentLineItemId: string | null }>;
  refundSource: { transactionId: string | null; transactionAmount: string | null };
  /** The return line items matched to our rows by fulfillment line item id. */
  lines: ConfirmedLine[];
};

const orderGid = (orderId: string) => `gid://shopify/Order/${orderId}`;

/**
 * F4-4a: each checked line joined to its return line item by row (never by
 * position). A line the matched return does not carry was already refused by
 * `completeMapping`, so every row here has both.
 */
export function parcelLinesOf(lines: readonly FrozenLine[], confirmed: readonly ConfirmedLine[]) {
  const byRow = new Map(confirmed.map((c) => [c.productsorderId, c.returnLineItemId]));
  return lines.map((l) => ({
    productsorder_id: l.productsorderId,
    return_line_item_id: byRow.get(l.productsorderId) ?? null,
    sku: l.sku,
    quantity: l.quantity,
  }));
}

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

// Admin API 2026-01 (db/queries.ts SHOPIFY_LIFECYCLE_API_VERSION):
// `ReturnLineItemType.quantity: Int!` — "the quantity being returned"
// (shopify.dev/docs/api/admin-graphql/2026-01/interfaces/ReturnLineItemType,
// and objects/ReturnLineItem). It is what `completeMapping` checks against the
// agreed quantity; `returnLineItems` is a connection, read to its last page.
const RETURN_BY_ID = `
  query ReturnById($id: ID!, $after: String) {
    node(id: $id) {
      ... on Return {
        id
        order {
          id
          transactions(first: 10) { id kind status amountSet { shopMoney { amount currencyCode } } }
        }
        returnLineItems(first: 250, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { id quantity ... on ReturnLineItem { fulfillmentLineItem { id } } }
        }
      }
    }
  }
`;

type ReturnLineNode = { id: string; quantity?: number | null; fulfillmentLineItem?: { id?: string | null } | null };

type ReturnNode = {
  id: string;
  order?: { id?: string; transactions?: unknown } | null;
  returnLineItems?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
    nodes?: ReturnLineNode[];
  } | null;
};

/**
 * R1-6: the created return carries EXACTLY the checked lines — identities AND
 * agreed quantities. Every request line has exactly one node with its
 * fulfillment line item and `quantity === line.quantity`, and no node is left
 * over. Pure. A missing line, a short quantity, a duplicate or an unexpected
 * line fails it, naming the row and the reason.
 */
export function completeMapping(
  lines: readonly Pick<FrozenLine, "productsorderId" | "fulfillmentLineItemId" | "quantity">[],
  nodes: readonly ReturnLineNode[]
): { ok: true; lines: ConfirmedLine[] } | { ok: false; reason: string } {
  const byFli = new Map<string, ReturnLineNode[]>();
  for (const n of nodes) {
    const fli = n?.fulfillmentLineItem?.id ?? "";
    byFli.set(fli, [...(byFli.get(fli) ?? []), n]);
  }
  const problems: string[] = [];
  const confirmed: ConfirmedLine[] = [];
  const asked = new Set<string>();
  for (const l of lines) {
    asked.add(l.fulfillmentLineItemId);
    const found = byFli.get(l.fulfillmentLineItemId) ?? [];
    if (found.length === 0) problems.push(`row ${l.productsorderId}: no return line item for ${l.fulfillmentLineItemId}`);
    else if (found.length > 1) problems.push(`row ${l.productsorderId}: ${found.length} return line items for ${l.fulfillmentLineItemId}`);
    else if (found[0].quantity !== l.quantity) {
      problems.push(`row ${l.productsorderId}: Shopify returns ${found[0].quantity ?? "no quantity"}, agreed ${l.quantity}`);
    } else {
      confirmed.push({ productsorderId: l.productsorderId, fulfillmentLineItemId: l.fulfillmentLineItemId, returnLineItemId: found[0].id });
    }
  }
  for (const [fli, found] of Array.from(byFli.entries())) {
    if (!asked.has(fli)) problems.push(`unexpected return line item(s) ${found.map((n) => n.id).join(", ")} for ${fli || "(none)"}`);
  }
  return problems.length ? { ok: false, reason: problems.join("; ") } : { ok: true, lines: confirmed };
}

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

export function shopifyReturnEffect(scope: LifecycleScope, shipmentId: string): ProviderEffect<ShopifyReturnRequest> {
  const { submissionId, orderId } = scope;

  /**
   * Every return line item of a created return: the nodes it came with, then
   * the remaining pages by id. Null when a page could not be read.
   */
  async function allLineNodes(ret: ReturnNode): Promise<ReturnLineNode[] | null> {
    const nodes = [...(ret.returnLineItems?.nodes ?? [])];
    let page = ret.returnLineItems?.pageInfo;
    while (page?.hasNextPage) {
      let res: ShopifyGraphQLResponse;
      try {
        res = await shopifyGraphQL(RETURN_BY_ID, { id: ret.id, after: page.endCursor ?? null }, { timeoutMs: PROVIDER_TIMEOUT_MS });
      } catch {
        return null;
      }
      const read = classifyGraphQL(res);
      const next: ReturnNode | undefined = read.kind === "answer" ? read.data?.node : undefined;
      if (!next?.returnLineItems) return null;
      nodes.push(...(next.returnLineItems.nodes ?? []));
      page = next.returnLineItems.pageInfo;
    }
    return nodes;
  }

  /** The evidence of a created return: its complete line mapping, and the refund source. */
  async function evidenceOf(ret: ReturnNode, nodes: ReturnLineNode[], lines: ConfirmedLine[]): Promise<ShopifyReturnEvidence> {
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
    return {
      returnLineItems: nodes.map((n) => ({ id: n.id, fulfillmentLineItemId: n.fulfillmentLineItem?.id ?? null })),
      refundSource,
      lines,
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
      // D-T9a: the WHOLE agreement is checked once, here, before the first
      // dispatch of every lane; any problem refuses it (FatalError → refused,
      // failed, alerted with the rows). What was checked is frozen below.
      const checked = await checkAgreement(scope, shipmentId);

      // The leg declared to Shopify is the one agreed at checkout: zero for a
      // self-booked return, which pays its own courier.
      const returnFeeEuros = sub.return_method === "SELF" ? 0 : centsToEuros(Number(sub.return_leg_cents));
      const totalOrder = await getOrderTotal(orderId);
      if (!totalOrder) throw new FatalError(`Shopify has no order ${orderId}`);

      // ONE return for the whole parcel, in the order's presentment currency;
      // native exchanges stay behind NATIVE_EXCHANGES.
      const input = buildReturnInput(
        String(totalOrder.id),
        checked.lines.map((l) => ({
          productsorderId: l.productsorderId,
          variant_id: l.variantId,
          fulfillmentLineItemId: l.fulfillmentLineItemId,
          quantity: l.quantity,
          action: l.action,
          reason: l.reason,
          notes: l.notes,
          new_variant_id: l.newVariantId,
        })),
        returnFeeEuros,
        {
          includeExchangeItems: process.env.NATIVE_EXCHANGES === "true",
          presentment: presentmentRateFromOrder(totalOrder.total_price_set),
        }
      );
      return {
        input,
        lines: checked.lines.map((l) => ({
          productsorderId: l.productsorderId,
          fulfillmentLineItemId: l.fulfillmentLineItemId,
          quantity: l.quantity,
          sku: l.sku,
        })),
        booking: checked.booking,
        replacements: checked.lines
          .filter((l) => l.action === "CAMBIO" && l.newVariantId && l.replacementSku)
          .map((l) => ({ productsorderId: l.productsorderId, variantId: String(l.newVariantId), sku: String(l.replacementSku) })),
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
      // R1-6: a return is accepted only when it carries exactly the checked
      // lines at the agreed quantities; anything else is for a human (unknown).
      const nodes = await allLineNodes(ret);
      if (!nodes) return { kind: "ambiguous", reason: `return ${ret.id}: a page of its line items could not be read`, evidence: { returnId: ret.id } };
      const mapping = completeMapping(request.lines, nodes);
      if (!mapping.ok) return { kind: "ambiguous", reason: `return ${ret.id} does not match the agreement: ${mapping.reason}`, evidence: { returnId: ret.id } };
      return { kind: "confirmed", externalId: ret.id, evidence: await evidenceOf(ret, nodes, mapping.lines) };
    },

    async adopt(returnId, request) {
      const res = await shopifyGraphQL(RETURN_BY_ID, { id: returnId, after: null }, { timeoutMs: PROVIDER_TIMEOUT_MS });
      const read = classifyGraphQL(res);
      if (read.kind !== "answer") throw new Error(`could not read Shopify return ${returnId}: ${read.reason}`);
      const ret: ReturnNode | undefined = read.data?.node;
      if (!ret?.id) throw new FatalError(`Shopify has no return ${returnId}`);
      if (ret.order?.id !== orderGid(orderId)) {
        throw new FatalError(`Shopify return ${returnId} belongs to ${ret.order?.id ?? "(no order)"}, not order ${orderId}`);
      }
      // The FROZEN lines (R1-5): never a fresh read of the agreement, and never
      // the live refundable check — the adopted return already consumed it.
      const nodes = await allLineNodes(ret);
      if (!nodes) throw new Error(`could not read every line item of Shopify return ${returnId}`);
      const mapping = completeMapping(request.lines, nodes);
      if (!mapping.ok) throw new FatalError(`Shopify return ${returnId} does not match the agreement: ${mapping.reason}`);
      return { externalId: ret.id, evidence: await evidenceOf(ret, nodes, mapping.lines) };
    },

    onConfirmed(outcome, guard, request) {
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
        // (c) what was checked, frozen onto the rows downstream effects read
        // (T9.5): each line's SKU (Amphora) and the Correos booking.
        ...request.lines.map(
          (l) => sql`
            UPDATE submission_lines
               SET sku = ${l.sku}
             WHERE submission_id = ${submissionId} AND productsorder_id = ${l.productsorderId}
               AND EXISTS (SELECT 1 FROM return_submissions r WHERE r.id = ${submissionId} AND r.order_id = ${orderId})
               AND ${guard}`
        ),
        sql`
          UPDATE return_shipments
             SET booking = ${request.booking === null ? null : JSON.stringify(request.booking)}::jsonb
           WHERE id = ${shipmentId} AND submission_id = ${submissionId} AND order_id = ${orderId}
             AND ${guard}`,
        // (d) F4-4a: the parcel's membership, in the SAME transaction as the
        // return — every checked line with its return line item and its
        // frozen SKU (every lane, agreementCheck), owned by this submission;
        // and the link learns its Shopify return. On dispatch AND adoption:
        // both pass the frozen request and the matched return lines here.
        sql`
          INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                                    shopify_return_line_item_id, sku, quantity, source)
          SELECT r.id, r.state, r.order_id, v.productsorder_id, ${submissionId}::uuid, v.return_line_item_id,
                 v.sku, v.quantity, 'checked_request'
            FROM jsonb_to_recordset(${JSON.stringify(parcelLinesOf(request.lines, evidence.lines))}::jsonb)
                 AS v(productsorder_id integer, return_line_item_id text, sku text, quantity integer),
                 return_shipments sh
            JOIN parcel_registrations r ON r.id = sh.registration_id AND r.order_id = sh.order_id
           WHERE sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}
             AND ${guard}
          ON CONFLICT (registration_id, productsorder_id) DO NOTHING`,
        sql`
          UPDATE registration_links k
             SET shopify_return_id = ${returnId}
            FROM return_shipments sh
           WHERE k.registration_id = sh.registration_id AND k.submission_id = sh.submission_id
             AND sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}
             AND k.decided_by = 'lifecycle'
             AND ${guard}`,
        // (b) accepted is written only here, with the Shopify return (B2).
        sql`
          UPDATE return_submissions
             SET state = 'accepted', accepted_at = now(), shopify_return_id = ${returnId}
           WHERE id = ${submissionId} AND order_id = ${orderId}
             AND ${mayBeConfirmed(sql`return_submissions`)}
             AND ${guard}`,
        // (e) Exchange reservation plan R2-1: the accepted exchange's
        // replacements are held at Amphora from now — the holds and their
        // reserve effects, in the transaction that accepts it (after (b), so
        // the statement reads it accepted). Started after commit
        // (lib/lifecycle/steps.ts runPlanned); a crash in between is recovery's.
        holdStartStatement(submissionId, orderId, request.replacements ?? [], guard),
      ];
    },
  };
}
