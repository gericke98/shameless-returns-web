import "server-only";
// The ONE paged reader of the Amphora Company API (plan 2026-12-14 R1–R9; plan
// 2026-12-16-f4-merge-main M1, R2-7, D7-A).
//
// A Company API listing is paginated (company-api.yaml, tag "Pagination": the
// response carries `next_url` while results remain and `null` at the end). A
// reader that stops early, or treats a missing link as the end, silently loses
// records — on 2026-12-14 that was 178 of 557 returns. So the only answers are:
//   · `ok: true` — EVERY page was read, every record validated against the
//     resource's read schema, the cursor ended on an explicit `next_url: null`;
//   · `ok: false` — why not, as ONE of two distinct typed failures:
//       budget-exhausted  the caller's TOTAL deadline ran out (before a
//                         request, during one, or before a page was trusted);
//       unreadable        the provider or the environment answered something
//                         that is not a complete listing (config, http, shape,
//                         cursor, inconsistent).
//     Never some records alongside a failure.
//
// Each resource is a contract (`ListingResource`): its path, the page's array
// key, its validated READ schema (separate from the write-response types in
// amphora.ts), its identity field and that field's cardinality, and the
// filters the provider takes on it. `/returns` and `/orders` are its two
// instances; the readers in amphora.ts are adapters over this core.
//
// Identity is the record's own identity field (stable, Amphora's). Two copies
// of one identity (the cursor's inclusive boundary repeats a record) are
// collapsed only when they are identical on every field; copies that differ
// make the read unreadable. No copy is ever chosen over another.
//
// Time: the caller passes its TOTAL deadline as a `Budget` (lib/budget.ts, the
// one time budget per handler). Each request's timeout is derived from what
// remains of it — `min(remaining, CALL_TIMEOUT_MS)`, the Budget's own per-call
// rule — so one slow page cannot spend the caller's whole life.
//
// Primitive: the Company API pagination contract, axios (timeout, signal, no
// redirects) through `amphoraCall` (amphoraTransport.ts), zod, `URL` and
// `node:util.isDeepStrictEqual`. Server-only: uses the Amphora key.
import { isDeepStrictEqual } from "node:util";
import axios from "axios";
import { z } from "zod";
import { deadlineCut, timedOut, type Budget } from "@/lib/budget";
import { describeError } from "@/lib/describeError";
import { amphoraCall } from "./amphoraTransport";
import { amphoraEnv, type AmphoraEnv } from "./serviceEnv";

// ── Callers ──────────────────────────────────────────────────────────────────

/** Who is reading. Carried on every failure so an alert names its source. One value per consumer. */
export type ListingCaller =
  /** lib/parcels/refresh.ts — every registration refresh (sync, sweep, auto-approve, webhook). */
  | "parcel-refresh"
  /** app/api/webhooks/amphora/route.ts — an id no registration stores. */
  | "amphora-webhook"
  /** lib/lifecycle/providers/amphoraCreate.ts — reconcile and adopt. */
  | "lifecycle-amphora-create"
  /** lib/lifecycle/providers/amphoraApprove.ts — the approval read-backs. */
  | "lifecycle-amphora-approve"
  /** lib/lifecycle/providers/amphoraReserve.ts — the `#RSV-` reservation read-back. */
  | "lifecycle-amphora-reserve"
  /** lib/lifecycle/providers/amphoraReserveRelease.ts — the release read-back. */
  | "lifecycle-amphora-reserve-release"
  /** lib/stockHolds/observe.ts — the stock-hold observer. */
  | "stock-hold-observe"
  /** lib/stockHolds/resolve.ts — an operator's attach, checked by the same identity rule (B4, D6-A). */
  | "stock-hold-attach"
  /** lib/methodChange/request.ts — the method-change target read. */
  | "method-change"
  /** lib/parcels/providers.ts — the registration cutover census. */
  | "parcel-cutover-census"
  /** lib/server/backfillAmphoraReturnIds.ts — the historical id backfill (dry). */
  | "backfill-amphora-ids"
  /** scripts/collection.ts — the collection cutover census. */
  | "collection-census"
  /** scripts/amphora-request-pickup.ts — the read-only pickup report. */
  | "amphora-request-pickup"
  /** app/api/cron/pickup/route.ts — pickup discovery: every order created since the cursor (lib/server/amphoraOrdersListing.ts). */
  | "pickup-discovery"
  /** app/api/cron/pickup/route.ts — pickup reread: every live outbound order by id (lib/server/amphoraOrdersListing.ts). */
  | "pickup-reread";

