// Every Shopify return on one order — the Shopify half of a stray's evidence
// (scripts/cancel-stray-submission.ts; cancel-stray plan §1, REV 2).
//
// Main writes nothing before `returnCreate`, so our own columns can prove only
// "no return RECORDED", never "none CREATED": a crash between Shopify's answer
// and `recordConfirmation` looks identical. This read closes that gap. It is
// F4's ORDER_RETURNS document (feat/change-method
// lib/lifecycle/providers/shopifyReturn.ts) plus the order's `createdAt`, sent
// through the settlement transport (one pinned API version).
//
// Complete or nothing: no answer, top-level errors, no order, a body of an
// unknown shape, a page that claims more without a cursor or with a cursor
// already seen (a repeat or a cycle), or a return with
// more line items than one page returns is `ok: false`. Whatever earlier pages
// said is dropped with it.
//
// NOT "use server". The transport is a parameter so tests can fake it.
import { z } from "zod";
import { graphQLErrors, shopifyGraphQL, type ShopifyAnswer } from "@/lib/settlement/shopify";

const ORDER_RETURNS = `
  query OrderReturns($id: ID!, $after: String) {
    order(id: $id) {
      createdAt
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

const ReturnNode = z.object({
  id: z.string().min(1),
  // Shopify's ReturnStatus (CANCELED, CLOSED, DECLINED, OPEN, REQUESTED); kept
  // as read, so a value added later is judged by the caller, not dropped here.
  status: z.string().min(1),
  returnLineItems: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean() }),
    // A node that is not a ReturnLineItem (an unverified line) has no
    // fulfillment line item: kept as null, never dropped.
    nodes: z.array(z.object({ fulfillmentLineItem: z.object({ id: z.string().min(1) }).nullable().optional() })),
  }),
});

const OrderPage = z.object({
  createdAt: z.string(),
  returns: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable().optional() }),
    nodes: z.array(ReturnNode),
  }),
});

export type ShopifyOrderReturn = { id: string; status: string; lines: Array<string | null> };

export type OrderReturnsRead =
  | { ok: true; orderCreatedAt: Date; returns: ShopifyOrderReturn[] }
  | { ok: false; reason: string };

export type ShopifyTransport = (query: string, variables: Record<string, unknown>) => Promise<ShopifyAnswer>;

export async function readOrderReturns(
  shopifyOrderId: string,
  transport: ShopifyTransport = shopifyGraphQL
): Promise<OrderReturnsRead> {
  const id = `gid://shopify/Order/${shopifyOrderId}`;
  const returns: ShopifyOrderReturn[] = [];
  let orderCreatedAt: Date | null = null;
  let after: string | null = null;
  // Every cursor Shopify handed us. One seen again means the pages loop (a
  // repeat or a cycle): the read cannot be completed, so it is unreadable —
  // refused before another request, never cut off at an arbitrary page count.
  const seen = new Set<string>();
  for (let page = 1; ; page += 1) {
    const reply = await transport(ORDER_RETURNS, { id, after });
    const where = `order ${shopifyOrderId} returns page ${page}`;
    if (reply.kind !== "answer") return { ok: false, reason: `${where}: no answer (${reply.error})` };
    const errors = graphQLErrors(reply.body);
    if (errors) return { ok: false, reason: `${where}: ${errors}` };
    const order = reply.body?.data?.order;
    if (order === null) return { ok: false, reason: `${where}: no order ${id}` };
    const parsed = OrderPage.safeParse(order);
    if (!parsed.success) {
      return { ok: false, reason: `${where}: unknown shape (${parsed.error.issues.map((i) => `${i.path.join(".") || "order"}: ${i.message}`).join("; ")})` };
    }
    const created = new Date(parsed.data.createdAt);
    if (Number.isNaN(created.getTime())) return { ok: false, reason: `${where}: createdAt ${JSON.stringify(parsed.data.createdAt)} is not a time` };
    orderCreatedAt ??= created;
    for (const node of parsed.data.returns.nodes) {
      if (node.returnLineItems.pageInfo.hasNextPage) {
        return { ok: false, reason: `${where}: return ${node.id} has more line items than one read returns` };
      }
      returns.push({
        id: node.id,
        status: node.status,
        lines: node.returnLineItems.nodes.map((n) => n.fulfillmentLineItem?.id ?? null),
      });
    }
    const { hasNextPage, endCursor } = parsed.data.returns.pageInfo;
    if (!hasNextPage) return { ok: true, orderCreatedAt, returns };
    if (!endCursor) return { ok: false, reason: `${where}: more returns, but no cursor to read them` };
    if (seen.has(endCursor)) return { ok: false, reason: `${where}: cursor ${JSON.stringify(endCursor)} repeated — the pages loop` };
    seen.add(endCursor);
    after = endCursor;
  }
}
