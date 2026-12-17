// The four providers the return lifecycle talks to — Shopify (fetch), Amphora
// (axios.request), Correos and Postmark (axios.post) — as in-process fakes at
// the TRANSPORT, for Workflow integration tests: under @workflow/vitest the
// steps run from a generated bundle in which project-local modules cannot be
// mocked, so the fakes sit where the bundle leaves the process (global fetch,
// the axios package). Every request is recorded, so a test counts sends.
//
// Shopify answers are projected through `answerQuery` (tests/support/
// shopifyFake.ts): a reader that forgets to select a field gets it missing,
// as in production.
import { answerQuery } from "./shopifyFake";

export type Sent = { provider: "shopify" | "amphora" | "correos" | "postmark"; op: string; body: any };

export type ProviderBehaviour = {
  /** A customer return REQUESTED in Shopify holds the order's lines (plan §G call 1). */
  shopifyRequested?: boolean;
  /** Correos registers the parcel; `pdf: false` = no <Fichero> in the answer (B10). */
  correos?: { pdf: boolean };
  /** Postmark refuses (ErrorCode) instead of accepting. */
  postmarkRefuses?: boolean;
  /** Postmark answers this HTTP status with no readable outcome (a 5xx: ambiguous). */
  postmarkStatus?: number;
  /** Amphora answers the create POST with this HTTP status (default 200). */
  amphoraCreateStatus?: number;
  /** Amphora answers the approve PATCH with this HTTP status (default 200). */
  amphoraApproveStatus?: number;
  /** Shopify resolves no SKU for any variant. */
  noSkus?: boolean;
  /** Shopify no longer has the order's fulfillment line items (`nodes: [null, …]`). */
  shopifyLinesGone?: boolean;
  /** returnCreate creates the return, then its answer is lost (HTTP 502): the effect becomes unknown. */
  shopifyCreateLost?: boolean;
  /** Amphora answers a reserve_stock order POST with this HTTP status (default 201). */
  amphoraReserveStatus?: number;
  /** The reserve order is created, then its answer is lost (HTTP 502). */
  amphoraReserveLost?: boolean;
  /** The status a created order reads (default NEW; PROCESSING_RESERVED_STOCK once allocated). */
  amphoraOrderStatus?: string;
  /** Amphora answers an order cancel with this HTTP status (default 200). */
  amphoraCancelStatus?: number;
  /** The cancel answers 200 but the order does not read CANCELLED (yet). */
  amphoraCancelNotApplied?: boolean;
  /** Amphora answers every listing GET (/orders, /returns) with this HTTP status: an incomplete read. */
  amphoraListStatus?: number;
  /**
   * The order's delivery facts, as Shopify's `orderDeliveries` read returns them
   * (db/queries.ts getOrderDeliveries: Admin GraphQL `Order.createdAt: DateTime!`,
   * `Order.fulfillments: [Fulfillment!]!` with `status: FulfillmentStatus!` and
   * `deliveredAt: DateTime`). The 15-day window counts from them
   * (lib/returnWindow.ts). Unset: placed 5 days ago, delivered yesterday — the
   * window is open.
   */
  orderDeliveries?: { createdAt: string; fulfillments: { status: string; deliveredAt: string | null }[] };
};

/**
 * `... on Type { a b }` → `a b`: an inline fragment's fields, merged into the
 * enclosing selection (each fixture node is of the one type its query asks
 * for). `answerQuery` reads plain selection sets only.
 */