/** The budget a CLI read or a census gives one listing (plan 2026-12-14 R4). */
export const LISTING_BUDGET_MS = 25_000;
/** Below this much time left, a request is not started (R4). */
const MIN_REQUEST_MS = 1_000;
/** The Company API's limit for `ids` and `order_names` (company-api.yaml). */
const MAX_FILTER_VALUES = 50;

// ── Query (R1) ───────────────────────────────────────────────────────────────

export type ListingQuery =
  | { kind: "all" }
  | { kind: "since"; at: Date }
  | { kind: "ids"; ids: readonly string[] }
  | { kind: "names"; names: readonly string[] };

type QueryKind = ListingQuery["kind"];

const ALLOWED_KEYS: Record<QueryKind, readonly string[]> = {
  all: ["kind"],
  since: ["kind", "at"],
  ids: ["kind", "ids"],
  names: ["kind", "names"],
};

/** `created_after` in the spec's format (YYYY-MM-DDTHH:mm:ss), UTC. */
export const amphoraStamp = (at: Date) => at.toISOString().slice(0, 19);

// ── Record schemas (R6) ──────────────────────────────────────────────────────

/** The approved grammar (R6): non-blank, no surrounding whitespace, no line break anywhere. A value that needs trimming is refused, not trimmed. */
const ID_SHAPE = /^\S(.*\S)?$/;
const StableId = z.string().regex(ID_SHAPE);

const STAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|([+-])(\d{2}):(\d{2}))?$/;

/**
 * One of the forms Amphora sends (`YYYY-MM-DDTHH:mm`, `…:ss`, `…:ss.f{1,6}`,
 * each optionally `Z` or `±HH:MM`) that is a real calendar instant. A bare
 * stamp is UTC, as `parseAmphoraStamp` reads it.
 */
export function isAmphoraInstant(stamp: string): boolean {
  const m = STAMP.exec(stamp);
  if (!m) return false;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;
  // The day must exist in that month (no 31 Nov, no 29 Feb outside a leap year).
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return false;
  if (m[9] !== undefined && (Number(m[10]) > 23 || Number(m[11]) > 59)) return false;
  return true;
}

const Stamp = z.string().refine(isAmphoraInstant, { message: "not an Amphora timestamp" });
/** Required-nullable: the key must be present; its value is a timestamp or null. */
const NullableStamp = Stamp.nullable();

/** A count: a non-negative safe integer, or a string of at most 15 digits that converts to one. The original form is kept. */
const Count = z.union([
  z.number().int().nonnegative().refine(Number.isSafeInteger, { message: "not a safe integer" }),
  z
    .string()
    .regex(/^\d{1,15}$/)
    .refine((s) => Number.isSafeInteger(Number(s)), { message: "not a safe integer" }),
]);

// `string | null` fields are REQUIRED-nullable (R6): an absent key is a shape
// failure, an explicit null is a value.
const ListedItem = z.looseObject({
  sku: z.string().nullable(),
  product_id: z.string().nullable(),
  quantity: Count,
  quantity_received: Count,
});

/**
 * One record of `GET /returns`. Strict on what decisions read, loose (unknown
 * fields kept, nested ones included) everywhere else. Only these `time*`
 * fields are validated; any other passes through raw.
 */
