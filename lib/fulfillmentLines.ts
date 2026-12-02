// Shopify fulfillment line items: the identity `returnCreate` needs for each
// garment, and how many of it Shopify will still take back.
//
// NOT a "use server" module: every export of one is a callable endpoint, and
// these are internal steps of a submission, gated by their callers.
import { getFulfillmentLineItems, SHOPIFY_LIFECYCLE_API_VERSION } from "@/db/queries";
import type { FulfillmentLineItem, OrderData } from "@/types";
import { shopifyEnv } from "@/lib/server/serviceEnv";

/**
 * Resolve the Shopify FulfillmentLineItem id for each line, by its Shopify
 * line item id — never by variant: an order can carry the same variant on two
 * lines, and matching by variant gave both rows the first line's fulfillment.
 *
 * Returns the rows it resolved; the caller decides what an unresolved one
 * means. Run when the submission is proposed, so the id is part of what the
 * customer agreed to (db/submissions.ts).
 */
export async function resolveFulfillmentLineItems(
  lines: ReadonlyArray<{ productsorderId: number; lineItemId: string }>,
  totalOrder: OrderData
): Promise<Map<number, string>> {
  // Cache per fulfillment: a multi-line return usually ships in ONE parcel, so
  // this collapses N identical Shopify calls into one.
  const cache = new Map<string, any>();
  const fetchFulfillment = async (gid: string) => {
    if (!cache.has(gid)) cache.set(gid, await getFulfillmentLineItems(gid));
    return cache.get(gid);
  };

  const resolved = new Map<number, string>();
  for (const line of lines) {
    const fulfillment = totalOrder.fulfillments.find((f) =>
      f.line_items.some((item) => String(item.id) === String(line.lineItemId))
    );
    if (!fulfillment) continue;

    const response = await fetchFulfillment(fulfillment.admin_graphql_api_id);
    const match = response?.data?.fulfillmentLineItems?.edges?.find(
      (e: FulfillmentLineItem) =>
        e.node.lineItem.id === `gid://shopify/LineItem/${line.lineItemId}`
    );
    if (match) resolved.set(line.productsorderId, match.node.id);
  }
  return resolved;
}

const REFUNDABLE = `
  query RefundableByFulfillmentLineItem($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on FulfillmentLineItem {
        id
        lineItem { id refundableQuantity }
      }
    }
  }
`;

/**
 * How many of each fulfillment line item Shopify will still take back, read
 * live at confirm time. Zero once the line has been refunded — including by a
 * 0.00 refund booked in the admin — and sending a return for it fails the whole
 * mutation (#310828; lib/lifecycle/agreementCheck.ts refuses the agreement).
 *
 * An id Shopify no longer knows is ABSENT from the map, so the caller can tell
 * "gone" from "nothing left to return" — and the lifecycle refuses a return
 * for a gone line permanently (4d85c70). So absence comes only from a
 * COMPLETE, authoritative answer: HTTP success, no GraphQL errors, and
 * `nodes` answering every id asked, in order (`null` = no such node). A
 * failed or incomplete response THROWS an ordinary Error — retryable, never
 * read as "gone" (F4-1 T7 review, Codex #4).
 */
export async function refundableQuantities(
  fulfillmentLineItemIds: readonly string[]
): Promise<Map<string, number>> {
  const { adminToken, shopUrl } = shopifyEnv();
  const response = await fetch(
    `${shopUrl}/admin/api/${SHOPIFY_LIFECYCLE_API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: { "X-Shopify-Access-Token": adminToken, "Content-Type": "application/json" },
      body: JSON.stringify({ query: REFUNDABLE, variables: { ids: fulfillmentLineItemIds } }),
    }
  );
  if (!response.ok) throw new Error(`refundableQuantities: Shopify answered HTTP ${response.status}`);
  const body = await response.json();
  if (body?.errors?.length) {
    throw new Error(`refundableQuantities: ${JSON.stringify(body.errors)}`);
  }
  const nodes = body?.data?.nodes;
  if (!Array.isArray(nodes) || nodes.length !== fulfillmentLineItemIds.length) {
    throw new Error(
      `refundableQuantities: incomplete answer (asked ${fulfillmentLineItemIds.length} ids, got ` +
        `${Array.isArray(nodes) ? nodes.length : "no"} nodes)`
    );
  }
  const found = new Map<string, number>();
  nodes.forEach((node: any, i: number) => {
    const asked = fulfillmentLineItemIds[i];
    if (node === null) return; // Shopify has no node with this id
    if (node?.id === undefined) return; // a node, but not a FulfillmentLineItem
    const quantity = node.lineItem?.refundableQuantity;
    if (node.id !== asked || typeof quantity !== "number") {
      throw new Error(`refundableQuantities: incomplete answer for ${asked}: ${JSON.stringify(node)}`);
    }
    found.set(asked, quantity);
  });
  return found;
}
