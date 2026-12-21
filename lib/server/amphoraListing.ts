import "server-only";
// The complete Amphora returns listing (plan 2026-12-14, R1–R9).
//
// `GET /{tenant}/returns` is paginated (company-api.yaml, tag "Pagination":
// the response carries `next_url` while results remain and `null` at the end).
// A reader that stops after page 1 silently loses every record past it — on
// 2026-12-14 that was 178 of 557 records, and every return created since
// 25 Nov. So the only answers here are:
//   · `ok: true` — EVERY page was read, every record validated, the cursor
//     ended on an explicit `next_url: null`; or
//   · `ok: false` — why not. Never some records alongside a failure.
//
// Identity is the record's own `id` (stable, Amphora's). Two copies of one id
// (the cursor's inclusive boundary repeats a record) are collapsed only when
// they are identical on every field; copies that differ make the read
// unreadable. No copy is ever chosen over another.
//
// Primitive: the Company API pagination contract, axios (timeout, signal, no
// redirects) through the existing `amphoraCall`, zod, `URL` and
// `node:util.isDeepStrictEqual`. Server-only: uses the Amphora key.
import { isDeepStrictEqual } from "node:util";
import axios from "axios";
import { z } from "zod";
import { amphoraCall, amphoraOrderIdFromShopifyId } from "./amphora";
import { amphoraEnv, type AmphoraEnv } from "./serviceEnv";
import { describeError } from "@/lib/describeError";

// ── Query (R1) ───────────────────────────────────────────────────────────────

export type ReturnsQuery =
  | { kind: "all" }
  | { kind: "since"; at: Date }
  | { kind: "ids"; ids: readonly string[] }
  | { kind: "orderNames"; names: readonly string[] };

/** Who is reading. Carried on every failure so an alert names its source. */
export type ListingCaller =
  | "auto-approve"
  | "receipt-shortfalls"
  | "cancel-stray"
  | "watch-amphora-carriers"
  | "amphora-request-pickup"
  | "reconcile-amphora-listing";

/** The budget crons, CLI and the reconciliation give one full listing (Rev 4 R4). */
export const LISTING_BUDGET_MS = 25_000;
/** Below this much time left, a request is not started (R4). */
const MIN_REQUEST_MS = 1_000;
/** The Company API's limit for `ids` and `order_names` (company-api.yaml). */
const MAX_FILTER_VALUES = 50;

const ALLOWED_KEYS: Record<ReturnsQuery["kind"], readonly string[]> = {
  all: ["kind"],
  since: ["kind", "at"],
  ids: ["kind", "ids"],
  orderNames: ["kind", "names"],
};

/** `created_after` in the spec's format (YYYY-MM-DDTHH:mm:ss), UTC. */
export const amphoraStamp = (at: Date) => at.toISOString().slice(0, 19);

/** A list filter's values: 1–50, each non-blank, unpadded, comma-free, unique. A programming error otherwise. */
function checkedValues(name: string, values: unknown): readonly string[] {
  if (!Array.isArray(values)) throw new Error(`readAmphoraReturns: ${name} must be an array`);
  if (values.length > MAX_FILTER_VALUES) {
    throw new Error(`readAmphoraReturns: ${values.length} ${name} (the API takes at most ${MAX_FILTER_VALUES})`);
  }
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== "string" || v.trim() === "") throw new Error(`readAmphoraReturns: a blank value in ${name}`);
    if (v !== v.trim()) throw new Error(`readAmphoraReturns: a whitespace-padded value in ${name}`);
    if (v.includes(",")) throw new Error(`readAmphoraReturns: a value containing a comma in ${name}`);
    if (seen.has(v)) throw new Error(`readAmphoraReturns: a duplicate value in ${name}`);
    seen.add(v);
  }
  return values as readonly string[];
}

