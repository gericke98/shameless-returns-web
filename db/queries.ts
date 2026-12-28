// NOT "use server": every export of such a module is a public endpoint
// anyone can call with arguments of their choosing, and these are internal
// reads (customer emails, orders, tracking). Only server code imports them.
import "@shopify/shopify-api/adapters/node";
import { deadlineCut, type Budget } from "@/lib/budget";
import { cache } from "react";
import db, { writeDb } from "./drizzle";
import { and, desc, eq, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import { orders, productsOrder, returnLabels } from "./schema";
import { OrderData, OrderLineItem, type Product } from "@/types";
import type { ReturnCreateInput } from "@/lib/returnPayload";
import { pickRefundTransaction } from "@/lib/refundTransaction";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { shopifyEnv } from "@/lib/server/serviceEnv";
import { describeError, describeErrorWithStack } from "@/lib/describeError";
import { factKey, toGrams, toVariantFact, VariantFactsUnreadable, type VariantFact } from "@/lib/variantFacts";
import { variantGid } from "@/lib/shopifyIds";

// The shop to call and the headers to call it with. Refuses with
// `ServiceNotConfigured` when this environment holds no Shopify keys.
const createSession = (): { shopUrl: string; headers: Record<string, string> } => {
  const { adminToken, shopUrl } = shopifyEnv();
  return {
    shopUrl,
    headers: {
      "X-Shopify-Access-Token": adminToken,
      "Content-Type": "application/json",
    },
  };
};

export const getOrderById = cache(async (id: string) => {
  const order = await db.query.orders.findFirst({
    where: eq(orders.id, id),
    with: {
      products: true,
    },
  });
  return order;
});

/**
 * The same read, deliberately NOT wrapped in `cache()`.
 *
 * React's `cache()` dedupes a value for the duration of one render pass, which
 * is right for a page that reads an order from several components. It is wrong
 * for anything long-lived: `/api/cron/amphora-sync` runs over and over on warm,
 * reused serverless instances, and in production it kept reading a snapshot
 * taken before any status had been written —
 *
 *   [amphora-sync][diag] #310905: read returnStatus=null
 *     locator="1Z3EF3229113605089" vs amphora="TRAVELLING"
 *
 * `locator`, written when the return was created, was present; `returnStatus`,
 * written by the first sync, was not. So every run concluded the status had
 * changed and wrote it again. That was harmless only because
 * `collectionScheduled` is disarmed by a stored locator — `returnReceived` is
 * guarded by nothing but that comparison, and would have emailed the customer
 * on every single run once a return reached RECEIVED.
 *
 * Any caller that acts on what it reads — the poller, the status webhook —
 * must use this one.
 */
export async function getOrderByIdFresh(id: string) {
  return db.query.orders.findFirst({
    where: eq(orders.id, id),
    with: {
      products: true,
    },
  });
}

/**
 * Look an order up by its public number ("#310972").
 *
 * Needed by the Amphora status webhook: its payload carries no `external_id`,
 * so when the return id lacks the `SHP ` prefix, the order NAME is the only
 * link back to us.
 */
export const getOrderByNumber = cache(async (orderNumber: string) => {
  const order = await db.query.orders.findFirst({
    where: eq(orders.orderNumber, orderNumber),
    with: {
      products: true,
    },
  });
  return order;
});

/** Uncached, for the same reason as `getOrderByIdFresh` — see there. */
export async function getOrderByNumberFresh(orderNumber: string) {
  return db.query.orders.findFirst({
    where: eq(orders.orderNumber, orderNumber),
    with: {
      products: true,
    },
  });
}

export const getOrderProductsById = cache(async (id: string) => {
  const data = await db.query.productsOrder.findMany({
    where: eq(productsOrder.orderId, id),
  });
  return data;
});

export async function getOrderQuery(orderNumber: string) {
  const session = createSession();
  // El %23 es lo mismo que poner #
  const url = `${session.shopUrl}/admin/api/2024-04/orders.json?query=name:%23${orderNumber}`;

  try {
    const response = await fetch(url, { headers: session.headers });
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    const data = await response.json();
    return data.orders[0];
  } catch (error) {
    console.error("Error fetching orders:", describeErrorWithStack(error));
    throw error;
  }
}

/**
 * The order, read BY ITS ID (REST `orders/{id}.json`), or null when Shopify
 * answers that it has no such order (404).
 *
 * Null is an authoritative answer — the lifecycle refuses a return for it
 * permanently (4d85c70) — so only Shopify's own "not found" produces it: any
 * other failure, or a 200 without an order, THROWS (retryable). It used to be
 * a search (`orders.json?query=id:…`), whose empty result also meant "not
 * open", "not indexed yet" or "the filter was ignored" — never proof of
 * absence (F4-1 T7 review, Codex #4).
 */
export async function getOrderTotal(orderId: string) {
  if (!/^\d+$/.test(orderId)) throw new Error(`getOrderTotal: "${orderId}" is not a Shopify order id`);
  const session = createSession();
  const url = `${session.shopUrl}/admin/api/2024-04/orders/${orderId}.json`;

  try {
    const response = await fetch(url, { headers: session.headers });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    const data = await response.json();
    if (!data?.order || String(data.order.id) !== orderId) {
      throw new Error(`getOrderTotal: Shopify answered 200 without order ${orderId}`);
    }
    return data.order;
  } catch (error) {
    console.error("Error fetching orders:", describeErrorWithStack(error));
    throw error;
  }
}

/**
 * The transactions of an order, for choosing what a refund is charged against.
 * Null on any failure — the caller stores null, which the refund lane refuses
 * with `no-refund-transaction` and the cron alerts on.
 */
export async function getOrderTransactions(orderId: string) {
  const session = createSession();
  const url = `${session.shopUrl}/admin/api/2025-01/graphql.json`;
  const query = `
    query orderTransactions($id: ID!) {
      order(id: $id) {
        transactions { id kind status amountSet { shopMoney { amount } } }
      }
    }
  `;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: session.headers,
      body: JSON.stringify({ query, variables: { id: `gid://shopify/Order/${orderId}` } }),
    });
    const data = await response.json();
    return data?.data?.order?.transactions ?? null;
  } catch (error) {
    console.error("getOrderTransactions failed:", describeErrorWithStack(error));
    return null;
  }
}

