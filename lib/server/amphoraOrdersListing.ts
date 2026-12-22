import "server-only";
// Amphora outbound orders, every page (plan 2026-12-20-pickup-point-mac-
// reader.md §1, discovery). The same contract as the returns listing
// (lib/server/amphoraListing.ts, plan 2026-12-14): either EVERY page was read
// and every record validated, or `ok: false` with why — never some records
// alongside a failure. Next links are checked by `nextAmphoraPage` (same
// origin, exactly `/<tenant>/orders`, no credentials, no fragment), a page is
// never read twice, and two copies of one id must be identical.
//
// Only the fields discovery needs are read from each record; the customer's
// contact and address fields are never copied anywhere.
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { amphoraCall } from "./amphoraTransport";
import { AMPHORA_ORDERS, amphoraStamp, nextAmphoraPage } from "./amphoraListing";
import { amphoraEnv, type AmphoraEnv } from "./serviceEnv";
import { describeError } from "@/lib/describeError";
import type { DiscoveredOrder } from "./pickupStore";

const OrderSchema = z.looseObject({
  // Amphora's id is the order's identity, whatever its kind: SHP (Shopify),
  // API (our replacement orders, "#<n>-REP"), CHN (Amphora exchanges) and
  // test orders all appear in /orders (1,083 live orders read 21 Dec: 17 not SHP).
  id: z.string().min(1),
  name: z.string().nullish(),
  time: z.string().nullish(),
  time_shipping: z.string().nullish(),
  internal_status: z.string().nullish(),
  carrier: z.string().nullish(),
  carrier_number: z.string().nullish(),
  carrier_url: z.string().nullish(),
});

const SHOPIFY_ORDER = /^SHP (\d+)$/;

const PageSchema = z.looseObject({
  orders: z.array(z.unknown()),
  next_url: z.string().nullable().optional(),
});

export type OrdersQuery = { kind: "since"; at: Date } | { kind: "ids"; ids: readonly string[] };

export type OrdersRead =
  // `missing`: ids asked for by id that Amphora did not return (always [] for `since`).
  | { ok: true; orders: (DiscoveredOrder & { createdAt: string | null })[]; missing: string[] }
  | { ok: false; detail: string };

const MIN_REQUEST_MS = 1_000;

function toDiscovered(o: z.infer<typeof OrderSchema>): DiscoveredOrder & { createdAt: string | null } {
  return {
    amphoraOrderId: o.id,
    // Only Amphora's Shopify integration names a Shopify order: its id is
    // "SHP " + the Shopify legacy id (lib/server/amphora.ts
    // amphoraOrderIdFromShopifyId). Any other kind carries no Shopify reference,
    // so it has no recipient source and never gets an email.
    shopifyOrderId: SHOPIFY_ORDER.exec(o.id)?.[1] ?? null,
    name: o.name ?? null,
    carrier: o.carrier ?? null,
    carrierNumber: o.carrier_number || null,
    carrierUrl: o.carrier_url || null,
    shippedAt: o.time_shipping ?? null,
    status: o.internal_status ?? null,
    createdAt: o.time ?? null,
  };
}

/** Every order the query names. `ids` is sent in chunks of 50 (the API's limit), each fully paged. */
export async function readAmphoraOrders(query: OrdersQuery, deadline: number, config?: AmphoraEnv): Promise<OrdersRead> {
  if (query.kind === "ids") {
    const all: (DiscoveredOrder & { createdAt: string | null })[] = [];
    for (let i = 0; i < query.ids.length; i += 50) {
      const part = await readPaged({ ids: query.ids.slice(i, i + 50).join(",") }, deadline, config);
      if (!part.ok) return part;
      all.push(...part.orders);
    }
    const got = new Set(all.map((o) => o.amphoraOrderId));
    return { ok: true, orders: all, missing: query.ids.filter((id) => !got.has(id)) };
  }
  return readPaged({ created_after: amphoraStamp(query.at) }, deadline, config);
}

async function readPaged(params: Record<string, string>, deadline: number, config?: AmphoraEnv): Promise<OrdersRead> {
  let cfg: AmphoraEnv;
  try {
    cfg = config ?? amphoraEnv();
  } catch (error) {
    return { ok: false, detail: `config: ${describeError(error)}` };
  }
  const base = new URL(cfg.base);
  let url: string | null = `${base.origin}${base.pathname.replace(/\/+$/, "")}/${encodeURIComponent(cfg.tenant)}/orders`;
  let first: Record<string, string> | undefined = params;
  const visited = new Set<string>();
  const kept = new Map<string, z.infer<typeof OrderSchema>>();
  let page = 0;
  while (url) {
    page += 1;
    const remaining = deadline - Date.now();
    if (remaining < MIN_REQUEST_MS) return { ok: false, detail: `deadline before page ${page}` };
    let body: unknown;
    try {
      body = await amphoraCall<unknown>(cfg, "GET", url, {
        ...(first ? { query: first } : {}),
        timeout: remaining,
        signal: AbortSignal.timeout(remaining),
        maxRedirects: 0,
      });
    } catch (error: any) {
      return { ok: false, detail: `page ${page}: http ${error?.response?.status ?? "no status"}` };
    }
    const parsed = PageSchema.safeParse(body);
    if (!parsed.success) return { ok: false, detail: `page ${page}: shape` };
    for (const raw of parsed.data.orders) {
      const rec = OrderSchema.safeParse(raw);
      if (!rec.success) return { ok: false, detail: `page ${page}: order shape ${rec.error.issues.map((i) => i.path.join(".")).join(", ")}` };
      const prior = kept.get(rec.data.id);
      if (!prior) kept.set(rec.data.id, raw as any);
      else if (!isDeepStrictEqual(prior, raw)) return { ok: false, detail: `two different records share id ${rec.data.id}` };
    }
    if (Date.now() > deadline) return { ok: false, detail: `page ${page} arrived after the deadline` };
    const next = parsed.data.next_url ?? null;
    if (next === null) break;
    const resolved = nextAmphoraPage(cfg, AMPHORA_ORDERS, next);
    if (!resolved.ok) return { ok: false, detail: `cursor: ${resolved.detail}` };
    if (visited.has(resolved.url)) return { ok: false, detail: "next_url repeats a page" };
    visited.add(resolved.url);
    url = resolved.url;
    first = undefined;
  }
  return { ok: true, orders: Array.from(kept.values(), (o) => toDiscovered(OrderSchema.parse(o))), missing: [] };
}
