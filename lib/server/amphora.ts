import "server-only";
import axios from "axios";
// Base, tenant, key and shop: refuses with `ServiceNotConfigured` when this
// environment holds no Amphora keys.
import { amphoraEnv, type AmphoraEnv } from "./serviceEnv";

/**
 * Amphora Logistics Company API client (international returns/exchanges).
 *
 * Auth: `x-api-key` header; the tenant id is a path segment
 * (`{base}/{tenant}/...`). The key is Company-API-scoped only — the
 * E-Commerce API host returns 403 for it.
 *
 * Amphora arranges the carrier + garment COLLECTION, so there is no label to
 * render: a created return exposes `carrier` / `carrier_number` / `carrier_url`
 * (a tracking URL) which we surface in the customer confirmation email.
 *
 * Server-only: uses secret keys. Do not import from a client component.
 */

async function amphoraRequest<T = any>(
  method: "GET" | "POST" | "PATCH",
  path: string,
  opts: { query?: Record<string, string>; body?: unknown; timeout?: number } = {},
): Promise<T> {
  const cfg = amphoraEnv();
  return amphoraCall<T>(cfg, method, `${cfg.base}/${encodeURIComponent(cfg.tenant)}${path}`, opts);
}

/**
 * One request to an absolute Company API URL (a path above, or a `next_url`).
 * The listing reader (lib/server/amphoraListing.ts) passes a timeout, an
 * abort signal and `maxRedirects: 0`; writes pass none of them, as before.
 */
export async function amphoraCall<T = any>(
  cfg: AmphoraEnv,
  method: "GET" | "POST" | "PATCH",
  url: string,
  opts: {
    query?: Record<string, string>;
    body?: unknown;
    timeout?: number;
    signal?: AbortSignal;
    maxRedirects?: number;
  } = {},
): Promise<T> {
  const res = await axios.request<T>({
    method,
    url,
    params: opts.query,
    data: opts.body,
    // No timeout unless the caller sets one (the lifecycle's effects do:
    // a timeout there is an answer — "ambiguous" — not a hang).
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.maxRedirects !== undefined ? { maxRedirects: opts.maxRedirects } : {}),
    headers: {
      "x-api-key": cfg.apiKey,
      Accept: "application/json",
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    // Let callers decide on non-2xx via thrown error (axios throws by default).
  });
  return res.data;
}

/**
 * Where the next page of a listing is, or null at the end.
 *
 * Company API pagination (company-api.yaml, tag "Pagination"): a listing
 * returns `next_url` while results remain and `null` at the end; the client
 * requests the URL it was given. The spec's example is a path under the API
 * base (`/{company_id}/orders?created_after=…`); live responses are followed as
 * absolute URLs (shameless-agent/tools/amph_scan.py). Both are accepted, and
 * nothing else: an absolute URL on another origin would carry our API key
 * there, and any other shape is refused rather than guessed at.
 */