/**
 * What the return window counts from (lib/returnWindow.ts): when the order was
 * placed and, per fulfillment, the delivery date the carrier reported to
 * Shopify. REST does not carry `deliveredAt`, so this is GraphQL.
 *
 * Throws on any failure, including a 200 with GraphQL errors or no order: a
 * read that failed is never "no delivery date" (which sends the customer to
 * support) — the lookup answers "try again" instead.
 *
 * `fulfillments` is read WITHOUT `first`: the argument only truncates the
 * array (it is not a paginated connection), and the window needs every live
 * fulfillment to find the last delivery.
 */
/**
 * The ONE Shopify order whose number is `#${orderNumber}`, by its exact name —
 * never a search's first hit. GraphQL `orders` covers every status (open,
 * closed, cancelled, archived). Throws when none or more than one matches.
 */
export async function findOrderByNumber(orderNumber: string): Promise<{ id: string; name: string }> {
  if (!/^\d+$/.test(orderNumber)) throw new Error(`findOrderByNumber: "${orderNumber}" is not an order number`);
  const session = createSession();
  const response = await fetch(`${session.shopUrl}/admin/api/2025-01/graphql.json`, {
    method: "POST",
    headers: session.headers,
    body: JSON.stringify({
      query: `query ordersByName($q: String!) { orders(first: 5, query: $q) { nodes { id name } } }`,
      variables: { q: `name:#${orderNumber}` },
    }),
  });
  if (!response.ok) throw new Error(`findOrderByNumber: HTTP ${response.status}`);
  const data = await response.json();
  if (data?.errors?.length) throw new Error(`findOrderByNumber: ${JSON.stringify(data.errors).slice(0, 300)}`);
  const exact = (data?.data?.orders?.nodes ?? []).filter((o: any) => o?.name === `#${orderNumber}`);
  if (exact.length !== 1) throw new Error(`findOrderByNumber: ${exact.length} orders are named #${orderNumber}`);
  const id = String(exact[0].id).match(/^gid:\/\/shopify\/Order\/(\d+)$/)?.[1];
  if (!id) throw new Error(`findOrderByNumber: unexpected id ${exact[0].id}`);
  return { id, name: orderNumber };
}