export const ListedReturnSchema = z.looseObject({
  id: StableId,
  /** Amphora's order reference, "SHP <shopify order id>" for a Shopify order. */
  order_id: StableId,
  /** Ours: set by every return this app creates (the Shopify order id before F4, the submission id under it). Null on Amphora's own. */
  external_id: StableId.nullable(),
  internal_status: z.string().regex(/\S/),
  name: z.string().nullable(),
  time: NullableStamp,
  time_approved: NullableStamp,
  time_received: NullableStamp,
  time_processed: NullableStamp,
  time_carrier_delivered: NullableStamp,
  carrier: z.string().nullable(),
  carrier_number: z.string().nullable(),
  carrier_url: z.string().nullable(),
  items: z.array(ListedItem),
});

/** A validated `/returns` record. The write-response type `AmphoraReturn` (create, approve, cancel) is separate. */
export type ListedReturn = z.infer<typeof ListedReturnSchema>;

/**
 * One record of `GET /orders` (company-api.yaml `Order`): the fields the
 * stock-hold read-back decides on — Amphora's id, our name (`#RSV-<hold id>`,
 * drizzle/0029) and the status — strict (live reads, 23 Dec 2026: the name may
 * be null, the status is never blank); everything else passes through raw.
 *
 * The outbound facts pickup discovery decides on (plan 2026-12-23-f4-pickup-
 * integration.md §5.1) are validated whenever they are sent: the creation
 * time (the discovery cursor) and the shipping stamp must be Amphora
 * instants, the carrier fields strings. Their PRESENCE is not proven by any
 * live read or fixture (no company-api.yaml is tracked), so an absent key
 * reads as null — never tightened past what the evidence shows.
 */
export const ListedOrderSchema = z.looseObject({
  id: StableId,
  name: z.string().nullable(),
  internal_status: z.string().regex(/\S/),
  time: NullableStamp.optional(),
  time_shipping: NullableStamp.optional(),
  carrier: z.string().nullable().optional(),
  carrier_number: z.string().nullable().optional(),
  carrier_url: z.string().nullable().optional(),
});

/** A validated `/orders` record. Separate from what `POST /orders` answers (201 `{}`). */
export type ListedOrder = z.infer<typeof ListedOrderSchema>;

// ── Resources ────────────────────────────────────────────────────────────────

/**
 * One listable resource of the Company API: everything the core needs to read
 * it completely and nothing it may guess.
 */
export type ListingResource<R extends Record<string, unknown>> = {
  /** The collection under `<base>/<tenant>/`; also the only path a `next_url` may name. */
  path: "returns" | "orders";
  /** The page's array of records. */
  itemsKey: "return_orders" | "orders";
  /** The validated read model. A record that fails it fails the whole read (`shape`). */
  schema: z.ZodType<R, unknown>;
  /**
   * The record's identity and its cardinality across one complete listing:
   * `unique` — at most one record per identity value. Identical copies are the
   * cursor's inclusive boundary (collapsed); differing copies are `inconsistent`.
   */
  identity: { field: keyof R & string; cardinality: "unique" };
  /** The filters the provider takes on this resource, each with its query parameter. A query of any other kind is a programming error. */
  filters: { all?: true; since?: "created_after"; ids?: "ids"; names?: "order_names" };
};

export const AMPHORA_RETURNS: Readonly<ListingResource<ListedReturn>> = Object.freeze<ListingResource<ListedReturn>>({
  path: "returns",
  itemsKey: "return_orders",
  schema: ListedReturnSchema,
  identity: { field: "id", cardinality: "unique" },
  filters: { all: true, since: "created_after", ids: "ids", names: "order_names" },
});

export const AMPHORA_ORDERS: Readonly<ListingResource<ListedOrder>> = Object.freeze<ListingResource<ListedOrder>>({
  path: "orders",
  itemsKey: "orders",
  schema: ListedOrderSchema,
  identity: { field: "id", cardinality: "unique" },
  // Names: the stock-hold read-back. Since and ids: pickup discovery and its
  // reread (plan 2026-12-23-f4-pickup-integration.md §5.1).
  filters: { since: "created_after", ids: "ids", names: "order_names" },
});

