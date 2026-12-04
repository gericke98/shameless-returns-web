import "server-only";
import axios from "axios";
import { z } from "zod";
// Base, tenant, key and shop: refuses with `ServiceNotConfigured` when this
// environment holds no Amphora keys.
import { amphoraEnv, type AmphoraEnv } from "./serviceEnv";
import { describeError } from "@/lib/describeError";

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
  opts: { query?: Record<string, string>; body?: unknown } = {},
): Promise<T> {
  const cfg = amphoraEnv();
  return amphoraCall<T>(cfg, method, `${cfg.base}/${encodeURIComponent(cfg.tenant)}${path}`, opts);
}

/** One request to an absolute Company API URL (a path above, or a `next_url`). */
async function amphoraCall<T = any>(
  cfg: AmphoraEnv,
  method: "GET" | "POST" | "PATCH",
  url: string,
  opts: { query?: Record<string, string>; body?: unknown } = {},
): Promise<T> {
  const res = await axios.request<T>({
    method,
    url,
    params: opts.query,
    data: opts.body,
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
 *
 * (Verbatim from F4, feat/change-method lib/server/amphora.ts.)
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

// ── The authoritative listing (cancel-stray plan REV 3) ──────────────────────

/**
 * One record of `GET /returns`, as far as absence needs it. Every field is
 * REQUIRED to be there in this type (company-api.yaml `Return`; live records
 * all carry `order_id`, memory "Amphora RET ids + SHP shadows"): a record
 * that lacks one cannot be bound to an order or ruled out, so its page is
 * unreadable rather than partly read. Other fields pass through unchecked.
 */
const ListedReturn = z.object({
  id: z.string().min(1),
  /** Amphora's order reference, "SHP <shopify order id>" for a Shopify order. */
  order_id: z.string().min(1),
  /** Ours: the Shopify order id, set by every return this app creates. Null on Amphora's own. */
  external_id: z.string().nullable(),
  internal_status: z.string(),
});
export type ListedAmphoraReturn = z.infer<typeof ListedReturn>;

/**
 * `next_url` is REQUIRED here, and only an explicit `null` ends the listing
 * (company-api.yaml, tag "Pagination": "When `next_url` is `null`, you've
 * reached the end"). A page without the field, or with an empty one, says
 * nothing about completeness, so it is unreadable — never "no more records"
 * (Codex code review P1: either shape used to cancel a stray).
 */
const ReturnsPage = z.object({
  return_orders: z.array(ListedReturn),
  next_url: z.union([z.string().min(1), z.null()]),
});

export type AmphoraReturnsListing =
  | { ok: true; records: ListedAmphoraReturn[]; pages: number; createdAfter: string }
  | { ok: false; reason: string };

/** `created_after` in the spec's format (YYYY-MM-DDTHH:mm:ss), UTC. */
const amphoraStamp = (at: Date) => at.toISOString().slice(0, 19);

/**
 * EVERY return Amphora lists as created at or after `since`, every page, each
 * record validated. The only answer that can prove a return is absent: the
 * caller looks for records bound to an order (`amphoraReturnsBoundTo`) in a
 * complete read.
 *
 * Not `getAmphoraReturnsByOrderName`: an order NAME is not an id, the
 * `order_names` filter lags behind writes (#313313: it showed a stale PENDING
 * after an approve that `?ids=` already showed), and that helper turns a body
 * it does not recognise into []. The Company API has no filter by `order_id`
 * or `external_id`, so the read is the whole listing from a lower bound the
 * caller derives from data (the order's creation time).
 *
 * Never throws and never guesses: an HTTP error, missing keys, a body or a
 * record of an unknown shape, a page whose `next_url` is missing or empty, or
 * pagination that cannot be completed (a cursor that repeats, leaves
 * Amphora's origin, or has an unknown shape) is `ok: false` with the reason.
 */
export async function readAmphoraReturnsSince(since: Date): Promise<AmphoraReturnsListing> {
  const createdAfter = amphoraStamp(since);
  let cfg: AmphoraEnv;
  try {
    cfg = amphoraEnv();
  } catch (error) {
    return { ok: false, reason: describeError(error) };
  }
  const records: ListedAmphoraReturn[] = [];
  const seen = new Set<string>();
  let pages = 0;
  let url: string | null = `${cfg.base}/${encodeURIComponent(cfg.tenant)}/returns`;
  let query: Record<string, string> | undefined = { created_after: createdAfter };
  while (url) {
    pages += 1;
    let body: unknown;
    try {
      body = await amphoraCall<unknown>(cfg, "GET", url, query ? { query } : {});
    } catch (error) {
      return { ok: false, reason: `GET /returns page ${pages}: ${describeError(error)}` };
    }
    const page = ReturnsPage.safeParse(body);
    if (!page.success) {
      return { ok: false, reason: `GET /returns page ${pages}: unknown shape (${page.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")})` };
    }
    records.push(...page.data.return_orders);
    let next: string | null = null;
    try {
      // A non-empty string: where the next page is, or why it cannot be followed.
      if (page.data.next_url !== null) next = nextAmphoraPage(cfg.base, page.data.next_url);
    } catch (error) {
      return { ok: false, reason: `GET /returns page ${pages}: ${describeError(error)}` };
    }
    // A cursor that repeats would loop forever: a provider fault, said out loud.
    if (next && seen.has(next)) return { ok: false, reason: `GET /returns page ${pages}: Amphora next_url repeated: ${next}` };
    if (next) seen.add(next);
    url = next;
    query = undefined;
  }
  return { ok: true, records, pages, createdAfter };
}

/**
 * The records of a complete listing that are bound to one Shopify order, by
 * stable ids only: Amphora's `order_id` ("SHP <id>"), our own `external_id`
 * (the order id, written by every return this app creates), or a record
 * whose own id is "SHP <id>". Never the name.
 */
export function amphoraReturnsBoundTo(records: readonly ListedAmphoraReturn[], shopifyOrderId: string): ListedAmphoraReturn[] {
  const shp = amphoraOrderIdFromShopifyId(shopifyOrderId);
  return records.filter((r) => r.order_id === shp || r.external_id === shopifyOrderId || r.id === shp);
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
  /** Amphora-internal order id (resolve via resolveAmphoraOrderId). */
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
 * Amphora's `/orders` retention window. Prefer this over `resolveAmphoraOrderId`.
 */
export function amphoraOrderIdFromShopifyId(shopifyOrderId: string): string {
  return `SHP ${shopifyOrderId}`;
}

// ── Reads (safe to run against production) ───────────────────────────────────

/**
 * Map a Shopify order name (e.g. "#310228") to Amphora's internal order id via
 * `/orders`. Fallback for when only the name is known — note `/orders` has a
 * retention window, so orders long past their return window may not be found
 * (use `amphoraOrderIdFromShopifyId` when you have the Shopify order id).
 * Returns null if Amphora has no matching order.
 */
export async function resolveAmphoraOrderId(orderName: string): Promise<string | null> {
  // `order_names` is a selective server-side filter, but /orders applies a
  // narrow default time window when `created_after` is omitted — so an older
  // order (whose return arrives weeks later) wouldn't be found. Widen the
  // window generously; the name filter still returns only the match(es).
  const createdAfter = new Date(Date.now() - 730 * 24 * 60 * 60 * 1000).toISOString();
  const data = await amphoraRequest<{ orders?: Array<{ id: string; name?: string }> }>(
    "GET",
    "/orders",
    { query: { order_names: orderName, created_after: createdAfter } },
  );
  const orders = data.orders ?? [];
  // Prefer an exact name match; fall back to the first result.
  const match = orders.find((o) => o.name === orderName) ?? orders[0];
  return match?.id ?? null;
}

/**
 * Fetch the Amphora return(s) for an order name — used after creation to read
 * back the assigned carrier + tracking for the confirmation email.
 */
/**
 * Every return on the tenant, newest page first.
 *
 * Used by the status-sync cron, which has no order name to look up — it is
 * discovering which of OUR returns (the ones carrying `external_id`) have moved
 * since we last saw them. Amphora's own Shopify-channel returns come back with
 * `external_id: null` and are not ours to act on.
 */
export async function getAmphoraReturns(createdAfter?: string): Promise<AmphoraReturn[]> {
  const data = await amphoraRequest<{ return_orders?: AmphoraReturn[]; returns?: AmphoraReturn[] }>(
    "GET",
    "/returns",
    { query: createdAfter ? { created_after: createdAfter } : undefined },
  );
  return data.return_orders ?? data.returns ?? [];
}

export async function getAmphoraReturnsByOrderName(orderName: string): Promise<AmphoraReturn[]> {
  const data = await amphoraRequest<{ return_orders?: AmphoraReturn[]; returns?: AmphoraReturn[] }>(
    "GET",
    "/returns",
    { query: { order_names: orderName } },
  );
  return data.return_orders ?? data.returns ?? [];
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
  const data = await amphoraRequest<{ return_order: AmphoraReturn }>("POST", "/returns", {
    body: buildCreateReturnBody(input, cfg.shopName),
  });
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
  carrierData?: AmphoraCarrierData
): Promise<AmphoraReturn> {
  const data = await amphoraRequest<{ return_order: AmphoraReturn }>(
    "PATCH",
    `/returns/${encodeURIComponent(returnId)}/approve`,
    { body: carrierData ? { carrier_data: carrierData } : {} },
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