export async function getOrderDeliveries(
  orderId: string | number
): Promise<{ orderedAt: Date; fulfillments: { status: string; deliveredAt: string | null }[] }> {
  if (!/^\d+$/.test(String(orderId))) throw new Error(`getOrderDeliveries: "${orderId}" is not a Shopify order id`);
  const session = createSession();
  const url = `${session.shopUrl}/admin/api/2025-01/graphql.json`;
  const query = `
    query orderDeliveries($id: ID!) {
      order(id: $id) {
        createdAt
        fulfillments { status deliveredAt }
      }
    }
  `;
  const response = await fetch(url, {
    method: "POST",
    headers: session.headers,
    body: JSON.stringify({ query, variables: { id: `gid://shopify/Order/${orderId}` } }),
  });
  if (!response.ok) throw new Error(`getOrderDeliveries: HTTP ${response.status}`);
  const data = await response.json();
  if (data?.errors?.length) throw new Error(`getOrderDeliveries: ${JSON.stringify(data.errors).slice(0, 300)}`);
  const order = data?.data?.order;
  if (!order?.createdAt || !Array.isArray(order.fulfillments)) {
    throw new Error(`getOrderDeliveries: no order ${orderId} in Shopify's answer`);
  }
  return {
    orderedAt: new Date(order.createdAt),
    fulfillments: order.fulfillments.map((f: any) => ({ status: String(f.status), deliveredAt: f.deliveredAt ?? null })),
  };
}

/**
 * The `returnCreate` document: today's confirm path (`createReturn`) and the
 * lifecycle's `shopify_return` effect send the same one.
 */
export const RETURN_CREATE_MUTATION = `
      mutation CreateReturn($input: ReturnInput!) {
        returnCreate(returnInput: $input) {
          return {
            id
            name
            # Every line, with how many of it Shopify is returning (2026-01
            # ReturnLineItemType.quantity: Int!), read to the last page: the
            # lifecycle accepts a return only when it is exactly the agreement.
            returnLineItems(first: 250) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                quantity
                ... on ReturnLineItem {
                  fulfillmentLineItem { id }
                }
              }
            }
            exchangeLineItems(first: 25) {
              nodes { id quantity variantId }
            }
            order {
              transactions(first: 10) {
                id
                # Both are load-bearing: without them there is nothing to tell a
                # settled payment from a failed attempt, which is how an
                # unfiltered transactions[0] came to be stored as the refund
                # target. See lib/refundTransaction.ts.
                kind
                status
                amountSet { shopMoney { amount currencyCode } }
              }
            }
          }
          userErrors { field message }
        }
      }
    `;

/**
 * The Admin API version the return lifecycle speaks (F4-1 T9.5, R2-1): an
 * explicit SUPPORTED version. `2025-01` was retired and Shopify already served
 * it as `2026-01` (fall-forward), so pinning it changes no behaviour. The
 * lifecycle's documents rely on 2026-01's `ReturnLineItemType.quantity: Int!`
 * ("the quantity being returned").
 */
export const SHOPIFY_LIFECYCLE_API_VERSION = "2026-01";

/** A Shopify Admin GraphQL answer as received: the HTTP status and the parsed
 *  body (undefined when the body was not JSON). */
export type ShopifyGraphQLResponse = { status: number; body: any };

/**
 * One Admin GraphQL call (SHOPIFY_LIFECYCLE_API_VERSION), returning what came back rather than
 * deciding what it means — the lifecycle classifies it (sent or not, refused
 * or ambiguous). A transport failure THROWS: whether the request left is the
 * caller's question, answered from the error.
 */