/** A list filter's values: 1–50, each non-blank, unpadded, comma-free, unique. A programming error otherwise. */
function checkedValues(name: string, values: unknown): readonly string[] {
  if (!Array.isArray(values)) throw new Error(`readAmphoraListing: ${name} must be an array`);
  if (values.length > MAX_FILTER_VALUES) {
    throw new Error(`readAmphoraListing: ${values.length} ${name} (the API takes at most ${MAX_FILTER_VALUES})`);
  }
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== "string" || v.trim() === "") throw new Error(`readAmphoraListing: a blank value in ${name}`);
    if (v !== v.trim()) throw new Error(`readAmphoraListing: a whitespace-padded value in ${name}`);
    if (v.includes(",")) throw new Error(`readAmphoraListing: a value containing a comma in ${name}`);
    if (seen.has(v)) throw new Error(`readAmphoraListing: a duplicate value in ${name}`);
    seen.add(v);
  }
  return values as readonly string[];
}

/** The first request's query parameters, or null for an empty list (no HTTP call). Throws on a malformed query. */
function queryParams(resource: ListingResource<any>, query: ListingQuery): Record<string, string> | null {
  const kind = (query as { kind?: unknown })?.kind;
  if (typeof kind !== "string" || !(kind in ALLOWED_KEYS)) throw new Error(`readAmphoraListing: unknown query kind`);
  if (!resource.filters[kind as QueryKind]) {
    throw new Error(`readAmphoraListing: /${resource.path} takes no ${kind} filter`);
  }
  const extra = Object.keys(query).filter((k) => !ALLOWED_KEYS[kind as QueryKind].includes(k));
  if (extra.length) throw new Error(`readAmphoraListing: a mixed filter (${extra.join(", ")} on a ${kind} query)`);
  switch (query.kind) {
    case "all":
      return {};
    case "since":
      if (!(query.at instanceof Date) || !Number.isFinite(query.at.getTime())) {
        throw new Error("readAmphoraListing: since needs a valid Date");
      }
      return { [resource.filters.since!]: amphoraStamp(query.at) };
    case "ids": {
      const ids = checkedValues("ids", query.ids);
      return ids.length ? { [resource.filters.ids!]: ids.join(",") } : null;
    }
    case "names": {
      const names = checkedValues("names", query.names);
      return names.length ? { [resource.filters.names!]: names.join(",") } : null;
    }
  }
}

// ── Result (R5, R2-7) ────────────────────────────────────────────────────────

type FailureBase = {
  resource: ListingResource<any>["path"];
  page: number;
  detail: string;
  tenant: string | null;
  caller: ListingCaller;
};

/** The provider or the environment answered something that is not a complete listing. */
export type UnreadableFailure =
  | (FailureBase & { kind: "config" })
  | (FailureBase & { kind: "http"; status: number | null; code: string | null; path: string })
  | (FailureBase & { kind: "shape"; paths: string[] })
  | (FailureBase & { kind: "cursor" })
  | (FailureBase & { kind: "inconsistent"; recordId: string; pages: [number, number]; paths: string[] });

/** The caller's total deadline ran out before the listing was complete. Not a provider fault. */
export type BudgetExhaustedFailure = FailureBase & { kind: "budget-exhausted" };

export type ListingFailure = UnreadableFailure | BudgetExhaustedFailure;
export type ListingFailureKind = ListingFailure["kind"];

export type ListingRead<R> =
  | {
      ok: true;
      records: R[];
      pages: number;
      /** Records received, duplicates included. */
      rawCount: number;
      /** Identical copies collapsed (the cursor's inclusive boundary). */
      duplicates: number;
      /** The page each record was first seen on, by identity. */
      pageOf: ReadonlyMap<string, number>;
    }
  | { ok: false; failure: ListingFailure };

export type ReadOptions = {
  caller: ListingCaller;
  /** The caller's TOTAL deadline for this read. Each request's timeout is derived from what remains. */
  budget: Budget;
  /** The configuration to use; resolved from the environment when absent. Frozen for the traversal. */
  config?: AmphoraEnv;
};