export function nextAmphoraPage(base: string, next: unknown): string | null {
  if (next === null || next === undefined || next === "") return null;
  if (typeof next !== "string") throw new Error(`Amphora next_url is not a string: ${JSON.stringify(next)}`);
  const origin = new URL(base).origin;
  let url: URL;
  if (/^https?:\/\//i.test(next)) url = new URL(next);
  else if (next.startsWith("/")) url = new URL(`${base.replace(/\/+$/, "")}${next}`);
  else throw new Error(`Amphora next_url has an unknown shape: ${next}`);
  if (url.origin !== origin) throw new Error(`Amphora next_url ${next} leaves ${origin}`);
  return url.toString();
}

/** Every page of `GET /returns` for this filter, following `next_url` to the end. */
async function getAllReturnPages(
  query: Record<string, string>,
  /** F4-3 §8: the timeout of each page call (the caller's budget). None = no timeout. */
  timeout?: () => number
): Promise<AmphoraReturn[]> {
  const cfg = amphoraEnv();
  type Page = { return_orders?: AmphoraReturn[]; returns?: AmphoraReturn[]; next_url?: string | null };
  const all: AmphoraReturn[] = [];
  const seen = new Set<string>();
  let page = await amphoraCall<Page>(cfg, "GET", `${cfg.base}/${encodeURIComponent(cfg.tenant)}/returns`, {
    query,
    ...(timeout ? { timeout: timeout() } : {}),
  });
  for (;;) {
    all.push(...(page.return_orders ?? page.returns ?? []));
    const next = nextAmphoraPage(cfg.base, page.next_url);
    if (!next) return all;
    // A cursor that repeats would loop forever: a provider fault, said out loud.
    if (seen.has(next)) throw new Error(`Amphora next_url repeated: ${next}`);
    seen.add(next);
    page = await amphoraCall<Page>(cfg, "GET", next, timeout ? { timeout: timeout() } : {});
  }
}

// ── Types (subset of the fields we use) ──────────────────────────────────────

export type AmphoraLineItem = { sku: string; quantity: number };

export type AmphoraReturn = {
  id: string;
  /** Amphora's order reference, `SHP <shopify order id>`: the order link. The
   *  return `id` is NOT one (API-created returns are `RET <n>`). */
  order_id?: string | null;
  external_id: string | null;
  internal_status: string;
  name: string | null;
  warehouse_id?: string;
  exchange_order_id?: string | null;
  carrier?: string | null;
  carrier_number?: string | null;
  carrier_url?: string | null;
  /** Creation stamp. */
  time?: string | null;
  /** Set when the parcel reaches the warehouse / when the count is finished.
   *  Bare local stamps or offset-aware; read with `parseAmphoraStamp`. */
  time_received?: string | null;
  time_processed?: string | null;
  /** Counts arrive as STRINGS ("0" is truthy); read with `amphoraCount`. */
  items?: Array<{
    sku: string | null;
    quantity: number | string;
    quantity_received?: number | string;
    product_id?: string;
  }>;
  exchange_items?: Array<{ sku: string | null; quantity: number; product_id?: string }>;
  shipping_address_country_code?: string | null;
};

export type CreateReturnInput = {
  /** Amphora-internal order id. */
  orderId: string;
  items: AmphoraLineItem[];
  /** Our own reference for idempotency/reconciliation (e.g. our return id). */
  externalId: string;
  /** ISO-8601 timestamp. */
  time: string;
  name?: string;
  customerEmail?: string;
  customerPhone?: string;
  shippingAddress?: string;
  shippingAddress2?: string;
  shippingCity?: string;
  shippingCountryCode?: string;
  shippingZip?: string;
  shippingName?: string;
  /** Move straight to APPROVED so the collection is arranged immediately. */
  autoApprove?: boolean;
};

export type CreateOrderInput = {
  /** Order id we assign (must be unique in Amphora). */
  id: string;
  name?: string;
  time: string;
  price: number;
  currency: string;
  items: Array<{ sku: string; quantity: number; price: string }>;
  customerEmail?: string;
  customerPhone?: string;
  shippingAddress: string;
  shippingAddress2?: string;
  shippingCity: string;
  shippingCountryCode: string;
  shippingZip: string;
  shippingName: string;
  /** Free-form; candidate mechanism for linking an exchange to its return. */
  metadata?: Record<string, unknown>;
};

// ── Order id ─────────────────────────────────────────────────────────────────

/**
 * Amphora's internal order id for a standard order is `"SHP " + the Shopify
 * legacyResourceId` (verified against live data: #39613 → "SHP 12952047911238",
 * #310443 → "SHP 13125264638278"). Our `orders.id` IS that Shopify id, so we can
 * derive the Amphora order id with no network call and no dependence on
 * Amphora's `/orders` retention window.
 *
 * An ORDER reference only (a return's `order_id` field), never a RETURN id:
 * Amphora issues return ids as `SHP <id>` or `RET <n>` (#313313, 2026-12-02).
 * Act on a return by the id Amphora gave us and we stored
 * (lib/server/amphoraReturnOf.ts).
 */
export function amphoraOrderIdFromShopifyId(shopifyOrderId: string): string {
  return `SHP ${shopifyOrderId}`;
}

// ── Reads (safe to run against production) ───────────────────────────────────

/** Every return for one order name, across ALL pages (F4 R3: a read-back that
 *  stops at page one can miss the record it is looking for). */
export async function getAmphoraReturnsByOrderName(orderName: string): Promise<AmphoraReturn[]> {
  return getAllReturnPages({ order_names: orderName });
}

/** The returns of these order names (max 50 per the spec), across all pages. */
export async function getAmphoraReturnsByOrderNames(orderNames: readonly string[]): Promise<AmphoraReturn[]> {
  if (orderNames.length === 0) return [];
  if (orderNames.length > 50) throw new Error(`getAmphoraReturnsByOrderNames: ${orderNames.length} names, the API takes at most 50`);
  return getAllReturnPages({ order_names: orderNames.join(",") });
}

/** The returns with these Amphora ids (max 50 per the spec), across all pages. */
export async function getAmphoraReturnsByIds(ids: readonly string[], timeout?: () => number): Promise<AmphoraReturn[]> {
  if (ids.length === 0) return [];
  if (ids.length > 50) throw new Error(`getAmphoraReturnsByIds: ${ids.length} ids, the API takes at most 50`);
  return getAllReturnPages({ ids: ids.join(",") }, timeout);
}

// ── Writes (create real returns/collections — never call during discovery) ───

/**
 * Build the `POST /{company_id}/returns` body.
 *
 * Pure and exported so the shape is unit-testable without a network call — the
 * shape is the whole risk here. Amphora validates strictly: any property it
 * does not recognise fails the ENTIRE request with a 422 listing the offenders,
 * so a field in the wrong place is indistinguishable from an unsupported one
 * unless you know the schema.
 *
 * `auto_approve` is a SIBLING of `return_order`, not a member of it (Company
 * API v1.3.0). Nesting it produced 422 "Invalid properties: {'auto_approve'}",
 * which was misread as Amphora lacking auto-approval at all; the flag was
 * dropped and every international return then sat unapproved at PENDING, with
 * no carrier and no collection ever scheduled.
 */
export function buildCreateReturnBody(
  input: CreateReturnInput,
  shopName: string
) {
  const return_order = {
    order_id: input.orderId,
    items: input.items.map((i) => ({ sku: i.sku, quantity: i.quantity })),
    shop_name: shopName,
    external_id: input.externalId,
    time: input.time,
    ...(input.name ? { name: input.name } : {}),
    ...(input.customerEmail ? { customer_email: input.customerEmail } : {}),
    ...(input.customerPhone ? { customer_phone: input.customerPhone } : {}),
    ...(input.shippingAddress ? { shipping_address: input.shippingAddress } : {}),
    ...(input.shippingAddress2 ? { shipping_address2: input.shippingAddress2 } : {}),
    ...(input.shippingCity ? { shipping_address_city: input.shippingCity } : {}),
    ...(input.shippingCountryCode
      ? { shipping_address_country_code: input.shippingCountryCode }
      : {}),
    ...(input.shippingZip ? { shipping_address_zip: input.shippingZip } : {}),
    ...(input.shippingName ? { shipping_address_name: input.shippingName } : {}),
  };

  return {
    return_order,
    ...(input.autoApprove ? { auto_approve: true } : {}),
  };
}

/** Create a return (Amphora arranges carrier + garment collection). */
export async function createAmphoraReturn(input: CreateReturnInput): Promise<AmphoraReturn> {
  const cfg = amphoraEnv();
  return postAmphoraReturnBody(buildCreateReturnBody(input, cfg.shopName));
}

/** `POST /returns` with a body already built (the lifecycle freezes it first). */
export async function postAmphoraReturnBody(
  body: ReturnType<typeof buildCreateReturnBody>,
  opts: { timeout?: number } = {}
): Promise<AmphoraReturn> {
  const data = await amphoraRequest<{ return_order: AmphoraReturn }>("POST", "/returns", { body, ...opts });
  return data.return_order;
}

/**
 * Transition an existing return to APPROVED — `PATCH /returns/{id}/approve`.
 *
 * Until this happens the return sits at PENDING with no warehouse and no
 * carrier, and no collection is ever scheduled ("it needs to be approved in
 * order to be processed"). `createAmphoraReturn` with `autoApprove` covers the
 * normal path; this is the recovery route for returns already stranded at
 * PENDING.
 *
 * Omit `carrierData` and Amphora assigns the warehouse and arranges the
 * collection — the international path.
 *
 * Pass `carrierData` and the return becomes EXTERNAL: one shipped on a carrier
 * we arranged, which Amphora records and expects but does not transport. That
 * is the Spanish path, where the parcel travels on our own Correos label.
 *
 * This is the ONLY endpoint that accepts it. `POST /returns` takes just
 * `return_order` and `auto_approve` (company-api.yaml); `carrier_data` sent
 * there is accepted and silently ignored — a probe on 2026-08-11 returned 201
 * with `carrier: null`, which reads exactly like success.
 */
export type AmphoraCarrierData = {
  carrier: string;
  carrier_number: string;
  carrier_url: string;
};

export async function approveAmphoraReturn(
  returnId: string,
  carrierData?: AmphoraCarrierData,
  opts: { timeout?: number } = {}
): Promise<AmphoraReturn> {
  const data = await amphoraRequest<{ return_order: AmphoraReturn }>(
    "PATCH",
    `/returns/${encodeURIComponent(returnId)}/approve`,
    { body: carrierData ? { carrier_data: carrierData } : {}, ...opts },
  );
  return data.return_order;
}

/**
 * Cancel a return. Verified live 2026-08-11: the record then disappears from
 * `GET /returns` entirely.
 *
 * Throws on a non-2xx (axios default), deliberately — `cancelReturnFunction`
 * treats a failure here as fatal and aborts before any money moves.
 */
export async function cancelAmphoraReturn(returnId: string): Promise<AmphoraReturn> {
  const data = await amphoraRequest<{ return_order: AmphoraReturn }>(
    "PATCH",
    `/returns/${encodeURIComponent(returnId)}/cancel`,
  );
  return data.return_order;
}

// ── Tickets (company-api.yaml, tag "Tickets") ────────────────────────────────
//
// One open ticket per (type, order): `tickets/create` refuses a second with a
// 422. A ticket is bound to an Amphora ORDER (`order_id` / `entity_id`), never
// to a return id (#313313: a `RET <n>` return belongs to its `SHP <id>`
// order). The id `add_message` takes is the row's `gap` as `tickets/get`
// returns it ("{type} {order id} {source}"; shameless-agent amphora-api.md,
// verified 2026-09-09). A message carries no id of its own: Amphora's stamp
// `date` is the only identity it exposes (shameless-agent tools/tickets.py
// `ack --through` matches on it).

/** The registered company user Amphora accepts for us (a personal address 422s). */
export const AMPHORA_COMPANY_USER = "hello@shamelesscollective.com";

export type AmphoraTicketMessage = { date?: string; side?: string; user?: string; message?: string };
export type AmphoraTicket = {
  gap?: string | null;
  legacy_gap?: string | null;
  ticket_uid?: string | null;
  entity_id?: string | null;
  scope?: string | null;
  subcategory?: string | null;
  is_closed?: boolean;
  messages?: AmphoraTicketMessage[];
};

/** Every ticket on one Amphora entity (an order id), open and closed. Read-only. */
export async function getAmphoraTickets(entityId: string, opts: { timeout?: number } = {}): Promise<AmphoraTicket[]> {
  const data = await amphoraRequest<{ tickets?: AmphoraTicket[] }>("POST", "/tickets/get", { body: { entity_id: entityId }, ...opts });
  return data?.tickets ?? [];
}

/** `tickets/create` on an Amphora order, as our company user. One-way: a sent ticket cannot be unsent. */
export async function createAmphoraTicket(
  input: { orderId: string; subcategory: string; message: string },
  opts: { timeout?: number } = {}
): Promise<{ ticket_id?: string; order_id?: string }> {
  return amphoraRequest("POST", "/tickets/create", {
    body: {
      ticket_type: "order",
      subcategory: input.subcategory,
      message: input.message,
      order_id: input.orderId,
      company_user: { email: AMPHORA_COMPANY_USER },
    },
    ...opts,
  });
}

/** `tickets/add_message` on an OPEN ticket, by its id (`gap`). One-way. */
export async function addAmphoraTicketMessage(ticketId: string, message: string, opts: { timeout?: number } = {}): Promise<void> {
  await amphoraRequest("POST", "/tickets/add_message", { body: { id: ticketId, message, user: AMPHORA_COMPANY_USER }, ...opts });
}

// ── Stock holds (exchange reservation plan, company-api.yaml tag "Orders") ──
//
// A replacement is held at Amphora by a B2B order with `flags:
// ["reserve_stock"]` shipped to Amphora's own warehouse: once Amphora
// allocates it (PROCESSING_RESERVED_STOCK) the unit leaves `available` until
// the order is cancelled (live test 2026-12-06). Amphora picks the order's id
// (`API <hex>-<our id>`), so the order is found by its NAME — ours,
// `#RSV-<hold id>` (drizzle/0029) — and Amphora's id is stored once read.

/** Amphora's own warehouse: a reservation ships nowhere (it is never prepared). */
export const AMPHORA_RESERVE_WAREHOUSE = {
  name: "Amphora Logistics",
  address: "Calle Pelaya 25",
  city: "Algete",
  zip: "28110",
  countryCode: "ES",
} as const;

export type AmphoraOrder = {
  id: string;
  name?: string | null;
  internal_status?: string | null;
  unblock_time?: string | null;
};

/**
 * The `POST /{company_id}/orders` body that holds `units` of `sku` until
 * `unblockTime` (OrderInput: B2B + reserve_stock + unblock_time). Pure, so its
 * shape is unit-testable without a network call. Price 0: nothing is sold.
 */
export function buildReserveOrderBody(input: {
  /** Our id for the order (the hold's id): Amphora prefixes it with its own. */
  id: string;
  /** Our name for the order (`#RSV-<hold id>`): how it is read back. */
  name: string;
  sku: string;
  units: number;
  /** ISO-8601. */
  time: string;
  /** ISO-8601: Amphora's backstop; we release first. */
  unblockTime: string;
  /** The customer's order number, for the warehouse remark. */
  orderNumber: string;
}) {
  return {
    order: {
      id: input.id,
      name: input.name,
      time: input.time,
      price: 0,
      currency: "EUR",
      items: [{ sku: input.sku, quantity: input.units, price: "0" }],
      shipping_address_name: AMPHORA_RESERVE_WAREHOUSE.name,
      shipping_address: AMPHORA_RESERVE_WAREHOUSE.address,
      shipping_address_city: AMPHORA_RESERVE_WAREHOUSE.city,
      shipping_address_zip: AMPHORA_RESERVE_WAREHOUSE.zip,
      shipping_address_country_code: AMPHORA_RESERVE_WAREHOUSE.countryCode,
      preparation_type: "B2B",
      flags: ["reserve_stock"],
      unblock_time: input.unblockTime,
      warehouse_remark: `RESERVA de cambio ${input.orderNumber}, NO PREPARAR`,
    },
  };
}

/** `POST /orders` with a body already built (the effect freezes it first). Amphora answers 201 `{}`. */
export async function postAmphoraOrderBody(body: ReturnType<typeof buildReserveOrderBody>, opts: { timeout?: number } = {}): Promise<void> {
  await amphoraRequest("POST", "/orders", { body, ...opts });
}

/** The orders with these names (max 50 per the spec), across all pages. */
export async function getAmphoraOrdersByNames(names: readonly string[], opts: { timeout?: number } = {}): Promise<AmphoraOrder[]> {
  if (names.length === 0) return [];
  if (names.length > 50) throw new Error(`getAmphoraOrdersByNames: ${names.length} names, the API takes at most 50`);
  const cfg = amphoraEnv();
  type Page = { orders?: AmphoraOrder[]; next_url?: string | null };
  const all: AmphoraOrder[] = [];
  const seen = new Set<string>();
  const call = (url: string, query?: Record<string, string>) =>
    amphoraCall<Page>(cfg, "GET", url, { ...(query ? { query } : {}), ...(opts.timeout ? { timeout: opts.timeout } : {}) });
  let page = await call(`${cfg.base}/${encodeURIComponent(cfg.tenant)}/orders`, { order_names: names.join(",") });
  for (;;) {
    all.push(...(page.orders ?? []));
    const next = nextAmphoraPage(cfg.base, page.next_url);
    if (!next) return all;
    if (seen.has(next)) throw new Error(`Amphora next_url repeated: ${next}`);
    seen.add(next);
    page = await call(next);
  }
}

/** `POST /orders/{id}/cancel`: 200, or a 400 for an order already cancelled or past cancelling. */
export async function cancelAmphoraOrder(orderId: string, opts: { timeout?: number } = {}): Promise<void> {
  await amphoraRequest("POST", `/orders/${encodeURIComponent(orderId)}/cancel`, { ...opts });
}

/** Create an outbound order (the replacement leg of an exchange). */
export async function createAmphoraOrder(input: CreateOrderInput): Promise<unknown> {
  const order = {
    id: input.id,
    time: input.time,
    price: input.price,
    currency: input.currency,
    items: input.items.map((i) => ({ sku: i.sku, quantity: i.quantity, price: i.price })),
    shipping_address: input.shippingAddress,
    shipping_address_city: input.shippingCity,
    shipping_address_country_code: input.shippingCountryCode,
    shipping_address_zip: input.shippingZip,
    shipping_address_name: input.shippingName,
    ...(input.name ? { name: input.name } : {}),
    ...(input.shippingAddress2 ? { shipping_address2: input.shippingAddress2 } : {}),
    ...(input.customerEmail ? { customer_email: input.customerEmail } : {}),
    ...(input.customerPhone ? { customer_phone: input.customerPhone } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
  return amphoraRequest("POST", "/orders", { body: { order } });
}