/** The first request's query parameters, or null for an empty list (no HTTP call). Throws on a malformed query. */
function queryParams(query: ReturnsQuery): Record<string, string> | null {
  const kind = (query as { kind?: unknown })?.kind;
  if (typeof kind !== "string" || !(kind in ALLOWED_KEYS)) throw new Error(`readAmphoraReturns: unknown query kind`);
  const extra = Object.keys(query).filter((k) => !ALLOWED_KEYS[kind as ReturnsQuery["kind"]].includes(k));
  if (extra.length) throw new Error(`readAmphoraReturns: a mixed filter (${extra.join(", ")} on a ${kind} query)`);
  switch (query.kind) {
    case "all":
      return {};
    case "since":
      if (!(query.at instanceof Date) || !Number.isFinite(query.at.getTime())) {
        throw new Error("readAmphoraReturns: since needs a valid Date");
      }
      return { created_after: amphoraStamp(query.at) };
    case "ids": {
      const ids = checkedValues("ids", query.ids);
      return ids.length ? { ids: ids.join(",") } : null;
    }
    case "orderNames": {
      const names = checkedValues("names", query.names);
      return names.length ? { order_names: names.join(",") } : null;
    }
  }
}

// ── Record schema (R6) ───────────────────────────────────────────────────────

/** The approved grammar (R6): non-blank, no surrounding whitespace, no line break anywhere. A record whose id needs trimming is refused, not trimmed. */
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
  /** Ours: the Shopify order id, set by every return this app creates. Null on Amphora's own. */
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

/** A validated listing record. The write-response type `AmphoraReturn` (create, approve, cancel) is separate. */
export type ListedReturn = z.infer<typeof ListedReturnSchema>;

/** `next_url` is REQUIRED; only an explicit `null` ends the listing. */
const PageSchema = z.looseObject({
  return_orders: z.array(z.unknown()),
  next_url: z.union([z.string().min(1), z.null()]),
});

// ── Result (R5) ──────────────────────────────────────────────────────────────

type FailureBase = { page: number; detail: string; tenant: string | null; caller: ListingCaller };
export type ListingFailure =
  | (FailureBase & { kind: "config" })
  | (FailureBase & { kind: "http"; status: number | null; code: string | null; path: string })
  | (FailureBase & { kind: "shape"; paths: string[] })
  | (FailureBase & { kind: "cursor" })
  | (FailureBase & { kind: "deadline" })
  | (FailureBase & { kind: "inconsistent"; returnId: string; pages: [number, number]; paths: string[] });

export type ListingFailureKind = ListingFailure["kind"];

export type ListingRead =
  | {
      ok: true;
      records: ListedReturn[];
      pages: number;
      /** Records received, duplicates included. */
      rawCount: number;
      /** Identical copies collapsed (the cursor's inclusive boundary). */
      duplicates: number;
      /** The page each record was first seen on: lets one traversal yield the page-1-only view too. */
      pageOf: ReadonlyMap<string, number>;
    }
  | { ok: false; failure: ListingFailure };

export type ReadOptions = {
  caller: ListingCaller;
  /** Absolute deadline, ms since the epoch. */
  deadline: number;
  /** The configuration to use; resolved from the environment when absent. Frozen for the traversal. */
  config?: AmphoraEnv;
};