/** One line for logs, alerts and reports. Never a record body. */
export function describeListingFailure(f: ListingFailure): string {
  const who = `[${f.caller}, tenant ${f.tenant ?? "?"}]`;
  const what = (() => {
    switch (f.kind) {
      case "http":
        return `http ${f.status ?? "no status"}${f.code ? ` ${f.code}` : ""} on ${f.path}`;
      case "shape":
        return `unknown shape at ${f.paths.join(", ")}`;
      case "inconsistent":
        return `record ${f.recordId} differs between pages ${f.pages[0]} and ${f.pages[1]} at ${f.paths.join(", ")}`;
      default:
        return `${f.kind}: ${f.detail}`;
    }
  })();
  return `GET /${f.resource} page ${f.page}: ${what} ${who}`;
}

/** A failed read, thrown by the resource readers (amphora.ts). Its two subclasses are the two failure classes. */
export abstract class AmphoraReadFailed extends Error {
  abstract readonly failure: ListingFailure;
}

/** The provider or the environment did not give a complete listing. */
export class AmphoraListingUnreadable extends AmphoraReadFailed {
  readonly failure: UnreadableFailure;
  constructor(failure: UnreadableFailure) {
    super(`Amphora listing unreadable: ${describeListingFailure(failure)}`);
    this.name = "AmphoraListingUnreadable";
    this.failure = failure;
  }
}

/** The caller's total deadline ran out before the listing was complete. */
export class AmphoraBudgetExhausted extends AmphoraReadFailed {
  readonly failure: BudgetExhaustedFailure;
  constructor(failure: BudgetExhaustedFailure) {
    super(`Amphora listing budget exhausted: ${describeListingFailure(failure)}`);
    this.name = "AmphoraBudgetExhausted";
    this.failure = failure;
  }
}

/** The records of a complete read, or the read's typed failure thrown. */
export function recordsOrThrow<R>(read: ListingRead<R>): R[] {
  if (read.ok) return read.records;
  const f = read.failure;
  throw f.kind === "budget-exhausted" ? new AmphoraBudgetExhausted(f) : new AmphoraListingUnreadable(f);
}

/** The JSON paths at which two values differ (no values). */
function differingPaths(a: unknown, b: unknown, at = ""): string[] {
  if (isDeepStrictEqual(a, b)) return [];
  const isObj = (v: unknown) => v !== null && typeof v === "object";
  if (!isObj(a) || !isObj(b) || Array.isArray(a) !== Array.isArray(b)) return [at || "(root)"];
  const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
  const out: string[] = [];
  for (const k of Array.from(keys)) {
    // Own properties only: a raw JSON key named `__proto__` is data, not the prototype.
    const own = (o: unknown) => (Object.prototype.hasOwnProperty.call(o, k) ? (o as any)[k] : undefined);
    out.push(...differingPaths(own(a), own(b), at ? `${at}.${k}` : k));
  }
  return out;
}

/**
 * The identity of a page URL for the repeat check (R3): origin, path and the
 * decoded query parameters in order of name, so `SHP+1` and `SHP%201` (the
 * same parameter value, encoded two ways) are one page.
 */
function pageKey(href: string): string {
  const u = new URL(href);
  const params = Array.from(u.searchParams.entries()).sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1));
  return `${u.origin}${u.pathname}?${new URLSearchParams(params).toString()}`;
}

const SAFE_CODE = /^[A-Z][A-Z0-9_]{1,40}$/;

/**
 * Where the next page is (R2): an absolute `https:` URL, or a `/`-path
 * resolved under the base (its path prefix kept). The result must be on the
 * base's origin, at exactly `<base path>/<tenant>/<resource path>`, with no
 * credentials and no fragment. Anything else is refused, never guessed at: an
 * absolute URL elsewhere would carry our API key there, and a link to another
 * resource is not this listing's next page.
 */
