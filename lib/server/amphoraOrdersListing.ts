import "server-only";
// Amphora outbound orders for pickup notices (plan 2026-12-20-pickup-point-
// mac-reader.md §1; plan 2026-12-23-f4-pickup-integration.md §5.1): an
// ADAPTER over the one paged reader (lib/server/amphoraListing.ts
// `readAmphoraListing`, resource `AMPHORA_ORDERS`). Every page, every record
// validated by the resource's read schema, raw copies of one id compared
// before anything is projected — or a typed failure, never some orders
// alongside one.
//
// By id, the Company API takes at most 50 ids per request, so the request is
// split into batches of 50, each read completely by the core. The request as a
// whole names each id once (a programming error otherwise, nothing sent); each
// batch may return ONLY ids it asked for (an id it did not ask for — another
// batch's included — fails the whole read: the reread never writes an order it
// did not ask about). What did not come back (`missing`) is computed only once
// every batch has answered.
//
// Only the fields discovery needs are projected from each record; the
// customer's contact and address fields are never copied anywhere. Amphora's
// stamps are projected as ISO instants (a bare stamp is UTC, as
// `parseAmphoraStamp` reads it), so Postgres never reads one in its own zone.
import { parseAmphoraStamp } from "@/lib/autoApproveGate";
import type { Budget } from "@/lib/budget";
import { AMPHORA_ORDERS, readAmphoraListing, type ListedOrder, type ListingFailure } from "./amphoraListing";
import type { AmphoraEnv } from "./serviceEnv";
import type { DiscoveredOrder } from "./pickupStore";

export type OrdersQuery = { kind: "since"; at: Date } | { kind: "ids"; ids: readonly string[] };

export type PickupListingCaller = "pickup-discovery" | "pickup-reread";

/** A batch returned an id it did not ask for: not a complete answer to THIS request. */
export type ForeignIdFailure = {
  kind: "foreign-id";
  resource: "orders";
  caller: PickupListingCaller;
  tenant: string | null;
  /** The 0-based batch of 50 that returned it. */
  batch: number;
  page: number;
  recordId: string;
  detail: string;
};

export type OrdersFailure = ListingFailure | ForeignIdFailure;

/** A projected order, its creation time included (the discovery cursor's source). */
export type ListedPickupOrder = DiscoveredOrder & { createdAt: string | null };

export type OrdersRead =
  // `missing`: ids asked for by id that Amphora did not return (always [] for `since`).
  | { ok: true; orders: ListedPickupOrder[]; missing: string[] }
  | { ok: false; failure: OrdersFailure };

export type OrdersReadOptions = { caller: PickupListingCaller; budget: Budget; config?: AmphoraEnv };

/** The Company API's limit for `ids` (company-api.yaml). */
const BATCH = 50;
const SHOPIFY_ORDER = /^SHP (\d+)$/;

const instant = (stamp: string | null | undefined): string | null => {
  const ms = parseAmphoraStamp(stamp);
  return ms === null ? null : new Date(ms).toISOString();
};

function project(o: ListedOrder): ListedPickupOrder {
  return {
    amphoraOrderId: o.id,
    // Only Amphora's Shopify integration names a Shopify order: its id is
    // "SHP " + the Shopify legacy id (lib/server/amphora.ts
    // amphoraOrderIdFromShopifyId). Any other kind carries no Shopify reference,
    // so it has no recipient source and never gets an email.
    shopifyOrderId: SHOPIFY_ORDER.exec(o.id)?.[1] ?? null,
    name: o.name,
    carrier: o.carrier ?? null,
    carrierNumber: o.carrier_number || null,
    carrierUrl: o.carrier_url || null,
    shippedAt: instant(o.time_shipping),
    status: o.internal_status,
    createdAt: instant(o.time),
  };
}

/** Every order the query names, or why not. Throws only on a malformed query (a programming error). */
export async function readAmphoraOrders(query: OrdersQuery, opts: OrdersReadOptions): Promise<OrdersRead> {
  const read = { caller: opts.caller, budget: opts.budget, config: opts.config };
  if (query.kind === "since") {
    const r = await readAmphoraListing(AMPHORA_ORDERS, { kind: "since", at: query.at }, read);
    return r.ok ? { ok: true, orders: r.records.map(project), missing: [] } : { ok: false, failure: r.failure };
  }
  const ids = query.ids;
  if (new Set(ids).size !== ids.length) throw new Error("readAmphoraOrders: a duplicate id in the request");
  const records: ListedOrder[] = [];
  for (let start = 0, batch = 0; start < ids.length; start += BATCH, batch += 1) {
    const asked = ids.slice(start, start + BATCH);
    const r = await readAmphoraListing(AMPHORA_ORDERS, { kind: "ids", ids: asked }, read);
    if (!r.ok) return { ok: false, failure: r.failure };
    const askedSet = new Set(asked);
    const foreign = r.records.find((o) => !askedSet.has(o.id));
    if (foreign) {
      return {
        ok: false,
        failure: {
          kind: "foreign-id",
          resource: "orders",
          caller: opts.caller,
          tenant: opts.config?.tenant ?? null,
          batch,
          page: r.pageOf.get(foreign.id) ?? 0,
          recordId: foreign.id,
          detail: `batch ${batch} returned ${foreign.id}, which it did not ask for`,
        },
      };
    }
    records.push(...r.records);
  }
  const got = new Set(records.map((o) => o.id));
  return { ok: true, orders: records.map(project), missing: ids.filter((id) => !got.has(id)) };
}