/** One line for logs, alerts and the cancel-stray reason. Never a record body. */
export function describeListingFailure(f: ListingFailure): string {
  const who = `[${f.caller}, tenant ${f.tenant ?? "?"}]`;
  const what = (() => {
    switch (f.kind) {
      case "http":
        return `http ${f.status ?? "no status"}${f.code ? ` ${f.code}` : ""} on ${f.path}`;
      case "shape":
        return `unknown shape at ${f.paths.join(", ")}`;
      case "inconsistent":
        return `return ${f.returnId} differs between pages ${f.pages[0]} and ${f.pages[1]} at ${f.paths.join(", ")}`;
      default:
        return `${f.kind}: ${f.detail}`;
    }
  })();
  return `GET /returns page ${f.page}: ${what} ${who}`;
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
const TIMEOUT_CODES = new Set(["ECONNABORTED", "ETIMEDOUT", "ERR_CANCELED"]);

/**
 * Where the next page is (R2): an absolute `https:` URL, or a `/`-path
 * resolved under the base (its path prefix kept). The result must be on the
 * base's origin, at exactly `<base path>/<tenant>/returns`, with no
 * credentials and no fragment. Anything else is refused, never guessed at: an
 * absolute URL elsewhere would carry our API key there.
 */
export function nextAmphoraPage(
  cfg: Pick<AmphoraEnv, "base" | "tenant">,
  next: string,
  resource: "returns" | "orders" = "returns"
): { ok: true; url: string } | { ok: false; detail: string } {
  const base = new URL(cfg.base);
  const basePath = base.pathname.replace(/\/+$/, "");
  const expected = new URL(`${base.origin}${basePath}/${encodeURIComponent(cfg.tenant)}/${resource}`);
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
 * EVERY return the query names, every page, each record validated (R1–R7).
 * Throws only on a malformed query (a programming error); everything the
 * provider or the environment can do wrong is `ok: false`.
 */
export async function readAmphoraReturns(query: ReturnsQuery, opts: ReadOptions): Promise<ListingRead> {
  const params = queryParams(query);
  if (params === null) {
    return { ok: true, records: [], pages: 0, rawCount: 0, duplicates: 0, pageOf: new Map() };
  }
  const caller = opts.caller;

  let resolved: AmphoraEnv;
  try {
    resolved = opts.config ?? amphoraEnv();
  } catch (error) {
    return { ok: false, failure: { kind: "config", page: 0, detail: describeError(error), tenant: null, caller } };
  }
  // One immutable configuration for the whole traversal.
  const cfg: Readonly<AmphoraEnv> = Object.freeze({ ...resolved });
  const tenant = cfg.tenant;
  const fail = (failure: ListingFailure): ListingRead => ({ ok: false, failure });
  let base: URL;
  try {
    base = new URL(cfg.base);
  } catch {
    return fail({ kind: "config", page: 0, detail: "the Amphora base URL does not parse", tenant, caller });
  }
  if (base.protocol !== "https:") {
    return fail({ kind: "config", page: 0, detail: "the Amphora base URL is not https", tenant, caller });
  }

  const first = `${base.origin}${base.pathname.replace(/\/+$/, "")}/${encodeURIComponent(tenant)}/returns`;
  // The first request's effective URL, its params serialized exactly as the
  // transport sends them, is the first page visited (R3).
  const firstEffective = pageKey(axios.getUri({ url: first, params }));

  const kept = new Map<string, { record: ListedReturn; page: number }>();
  const records: ListedReturn[] = [];
  const visited = new Set<string>([firstEffective]);
  let url: string | null = first;
  // Filters go on the first request only; every later page is the provider's link, verbatim.
  let firstParams: Record<string, string> | undefined = params;
  let page = 0;
  let rawCount = 0;
  let duplicates = 0;

  while (url) {
    page += 1;
    const remaining = opts.deadline - Date.now();
    if (remaining < MIN_REQUEST_MS) {
      return fail({ kind: "deadline", page, detail: `${Math.max(0, remaining)} ms left before the request`, tenant, caller });
    }
    const path = new URL(url).pathname;
    let body: unknown;
    try {
      body = await amphoraCall<unknown>(cfg, "GET", url, {
        ...(firstParams && Object.keys(firstParams).length ? { query: firstParams } : {}),
        timeout: remaining,
        signal: AbortSignal.timeout(remaining),
        maxRedirects: 0,
      });
    } catch (error: any) {
      const status = typeof error?.response?.status === "number" ? error.response.status : null;
      const code = typeof error?.code === "string" && SAFE_CODE.test(error.code) ? error.code : null;
      if (status === null && (TIMEOUT_CODES.has(code ?? "") || error?.name === "CanceledError" || error?.name === "AbortError" || error?.name === "TimeoutError")) {
        return fail({ kind: "deadline", page, detail: `the request ran past the deadline (${code ?? error?.name})`, tenant, caller });
      }
      return fail({
        kind: "http",
        page,
        status,
        code: status === null ? (code ?? "UNKNOWN") : code,
        path,
        detail: `http ${status ?? "no status"} on ${path}`,
        tenant,
        caller,
      });
    }

    const parsed = PageSchema.safeParse(body);
    if (!parsed.success) {
      const paths = parsed.error.issues.map((i) => i.path.join(".") || "(body)");
      return fail({ kind: "shape", page, paths, detail: `page shape: ${paths.join(", ")}`, tenant, caller });
    }
    for (let i = 0; i < parsed.data.return_orders.length; i += 1) {
      // The record as Amphora sent it. The schema only VALIDATES it: zod's
      // parsed copy drops an own `__proto__` key, so the copy kept, compared
      // and returned is the raw one, every field included (R7).
      const raw = parsed.data.return_orders[i];
      const rec = ListedReturnSchema.safeParse(raw);
      if (!rec.success) {
        const paths = rec.error.issues.map((issue) => ["return_orders", i, ...issue.path].join("."));
        return fail({ kind: "shape", page, paths, detail: `record shape: ${paths.join(", ")}`, tenant, caller });
      }
      const record = raw as ListedReturn;
      rawCount += 1;
      const prior = kept.get(record.id);
      if (!prior) {
        kept.set(record.id, { record, page });
        records.push(record);
      } else if (isDeepStrictEqual(prior.record, record)) {
        duplicates += 1;
      } else {
        return fail({
          kind: "inconsistent",
          page,
          returnId: record.id,
          pages: [prior.page, page],
          paths: differingPaths(prior.record, record),
          detail: `two different records share an id`,
          tenant,
          caller,
        });
      }
    }

    // A page that arrives after the deadline is not trusted to be current.
    if (Date.now() > opts.deadline) {
      return fail({ kind: "deadline", page, detail: "the page arrived after the deadline", tenant, caller });
    }

    const next = parsed.data.next_url;
    if (next === null) break;
    const resolvedNext = nextAmphoraPage(cfg, next);
    if (!resolvedNext.ok) return fail({ kind: "cursor", page, detail: resolvedNext.detail, tenant, caller });
    if (visited.has(pageKey(resolvedNext.url))) {
      return fail({ kind: "cursor", page, detail: "next_url repeats a page already read", tenant, caller });
    }
    visited.add(pageKey(resolvedNext.url));
    url = resolvedNext.url;
    firstParams = undefined;
  }

  const pageOf = new Map(Array.from(kept, ([id, k]) => [id, k.page] as const));
  return { ok: true, records, pages: page, rawCount, duplicates, pageOf };
}

/** The listing as a list of records, or a thrown `AmphoraListingUnreadable`, for callers that refuse the run on failure. */
export class AmphoraListingUnreadable extends Error {
  readonly failure: ListingFailure;
  constructor(failure: ListingFailure) {
    super(`Amphora listing unreadable: ${describeListingFailure(failure)}`);
    this.name = "AmphoraListingUnreadable";
    this.failure = failure;
  }
}

// ── cancel-stray (C2): the adapter, its contract unchanged ───────────────────

export type ListedAmphoraReturn = ListedReturn;

export type AmphoraReturnsListing =
  | { ok: true; records: ListedReturn[]; pages: number; createdAfter: string }
  | { ok: false; reason: string };

/**
 * EVERY return Amphora lists as created at or after `since`. The only answer
 * that can prove a return is absent: the caller looks for records bound to an
 * order (`amphoraReturnsBoundTo`) in a complete read. A record that fails the
 * schema makes the read unreadable, which refuses the cancellation.
 */
export async function readAmphoraReturnsSince(since: Date, config?: AmphoraEnv): Promise<AmphoraReturnsListing> {
  const createdAfter = amphoraStamp(since);
  const read = await readAmphoraReturns(
    { kind: "since", at: since },
    { caller: "cancel-stray", deadline: Date.now() + LISTING_BUDGET_MS, config }
  );
  if (!read.ok) return { ok: false, reason: describeListingFailure(read.failure) };
  return { ok: true, records: read.records, pages: read.pages, createdAfter };
}

/**
 * The records of a complete listing that are bound to one Shopify order, by
 * stable ids only: Amphora's `order_id` ("SHP <id>"), our own `external_id`
 * (the order id, written by every return this app creates), or a record
 * whose own id is "SHP <id>". Never the name.
 */
export function amphoraReturnsBoundTo(records: readonly ListedReturn[], shopifyOrderId: string): ListedReturn[] {
  const shp = amphoraOrderIdFromShopifyId(shopifyOrderId);
  return records.filter((r) => r.order_id === shp || r.external_id === shopifyOrderId || r.id === shp);
}