export function nextAmphoraPage(
  cfg: Pick<AmphoraEnv, "base" | "tenant">,
  resource: Pick<ListingResource<any>, "path">,
  next: string
): { ok: true; url: string } | { ok: false; detail: string } {
  const base = new URL(cfg.base);
  const basePath = base.pathname.replace(/\/+$/, "");
  const expected = new URL(`${base.origin}${basePath}/${encodeURIComponent(cfg.tenant)}/${resource.path}`);
  let url: URL;
  try {
    if (/^https:\/\//i.test(next)) url = new URL(next);
    else if (next.startsWith("/")) url = new URL(`${base.origin}${basePath}${next}`);
    else return { ok: false, detail: "next_url is neither an https URL nor a /-path" };
  } catch {
    return { ok: false, detail: "next_url does not parse" };
  }
  if (url.protocol !== "https:") return { ok: false, detail: "next_url is not https" };
  if (url.origin !== base.origin) return { ok: false, detail: `next_url leaves ${base.origin}` };
  if (url.username || url.password) return { ok: false, detail: "next_url carries credentials" };
  if (url.hash || next.includes("#")) return { ok: false, detail: "next_url carries a fragment" };
  if (url.pathname !== expected.pathname) return { ok: false, detail: `next_url path is not ${expected.pathname}` };
  return { ok: true, url: url.toString() };
}

/**
 * EVERY record of `resource` the query names, every page, each record
 * validated (R1–R7), within the caller's total budget (R2-7). Throws only on a
 * malformed query (a programming error); everything the provider, the
 * environment or the clock can do wrong is `ok: false` with a typed failure.
 */
export async function readAmphoraListing<R extends Record<string, unknown>>(
  resource: ListingResource<R>,
  query: ListingQuery,
  opts: ReadOptions
): Promise<ListingRead<R>> {
  const params = queryParams(resource, query);
  if (params === null) {
    return { ok: true, records: [], pages: 0, rawCount: 0, duplicates: 0, pageOf: new Map() };
  }
  const { caller, budget } = opts;
  const where = { resource: resource.path, caller };

  let resolved: AmphoraEnv;
  try {
    resolved = opts.config ?? amphoraEnv();
  } catch (error) {
    return { ok: false, failure: { kind: "config", page: 0, detail: describeError(error), tenant: null, ...where } };
  }
  // One immutable configuration for the whole traversal.
  const cfg: Readonly<AmphoraEnv> = Object.freeze({ ...resolved });
  const tenant = cfg.tenant;
  const fail = (failure: ListingFailure): ListingRead<R> => ({ ok: false, failure });
  let base: URL;
  try {
    base = new URL(cfg.base);
  } catch {
    return fail({ kind: "config", page: 0, detail: "the Amphora base URL does not parse", tenant, ...where });
  }
  if (base.protocol !== "https:") {
    return fail({ kind: "config", page: 0, detail: "the Amphora base URL is not https", tenant, ...where });
  }

  const first = `${base.origin}${base.pathname.replace(/\/+$/, "")}/${encodeURIComponent(tenant)}/${resource.path}`;
  // The first request's effective URL, its params serialized exactly as the
  // transport sends them, is the first page visited (R3).
  const firstEffective = pageKey(axios.getUri({ url: first, params }));

  const idField = resource.identity.field;
  const kept = new Map<string, { record: R; page: number }>();
  const records: R[] = [];
  const visited = new Set<string>([firstEffective]);
  let url: string | null = first;
  // Filters go on the first request only; every later page is the provider's link, verbatim.
  let firstParams: Record<string, string> | undefined = params;
  let page = 0;
  let rawCount = 0;
  let duplicates = 0;

  while (url) {
    page += 1;
    const remaining = budget.remaining();
    if (remaining < MIN_REQUEST_MS) {
      return fail({ kind: "budget-exhausted", page, detail: `${remaining} ms left before the request`, tenant, ...where });
    }
    // This request's timeout: what remains of the total, at most one call's
    // share — and which limit set it (Budget.timeoutFor, D8-A).
    const timeout = budget.timeoutFor("an Amphora listing page");
    const path = new URL(url).pathname;
    let body: unknown;
    try {
      body = await amphoraCall<unknown>(cfg, "GET", url, {
        ...(firstParams && Object.keys(firstParams).length ? { query: firstParams } : {}),
        timeout: timeout.ms,
        signal: AbortSignal.timeout(timeout.ms),
        maxRedirects: 0,
      });
    } catch (error: any) {
      const status = typeof error?.response?.status === "number" ? error.response.status : null;
      const code = typeof error?.code === "string" && SAFE_CODE.test(error.code) ? error.code : null;
      // The one classifier (lib/budget.ts): a request cut off by the caller's
      // own deadline is the budget's; one the provider was too slow to answer
      // within the per-call cap is the provider's.
      if (deadlineCut(timeout, error, "an Amphora listing page")) {
        return fail({ kind: "budget-exhausted", page, detail: `the request ran into the deadline (${code ?? "timeout"})`, tenant, ...where });
      }
      return fail({
        kind: "http",
        page,
        status,
        code: status === null ? (code ?? "UNKNOWN") : code,
        path,
        detail: timedOut(error) ? `no answer within ${timeout.ms} ms on ${path}` : `http ${status ?? "no status"} on ${path}`,
        tenant,
        ...where,
      });
    }

    const parsed = z
      .looseObject({ [resource.itemsKey]: z.array(z.unknown()), next_url: z.union([z.string().min(1), z.null()]) })
      .safeParse(body);
    if (!parsed.success) {
      const paths = parsed.error.issues.map((i) => i.path.join(".") || "(body)");
      return fail({ kind: "shape", page, paths, detail: `page shape: ${paths.join(", ")}`, tenant, ...where });
    }
    const items = parsed.data[resource.itemsKey] as unknown[];
    for (let i = 0; i < items.length; i += 1) {
      // The record as Amphora sent it. The schema only VALIDATES it: zod's
      // parsed copy drops an own `__proto__` key, so the copy kept, compared
      // and returned is the raw one, every field included (R7).
      const raw = items[i];
      const rec = resource.schema.safeParse(raw);
      if (!rec.success) {
        const paths = rec.error.issues.map((issue) => [resource.itemsKey, i, ...issue.path].join("."));
        return fail({ kind: "shape", page, paths, detail: `record shape: ${paths.join(", ")}`, tenant, ...where });
      }
      const record = raw as R;
      const identity = String(record[idField]);
      rawCount += 1;
      const prior = kept.get(identity);
      if (!prior) {
        kept.set(identity, { record, page });
        records.push(record);
      } else if (isDeepStrictEqual(prior.record, record)) {
        duplicates += 1;
      } else {
        return fail({
          kind: "inconsistent",
          page,
          recordId: identity,
          pages: [prior.page, page],
          paths: differingPaths(prior.record, record),
          detail: `two different records share an ${idField}`,
          tenant,
          ...where,
        });
      }
    }

    // A page that arrives after the deadline is not trusted to be current.
    if (budget.remaining() <= 0) {
      return fail({ kind: "budget-exhausted", page, detail: "the page arrived after the deadline", tenant, ...where });
    }

    const next = parsed.data.next_url as string | null;
    if (next === null) break;
    const resolvedNext = nextAmphoraPage(cfg, resource, next);
    if (!resolvedNext.ok) return fail({ kind: "cursor", page, detail: resolvedNext.detail, tenant, ...where });
    if (visited.has(pageKey(resolvedNext.url))) {
      return fail({ kind: "cursor", page, detail: "next_url repeats a page already read", tenant, ...where });
    }
    visited.add(pageKey(resolvedNext.url));
    url = resolvedNext.url;
    firstParams = undefined;
  }

  const pageOf = new Map(Array.from(kept, ([id, k]) => [id, k.page] as const));
  return { ok: true, records, pages: page, rawCount, duplicates, pageOf };
}