export function flattenInlineFragments(query: string): string {
  let text = query;
  for (;;) {
    const at = text.search(/\.\.\.\s*on\s+\w+\s*\{/);
    if (at < 0) return text;
    const open = text.indexOf("{", at);
    let depth = 0;
    let close = open;
    for (; close < text.length; close++) {
      if (text[close] === "{") depth++;
      if (text[close] === "}" && --depth === 0) break;
    }
    text = `${text.slice(0, at)} ${text.slice(open + 1, close)} ${text.slice(close + 1)}`;
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function fakeProviders() {
  const sent: Sent[] = [];
  const behaviour: ProviderBehaviour = {};
  const amphoraReturns = new Map<string, any>();
  /** Listing-only fields per return (order_id, items): the write answers above carry neither. */
  const amphoraListed = new Map<string, Record<string, unknown>>();
  /** Amphora orders (reserve_stock holds), by Amphora's id. */
  const amphoraOrders = new Map<string, any>();
  /** Shopify returns created, by id (read back by `ReturnById`). */
  const shopifyReturns = new Map<string, any>();
  let nextReturn = 1;
  let nextMessage = 1;

  const shopifyRoot = (query: string, variables: any): Record<string, unknown> => {
    if (query.includes("RefundableByFulfillmentLineItem")) {
      return {
        nodes: (variables.ids as string[]).map((id) =>
          behaviour.shopifyLinesGone ? null : { id, lineItem: { id: `${id}/li`, refundableQuantity: 1 } }
        ),
      };
    }
    if (query.includes("OrderReturns")) {
      const nodes = behaviour.shopifyRequested
        ? [
            {
              id: "gid://shopify/Return/77",
              status: "REQUESTED",
              returnLineItems: {
                pageInfo: { hasNextPage: false },
                nodes: [{ fulfillmentLineItem: { id: "gid://shopify/FulfillmentLineItem/1" } }],
              },
            },
          ]
        : [];
      return { order: { returns: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } };
    }
    if (query.includes("ReturnById")) {
      const ret = shopifyReturns.get(variables.id);
      return { node: ret ?? null };
    }
    if (query.includes("returnCreate")) {
      const input = variables.input;
      const created = {
            id: "gid://shopify/Return/1",
            name: "#R1",
            returnLineItems: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: input.returnLineItems.map((l: any, i: number) => ({
                id: `gid://shopify/ReturnLineItem/${i + 1}`,
                // Shopify returns what it was asked to (2026-01 ReturnLineItemType.quantity).
                quantity: l.quantity,
                fulfillmentLineItem: { id: l.fulfillmentLineItemId },
              })),
            },
            exchangeLineItems: { nodes: [] },
            order: {
              transactions: [
                {
                  id: "gid://shopify/OrderTransaction/1",
                  kind: "SALE",
                  status: "SUCCESS",
                  amountSet: { shopMoney: { amount: "80.00", currencyCode: "EUR" } },
                },
              ],
            },
          };
      shopifyReturns.set(created.id, { ...created, order: { ...created.order, id: input.orderId } });
      return { returnCreate: { return: created, userErrors: [] } };
    }
    if (query.includes("orderDeliveries")) {
      const day = 86_400_000;
      const facts = behaviour.orderDeliveries ?? {
        createdAt: new Date(Date.now() - 5 * day).toISOString(),
        fulfillments: [{ status: "SUCCESS", deliveredAt: new Date(Date.now() - day).toISOString() }],
      };
      return { order: { id: variables.id, ...facts } };
    }
    if (query.includes("getVariantSkus")) {
      return {
        nodes: (variables.ids as string[]).map((id) => (behaviour.noSkus ? { id, sku: null } : { id, sku: `SKU-${id.split("/").pop()}` })),
      };
    }
    throw new Error(`fake Shopify: unexpected query ${query.slice(0, 80)}`);
  };

  const fetch = async (url: unknown, init?: { body?: string }) => {
    const href = String(url);
    const order = href.match(/\/orders\/(\d+)\.json$/);
    if (order) {
      sent.push({ provider: "shopify", op: "order", body: order[1] });
      const money = { amount: "80.00", currency_code: "EUR" };
      return json({ order: { id: Number(order[1]), total_price_set: { shop_money: money, presentment_money: money } } });
    }
    if (href.endsWith("/graphql.json")) {
      const { query, variables } = JSON.parse(String(init?.body ?? "{}"));
      const op = String(query).match(/(?:query|mutation)\s+(\w+)/)?.[1] ?? "?";
      sent.push({ provider: "shopify", op, body: variables });
      if (op === "CreateReturn" && behaviour.shopifyCreateLost) {
        shopifyRoot(query, variables); // it happened; the answer never arrives
        return json({ errors: "upstream" }, 502);
      }
      return json({ data: answerQuery(flattenInlineFragments(query), shopifyRoot(query, variables)) });
    }
    throw new Error(`fake fetch: unexpected ${href}`);
  };

  /** axios.post: Correos SOAP and Postmark. */
  const post = async (url: string, body: any) => {
    if (url.includes("postmark")) {
      sent.push({ provider: "postmark", op: String(body?.Tag ?? "email"), body });
      if (behaviour.postmarkStatus) return { status: behaviour.postmarkStatus, data: "upstream error" };
      if (behaviour.postmarkRefuses) return { status: 422, data: { ErrorCode: 300, Message: "Invalid 'To'" } };
      return { status: 200, data: { ErrorCode: 0, MessageID: `pm-${nextMessage++}` } };
    }
    if (url.toLowerCase().includes("correos")) {
      sent.push({ provider: "correos", op: "PreRegistro", body });
      const fichero = (behaviour.correos?.pdf ?? true) ? "<Fichero>JVBERi0xLjQ=</Fichero>" : "";
      return {
        status: 200,
        data: `<soapenv:Envelope><soapenv:Body><RespuestaPreregistroEnvio><Resultado>0</Resultado><Bulto><CodEnvio>PQ7700001</CodEnvio>${fichero}</Bulto></RespuestaPreregistroEnvio></soapenv:Body></soapenv:Envelope>`,
      };
    }
    throw new Error(`fake axios.post: unexpected ${url}`);
  };

  /** axios.request: the Amphora Company API. */
  const request = async (config: { method: string; url: string; params?: any; data?: any }) => {
    const path = new URL(config.url).pathname;
    if (config.method === "POST" && path.endsWith("/returns")) {
      sent.push({ provider: "amphora", op: "create", body: config.data });
      if (behaviour.amphoraCreateStatus && behaviour.amphoraCreateStatus !== 200) {
        throw Object.assign(new Error(`Request failed with status code ${behaviour.amphoraCreateStatus}`), {
          isAxiosError: true,
          response: { status: behaviour.amphoraCreateStatus, data: { detail: "Invalid properties" } },
        });
      }
      const id = `RET ${nextReturn++}`;
      const auto = config.data?.auto_approve === true;
      const ret = {
        id,
        external_id: config.data?.return_order?.external_id ?? null,
        name: config.data?.return_order?.name ?? null,
        internal_status: auto ? "APROVED" : "PENDING",
        carrier: auto ? "UPS" : null,
        carrier_number: auto ? "1Z999" : null,
        carrier_url: auto ? "https://ups.example/1Z999" : null,
      };
      amphoraReturns.set(id, ret);
      // What only the LISTING carries (the write's answer is unchanged).
      amphoraListed.set(id, {
        order_id: config.data?.return_order?.order_id ?? null,
        items: (config.data?.return_order?.items ?? []).map((i: any) => ({ sku: i.sku ?? null, product_id: null, quantity: i.quantity, quantity_received: 0 })),
      });
      return { data: { return_order: ret } };
    }
    const approve = path.match(/\/returns\/([^/]+)\/approve$/);
    if (config.method === "PATCH" && approve) {
      const id = decodeURIComponent(approve[1]);
      sent.push({ provider: "amphora", op: "approve", body: { id, ...config.data } });
      const status = behaviour.amphoraApproveStatus ?? 200;
      if (status !== 200) {
        throw Object.assign(new Error(`Request failed with status code ${status}`), {
          isAxiosError: true,
          response: { status, data: { detail: "not approvable" } },
        });
      }
      const ret = { ...amphoraReturns.get(id), id, internal_status: "APROVED", ...config.data?.carrier_data };
      amphoraReturns.set(id, ret);
      // What only the LISTING carries (the write's answer is unchanged).
      amphoraListed.set(id, {
        order_id: config.data?.return_order?.order_id ?? null,
        items: (config.data?.return_order?.items ?? []).map((i: any) => ({ sku: i.sku ?? null, product_id: null, quantity: i.quantity, quantity_received: 0 })),
      });
      return { data: { return_order: ret } };
    }
    // Orders (company-api.yaml tag "Orders"): Amphora picks the id
    // (`API <hex>-<our id>`, live test 2026-12-06), found by NAME.
    if (config.method === "POST" && path.endsWith("/orders")) {
      sent.push({ provider: "amphora", op: "reserve", body: config.data });
      const status = behaviour.amphoraReserveStatus ?? 201;
      if (status >= 300) {
        throw Object.assign(new Error(`Request failed with status code ${status}`), {
          isAxiosError: true,
          response: { status, data: { detail: "Invalid properties" } },
        });
      }
      const order = config.data?.order ?? {};
      const id = `API 8D0F0EC5-${order.id}`;
      amphoraOrders.set(id, { id, name: order.name ?? null, internal_status: behaviour.amphoraOrderStatus ?? "NEW", body: order });
      if (behaviour.amphoraReserveLost) {
        throw Object.assign(new Error("Request failed with status code 502"), {
          isAxiosError: true,
          response: { status: 502, data: "upstream" },
        });
      }
      return { status, data: {} };
    }
    if (config.method === "GET" && behaviour.amphoraListStatus && (path.endsWith("/orders") || path.endsWith("/returns"))) {
      sent.push({ provider: "amphora", op: path.endsWith("/orders") ? "orders" : "list", body: config.params });
      throw Object.assign(new Error(`Request failed with status code ${behaviour.amphoraListStatus}`), {
        isAxiosError: true,
        response: { status: behaviour.amphoraListStatus, data: "unavailable" },
      });
    }
    if (config.method === "GET" && path.endsWith("/orders")) {
      sent.push({ provider: "amphora", op: "orders", body: config.params });
      const names = String(config.params?.order_names ?? "").split(",").filter(Boolean);
      const orders = [...amphoraOrders.values()]
        .filter((o) => names.length === 0 || names.includes(o.name))
        .map((o) => ({ id: o.id, name: o.name, internal_status: o.internal_status }));
      return { data: { orders, next_url: null } };
    }
    const cancelOrder = path.match(/\/orders\/([^/]+)\/cancel$/);
    if (config.method === "POST" && cancelOrder) {
      const id = decodeURIComponent(cancelOrder[1]);
      sent.push({ provider: "amphora", op: "cancel-order", body: { id } });
      const status = behaviour.amphoraCancelStatus ?? 200;
      if (status !== 200) {
        throw Object.assign(new Error(`Request failed with status code ${status}`), {
          isAxiosError: true,
          response: { status, data: { message: "Order already cancelled or not cancellable" } },
        });
      }
      const order = amphoraOrders.get(id);
      if (!order) {
        throw Object.assign(new Error("Request failed with status code 404"), {
          isAxiosError: true,
          response: { status: 404, data: { message: "Order not found" } },
        });
      }
      if (!behaviour.amphoraCancelNotApplied) order.internal_status = "CANCELLED";
      return { data: { message: "Order cancelled successfully" } };
    }
    if (config.method === "GET" && path.endsWith("/returns")) {
      sent.push({ provider: "amphora", op: "list", body: config.params });
      const ids = String(config.params?.ids ?? "").split(",").filter(Boolean);
      const name = config.params?.order_names;
      const return_orders = [...amphoraReturns.values()].filter(
        (r) => (ids.length === 0 || ids.includes(r.id)) && (name === undefined || r.name === name)
      );
      // A complete listing document (lib/server/amphoraListing.ts ListedReturnSchema): every required key present.
      const listed = return_orders.map((r) => ({
        time: null,
        time_approved: null,
        time_received: null,
        time_processed: null,
        time_carrier_delivered: null,
        carrier: null,
        carrier_number: null,
        carrier_url: null,
        items: [],
        ...amphoraListed.get(r.id),
        ...r,
      }));
      return { data: { return_orders: listed, next_url: null } };
    }
    throw new Error(`fake axios.request: unexpected ${config.method} ${config.url}`);
  };

  const count = (provider: Sent["provider"], op?: string) =>
    sent.filter((s) => s.provider === provider && (op === undefined || s.op === op)).length;

  return {
    sent,
    behaviour,
    amphoraReturns,
    amphoraOrders,
    fetch,
    post,
    request,
    count,
    reset() {
      sent.length = 0;
      amphoraReturns.clear();
      amphoraListed.clear();
      amphoraOrders.clear();
      shopifyReturns.clear();
      for (const k of Object.keys(behaviour)) delete (behaviour as any)[k];
    },
  };
}