export async function shopifyGraphQL(
  query: string,
  variables: Record<string, unknown>,
  opts: { timeoutMs?: number } = {}
): Promise<ShopifyGraphQLResponse> {
  const session = createSession();
  const response = await fetch(`${session.shopUrl}/admin/api/${SHOPIFY_LIFECYCLE_API_VERSION}/graphql.json`, {
    method: "POST",
    headers: session.headers,
    body: JSON.stringify({ query, variables }),
    ...(opts.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
  });
  const text = await response.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

/**
 * Rev 5 code review (P1-5): the same call as a READ with a typed outcome. The
 * boundary is the transport itself, not an error's wording: the session (the
 * configuration) and the request body are built OUTSIDE it and throw as
 * before; anything `fetch` or the body read throws is, by the Fetch spec, a
 * transport failure (network error, abort, timeout) — `no-answer`, reported
 * by the error's NAME only (no provider text crosses this boundary).
 */
export type ShopifyGraphQLRead = ({ kind: "answer" } & ShopifyGraphQLResponse) | { kind: "no-answer"; error: string };

export async function readShopifyGraphQL(query: string, variables: Record<string, unknown>): Promise<ShopifyGraphQLRead> {
  const session = createSession();
  const request = {
    method: "POST",
    headers: session.headers,
    body: JSON.stringify({ query, variables }),
  };
  let status: number;
  let text: string;
  try {
    const response = await fetch(`${session.shopUrl}/admin/api/${SHOPIFY_LIFECYCLE_API_VERSION}/graphql.json`, request);
    status = response.status;
    text = await response.text();
  } catch (error: any) {
    return { kind: "no-answer", error: String(error?.name ?? "Error") };
  }
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { kind: "answer", status, body };
}

/**
 * Create ONE Shopify return for a whole submission.
 *
 * Was called once per line, which gave order #310756 two returns for one
 * parcel and charged the return shipping fee twice. The payload is built by
 * `buildReturnInput` (pure, tested); this function only talks to Shopify.
 *
 * Sent as GraphQL VARIABLES rather than an interpolated document. The previous
 * version pasted the customer's free-text note into the mutation string and
 * relied on JSON.stringify to quote it — correct, but one edit away from an
 * injection into a document that creates returns and moves money.
 */
export async function createReturn(input: ReturnCreateInput) {
  const session = createSession();
  const shopifyGraphQLUrl = `${session.shopUrl}/admin/api/2025-01/graphql.json`;

  const query = RETURN_CREATE_MUTATION;

  try {
    const response = await fetch(shopifyGraphQLUrl, {
      method: "POST",
      headers: session.headers,
      body: JSON.stringify({ query, variables: { input } }),
    });

    const data = await response.json();

    if (data.errors || data.data?.returnCreate?.userErrors?.length > 0) {
      console.error(
        "Error creating return:",
        JSON.stringify(data.errors || data.data.returnCreate.userErrors)
      );
      return {
        success: false as const,
        errors: data.errors || data.data?.returnCreate?.userErrors,
      };
    }

    const returnData = data.data.returnCreate.return;
    // The LARGEST SETTLED payment, not `transactions[0]`. A customer whose
    // first attempt failed and who then paid again has the dead attempt first,
    // and storing it strands their refund permanently.
    const transactionData = pickRefundTransaction(returnData.order?.transactions);

    return {
      success: true as const,
      data: {
        id: returnData.id as string,
        name: returnData.name as string,
        returnLineItems: returnData.returnLineItems.nodes,
        exchangeLineItems: returnData.exchangeLineItems.nodes,
        // Null rather than a fallback id. There is no safe second choice here:
        // any other transaction on the order is one Shopify has already told us
        // cannot take a refund.
        transactionId: transactionData?.id ?? null,
        transactionAmount: transactionData?.amountSet?.shopMoney?.amount ?? null,
      },
    };
  } catch (error) {
    console.error("Fetch error:", describeErrorWithStack(error));
    return { success: false as const, error };
  }
}

export async function getFulfillmentLineItems(fulfillmentId: string) {
  const session = createSession();
  const shopifyGraphQLUrl = `${session.shopUrl}/admin/api/2025-01/graphql.json`;

  const query = `
    query FulfillmentShow($id: ID!) {
      fulfillment(id: $id) {
        fulfillmentLineItems(first: 10) {
          edges {
            node {
              id
              lineItem {
                id
                title
                # How many of this line Shopify will still take back. Zero once
                # the line has been refunded — including by a 0.00 refund booked
                # in the admin — and sending a return for it fails the whole
                # mutation. See lib/returnPayload.ts.
                refundableQuantity
                variant {
                  id
                }
              }
              quantity
              originalTotalSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
            }
          }
        }
        status
        estimatedDeliveryAt
        location {
          id
          legacyResourceId
        }
        service {
          handle
        }
        trackingInfo(first: 10) {
          company
          number
          url
        }
        originAddress {
          address1
          address2
          city
          countryCode
          provinceCode
          zip
        }
      }
    }
  `;

  try {
    const response = await fetch(shopifyGraphQLUrl, {
      method: "POST",
      headers: session.headers,
      body: JSON.stringify({
        query,
        variables: {
          id: fulfillmentId,
        },
      }),
    });

    const data = await response.json();

    if (data.errors) {
      console.error("Error fetching fulfillment data:", data.errors);
      return { success: false, errors: data.errors };
    }

    return { success: true, data: data.data.fulfillment };
  } catch (error) {
    console.error("Error:", describeErrorWithStack(error));
    return { success: false, error };
  }
}

/**
 * The fields every Product reader selects, so `getProduct` and `getProducts`
 * hand the exchange dialog ONE shape. `status` is load-bearing: the dialog
 * offers a size only when `isOfferedReplacement` (lib/replacementCatalogue.ts)
 * sees an ACTIVE product, so a reader that omitted it disabled every size.
 */
const PRODUCT_FIELDS = `
  id
  title
  status
  handle
  description
  images(first: 1) {
    edges {
      node {
        url
        src: url
      }
    }
  }
  variants(first: 50) {
    edges {
      node {
        id
        price
        # Today's regular price: what a carried discount is measured against
        # (plan 2026-12-15 Q1 = A). A scalar: no extra cost points.
        compareAtPrice
        title
        inventoryQuantity
        # Drives the weight band a return is priced in. Lives under
        # inventoryItem because ProductVariant.weight is deprecated.
        # Needs the read_inventory scope in addition to read_products.
        inventoryItem {
          measurement {
            weight {
              value
              unit
            }
          }
        }
      }
    }
  }
`;

/** A Shopify product node (selected with PRODUCT_FIELDS) as the app's `Product`. */
function toProduct(node: any): Product {
  node.image = { src: node.images?.edges?.[0]?.node?.src ?? "" };
  for (const edge of node.variants?.edges ?? []) {
    edge.node.grams = toGrams(edge.node.inventoryItem?.measurement?.weight);
  }
  return node as Product;
}

/** The product as Shopify reports it now; null when Shopify has no such product (deleted). */
export async function getProduct(id: string): Promise<Product | null> {
  const session = createSession();
  const shopifyGraphQLUrl = `${session.shopUrl}/admin/api/graphql.json`;

  const query = `
    query getProduct($id: ID!) {
      product(id: $id) {
        ${PRODUCT_FIELDS}
      }
    }
  `;

  try {
    const response = await fetch(shopifyGraphQLUrl, {
      method: "POST",
      headers: session.headers,
      body: JSON.stringify({
        query,
        variables: { id: `gid://shopify/Product/${id}` },
      }),
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const { data, errors } = await response.json();

    if (errors) {
      console.error("GraphQL Errors:", errors);
      throw new Error("GraphQL query failed");
    }

    // A deleted product is `null`, not an error: the page shows the line
    // without it and its valuation refuses it (original-absent).
    return data?.product ? toProduct(data.product) : null;
  } catch (error) {
    console.error("Error fetching product:", describeErrorWithStack(error));
    throw error;
  }
}

/**
 * A variant as Shopify reports it now. `productStatus` is what
 * `isOfferedProduct` (lib/replacementCatalogue.ts) decides an exchange on, the
 * same policy the dialog offers. `inventoryQuantity` is Shopify's mirror of
 * stock: a display hint only (the dashboard shows it); whether a replacement
 * can be shipped is Amphora's answer (lib/server/amphoraStock.ts, FX).
 */
export type VariantInfo = {
  productTitle: string;
  variantTitle: string;
  productId: string;
  productStatus: string | null;
  inventoryQuantity: number | null;
  availableForSale: boolean;
};

export async function getVariantsByIds(variantIds: string[]): Promise<Record<string, VariantInfo>> {
  const uniqueIds = Array.from(new Set(variantIds)).filter(Boolean);
  if (uniqueIds.length === 0) {
    return {};
  }

  const query = `
    query getVariants($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant {
          id
          title
          inventoryQuantity
          availableForSale
          product {
            id
            title
            status
          }
        }
      }
    }
  `;

  try {
    const variantInfoById: Record<string, VariantInfo> = {};
    // ProductVariant + product: 2 points a node, so a full 250-id batch costs 500.
    for (const { nodes } of await shopifyNodes(query, uniqueIds, 250)) {
      for (const node of nodes) {
        if (!node?.id || !node?.product?.title) continue;
        variantInfoById[node.id] = {
          productTitle: node.product.title,
          variantTitle: node.title,
          productId: String(node.product.id ?? ""),
          productStatus: node.product.status ?? null,
          inventoryQuantity: typeof node.inventoryQuantity === "number" ? node.inventoryQuantity : null,
          availableForSale: node.availableForSale === true,
        };
      }
    }
    return variantInfoById;
  } catch (error) {
    console.error("Error fetching variants:", describeErrorWithStack(error));
    throw error;
  }
}

/**
 * The shared `nodes(ids:)` transport: one pinned API version, batches of at
 * most `batchSize` ids (Shopify refuses an input array over 250, and a single
 * query may not cost more than 1000 points), and a throw — never a partial
 * answer — on an HTTP or GraphQL failure in ANY batch. Each batch comes back
 * with the ids it asked for, so a caller can match nodes by the GID Shopify
 * returned rather than by position.
 */
async function shopifyNodes(
  query: string,
  ids: readonly string[],
  batchSize: number,
  /** F4-3 R2-9 / D8-A: the caller's Budget — asked before every batch, its share is the batch's timeout. */
  budget?: { budget: Budget; what: string }
): Promise<Array<{ requested: string[]; nodes: any[] }>> {
  const session = createSession();
  const shopifyGraphQLUrl = `${session.shopUrl}/admin/api/2025-01/graphql.json`;
  const batches: Array<{ requested: string[]; nodes: any[] }> = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    const requested = ids.slice(i, i + batchSize);
    const timeout = budget?.budget.timeoutFor(budget.what) ?? null;
    let response: Response;
    try {
      response = await fetch(shopifyGraphQLUrl, {
        method: "POST",
        headers: session.headers,
        body: JSON.stringify({ query, variables: { ids: requested } }),
        ...(timeout ? { signal: AbortSignal.timeout(timeout.ms) } : {}),
      });
    } catch (error) {
      // D8-A: a batch the caller's own deadline cut is the budget's, not Shopify's.
      throw deadlineCut(timeout, error, `${budget?.what ?? "a Shopify nodes"} page`) ?? error;
    }
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    const { data, errors } = await response.json();
    if (errors) {
      console.error("GraphQL Errors:", errors);
      throw new Error("GraphQL query failed");
    }
    if (!Array.isArray(data?.nodes)) throw new Error("GraphQL response carries no nodes list");
    batches.push({ requested, nodes: data.nodes });
  }
  return batches;
}

/**
 * Ids per `readVariantFacts` request. Each node selects five objects
 * (ProductVariant, product, inventoryItem, measurement, weight), one point
 * each, so 250 ids would request 1250 points — over Shopify's 1000-point
 * single-query limit (shopify.dev/docs/api/usage/limits). 100 requests 500.
 */
export const VARIANT_FACTS_BATCH = 100;

const VARIANT_FACTS_QUERY = `
    query variantFacts($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant {
          id
          price
          compareAtPrice
          product {
            id
            status
            title
          }
          # ProductVariant.weight is deprecated; the weight lives on the
          # inventory item (needs read_inventory as well as read_products).
          inventoryItem {
            measurement {
              weight {
                value
                unit
              }
            }
          }
        }
      }
    }
  `;

/**
 * What Shopify says now about each exact variant in `ids` (bare or GID): the
 * facts a valuation reads (lib/variantFacts.ts). Every id is accounted for:
 *   - not a variant id ("", "  ", "abc", "__proto__") → `invalid`, keyed by
 *     the id exactly as supplied (never sent, never dropped);
 *   - a null node → `absent`;
 *   - otherwise `found`, matched by the GID Shopify returned.
 * Throws `VariantFactsUnreadable` on an HTTP or GraphQL failure in any batch,
 * a node for an id never asked for, the same GID twice, a malformed node, or
 * an answer that does not account for every requested id: a partial map is
 * never returned, so nothing downstream can mistake a failed read for a fact.
 */
export async function readVariantFacts(ids: readonly (string | number | null | undefined)[]): Promise<Map<string, VariantFact>> {
  const out = new Map<string, VariantFact>();
  const wanted = new Set<string>();
  for (const id of ids) {
    // null/undefined: no id supplied, nothing to read (the valuation names a
    // missing selection itself). Anything supplied is accounted for.
    const key = factKey(id);
    if (key === null) continue;
    const gid = variantGid(key);
    if (gid) wanted.add(gid);
    else out.set(key, { kind: "invalid", id: key });
  }
  if (wanted.size === 0) return out;

  let batches: Array<{ requested: string[]; nodes: any[] }>;
  try {
    batches = await shopifyNodes(VARIANT_FACTS_QUERY, Array.from(wanted), VARIANT_FACTS_BATCH);
  } catch (error) {
    throw new VariantFactsUnreadable(describeError(error));
  }
  for (const { requested, nodes } of batches) {
    // One entry per id asked, null for a variant that does not exist.
    // Anything else is not an answer to this question.
    if (nodes.length !== requested.length) {
      throw new VariantFactsUnreadable(`asked for ${requested.length} ids, got ${nodes.length} nodes`);
    }
    const asked = new Set(requested);
    const seen = new Set<string>();
    for (const node of nodes) {
      if (node === null) continue;
      const fact = toVariantFact({
        id: node?.id,
        price: node?.price,
        compareAtPrice: node?.compareAtPrice,
        productId: node?.product?.id,
        status: node?.product?.status,
        productTitle: node?.product?.title,
        grams: toGrams(node?.inventoryItem?.measurement?.weight),
      });
      if (!fact) throw new VariantFactsUnreadable(`malformed node ${JSON.stringify(node)}`);
      if (!asked.has(fact.variantGid)) throw new VariantFactsUnreadable(`node ${fact.variantGid} was never requested`);
      if (seen.has(fact.variantGid)) throw new VariantFactsUnreadable(`node ${fact.variantGid} returned twice`);
      seen.add(fact.variantGid);
      out.set(fact.variantGid, fact);
    }
    for (const gid of requested) if (!seen.has(gid)) out.set(gid, { kind: "absent", variantGid: gid });
  }
  return out;
}

/**
 * Fetch Shopify variant SKUs by variant id (numeric or GID). Returns a map keyed
 * by the numeric variant id. Amphora's SKU == the Shopify variant SKU (verified),
 * so these are exactly what `createAmphoraReturn` needs.
 */
export async function getVariantSkusByIds(
  variantIds: string[],
  /** F4-3 R2-9: asked before every page (throws BudgetExhausted); its share is the page's timeout. */
  budget?: Budget
): Promise<Record<string, string>> {
  const numericIds = Array.from(new Set(variantIds))
    .map((id) => String(id).replace(/^gid:\/\/shopify\/ProductVariant\//, ""))
    .filter(Boolean);
  if (numericIds.length === 0) return {};

  const gids = numericIds.map((id) => `gid://shopify/ProductVariant/${id}`);
  const query = `
    query getVariantSkus($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant { id sku }
      }
    }
  `;

  try {
    const skusById: Record<string, string> = {};
    // `nodes` is capped by Shopify's cost limits; 40 keeps us well inside it.
    // The auto-approve cron resolves every pending line of a whole sweep in one
    // call, so this list is a backlog, not a handful.
    for (const { nodes } of await shopifyNodes(query, gids, 40, budget ? { budget, what: "a Shopify SKU read" } : undefined)) {
      for (const node of nodes) {
        if (!node?.id || !node?.sku) continue;
        const numeric = String(node.id).replace(/^gid:\/\/shopify\/ProductVariant\//, "");
        skusById[numeric] = node.sku;
      }
    }
    return skusById;
  } catch (error) {
    console.error("Error fetching variant SKUs:", describeErrorWithStack(error));
    throw error;
  }
}

export async function getProducts() {
  const session = createSession();
  const shopifyGraphQLUrl = `${session.shopUrl}/admin/api/graphql.json`;

  const query = `
    query getProducts {
      products(first: 250, query: "status:ACTIVE") {
        edges {
          node {
            ${PRODUCT_FIELDS}
          }
        }
      }
    }
  `;

  try {
    const response = await fetch(shopifyGraphQLUrl, {
      method: "POST",
      headers: session.headers,
      body: JSON.stringify({
        query,
      }),
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const { data, errors } = await response.json();

    if (errors) {
      console.error("GraphQL Errors:", errors);
      throw new Error("GraphQL query failed");
    }

    const products: Product[] = data.products.edges.map(({ node }: { node: any }) => toProduct(node));

    return products;
  } catch (error) {
    console.error("Error fetching products:", describeErrorWithStack(error));
    throw error;
  }
}

/**
 * The newest label PDF stored for one parcel REGISTRATION of the order (F4-2
 * §4), or null if we hold none. Written by the lifecycle's `correos_label`
 * effect with its registration; a re-registration is a new registration with
 * its own labels.
 *
 * Null for anything registered before 2026-08-17 — those PDFs were never kept
 * and cannot be recovered from Correos.
 */
export async function latestRegistrationLabel(orderId: string, registrationId: string) {
  const [label] = await db
    .select()
    .from(returnLabels)
    .where(and(eq(returnLabels.orderId, orderId), eq(returnLabels.registrationId, registrationId)))
    .orderBy(desc(returnLabels.createdAt), desc(returnLabels.id))
    .limit(1);
  return label ?? null;
}

/**
 * Shopify's own view of whether a return is finished.
 *
 * `productsorder.refunded` is written in exactly ONE place — the dashboard
 * button — so any return settled in the Shopify admin instead leaves our flag
 * false forever. Measured 2026-08-25: 52 of 168 unsettled lines were already
 * CLOSED or CANCELED in Shopify. Anything settling automatically must ask
 * Shopify, or it pays those customers twice.
 *
 * A return that cannot be read is ABSENT from the result, never defaulted —
 * `decideAutoApprove` treats absence as ineligible.
 */
export async function getReturnStatusesByIds(
  returnIds: string[],
  /** F4-3 R2-9: asked before every page (throws BudgetExhausted); its share is the page's timeout. */
  budget?: Budget
): Promise<Record<string, string>> {
  const ids = Array.from(new Set(returnIds.filter(Boolean)));
  if (ids.length === 0) return {};

  const session = createSession();
  const shopifyGraphQLUrl = `${session.shopUrl}/admin/api/2025-01/graphql.json`;
  const query = `
    query getReturnStatuses($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on Return { id status }
      }
    }
  `;

  const statuses: Record<string, string> = {};
  // `nodes` is capped by Shopify's cost limits; 40 keeps us well inside it.
  for (let i = 0; i < ids.length; i += 40) {
    let response: Response;
    const timeout = budget?.timeoutFor("a Shopify return-status read") ?? null;
    try {
      response = await fetch(shopifyGraphQLUrl, {
        method: "POST",
        headers: session.headers,
        body: JSON.stringify({ query, variables: { ids: ids.slice(i, i + 40) } }),
        ...(timeout ? { signal: AbortSignal.timeout(timeout.ms) } : {}),
      });
    } catch (error) {
      // D8-A: a request whose timeout was the caller's own deadline (mid-
      // pagination) and that timed out is the budget's, not Shopify's.
      throw deadlineCut(timeout, error, "a Shopify return-status page") ?? error;
    }
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    const { data, errors } = await response.json();
    if (errors) {
      console.error("GraphQL Errors:", errors);
      throw new Error("GraphQL query failed");
    }
    for (const node of data?.nodes ?? []) {
      if (node?.id && node?.status) statuses[node.id] = node.status;
    }
  }
  return statuses;
}
