// When a "stray" may be cancelled by hand — ONE predicate, every refusal named
// (cancel-stray plan §1 as amended by REV 2 and REV 3).
//
// A stray is an `accepted` submission without its return identity: the
// customer's submit accepted it, then `returnCreate` threw (main has no
// `failed` state, so it stays accepted; F4 replaces this with `failed`). The
// command may cancel one only when explicit data proves it never reached
// Shopify, never booked anything and was never charged or settled.
//
// The predicate has two halves, and both are data:
//
//  * DB_CHECKS — each a SQL expression over a return_submissions alias that is
//    NULL when the condition holds and otherwise says what was found. The
//    census/dry-run read SELECTs every one of them; the write's CAS requires
//    every one of them IS NULL in the same statement that cancels. One list,
//    so what was shown and what is enforced cannot drift apart.
//  * providerRefusals — what Shopify's and Amphora's complete reads say.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { rowNotHeldBySettlement } from "@/lib/server/submissionScope";
import type { ListedAmphoraReturn, AmphoraReturnsListing } from "@/lib/server/amphoraListing";
import { amphoraReturnsBoundTo } from "@/lib/server/amphoraListing";
import type { OrderReturnsRead, ShopifyOrderReturn } from "./shopifyOrderReturns";

/**
 * `orders` columns written only by a booking or tracking flow (the SELF
 * submit's `return_submitted_at` claim, the Correos/Amphora booking, tracking
 * capture and verification, the Amphora webhook). Any of them set means some
 * flow reached this order's booking; the command never clears one and never
 * infers whose it is (REV 3). `return_method` is not here: the submit writes
 * it before checkout, for every submission. Constants, never input.
 */
export const BOOKING_MARKERS = [
  "return_submitted_at",
  "locator",
  "carrier",
  "carrier_url",
  "return_status",
  "tracking_submitted_at",
  "tracking_submission_id",
  "tracking_verified_at",
  "tracking_verified_by",
  "last_tracking_key",
  "last_tracking_locator",
] as const;

/** A Shopify return in one of these states holds nothing we created (REV 2). */
export const SHOPIFY_STATUSES_NOT_OURS = ["REQUESTED", "DECLINED", "CANCELED"] as const;

export type DbCheckCode =
  | "not-accepted"
  | "held"
  | "legacy"
  | "charged"
  | "lane-not-self"
  | "return-recorded"
  | "settlement-touched"
  | "foreign-line"
  | "row-confirmed-unattributed"
  | "order-missing"
  | "self-marker-present";

export type ProviderCheckCode = "shopify-unreadable" | "shopify-return-unrecorded" | "amphora-unreadable" | "amphora-record-present";

type DbCheck = { code: DbCheckCode; label: string; found: (s: SQL) => SQL };

const markerList = (o: string) =>
  sql.raw(BOOKING_MARKERS.map((c) => `CASE WHEN ${o}."${c}" IS NOT NULL THEN '${c}' END`).join(", "));

/**
 * Every database condition, in display order. `found(s)` is NULL when it
 * holds. `s` is the return_submissions alias of the statement it is used in.
 */
export const DB_CHECKS: readonly DbCheck[] = [
  {
    code: "not-accepted",
    label: "accepted",
    found: (s) => sql`CASE WHEN ${s}.state <> 'accepted' THEN ${s}.state END`,
  },
  { code: "held", label: "no holder (cancellation, settlement, manual)", found: (s) => sql`${s}.holder` },
  {
    code: "legacy",
    label: "a ledger (agreed) submission",
    found: (s) => sql`CASE WHEN ${s}.provenance <> 'agreed' THEN ${s}.provenance END`,
  },
  {
    code: "charged",
    label: "never charged (no charge, no Stripe session, no payment intent)",
    found: (s) => sql`CASE WHEN ${s}.stripe_charge_cents <> 0 OR ${s}.stripe_session_id IS NOT NULL
                                 OR ${s}.stripe_payment_intent IS NOT NULL
                           THEN concat_ws(' ', 'charge_cents=' || ${s}.stripe_charge_cents,
                                          'session=' || ${s}.stripe_session_id,
                                          'intent=' || ${s}.stripe_payment_intent) END`,
  },
  {
    code: "lane-not-self",
    label: "its own lane is SELF (books nothing before confirmation)",
    found: (s) => sql`CASE WHEN ${s}.return_method IS DISTINCT FROM 'SELF' THEN coalesce(${s}.return_method, '(none)') END`,
  },
  {
    code: "return-recorded",
    label: "no Shopify return recorded on any of its lines",
    found: (s) => sql`(SELECT string_agg('row ' || sl.productsorder_id || ' ' || sl.return_line_item_id, ', '
                                         ORDER BY sl.productsorder_id)
                         FROM submission_lines sl
                        WHERE sl.submission_id = ${s}.id AND sl.return_line_item_id IS NOT NULL)`,
  },
  {
    code: "settlement-touched",
    label: "settlement never touched it (no operation, hold, approval or approved terms)",
    found: (s) => sql`NULLIF(concat_ws(', ',
        (SELECT count(*) || ' operation(s)' FROM settlement_operations o WHERE o.submission_id = ${s}.id HAVING count(*) > 0),
        (SELECT count(*) || ' hold(s)' FROM settlement_holds h WHERE h.submission_id = ${s}.id HAVING count(*) > 0),
        (SELECT count(*) || ' approval(s)' FROM settlement_approvals a WHERE a.submission_id = ${s}.id HAVING count(*) > 0),
        (SELECT count(*) || ' approved term(s)' FROM legacy_terms_approvals t WHERE t.submission_id = ${s}.id HAVING count(*) > 0)), '')`,
  },
  {
    code: "foreign-line",
    label: "every line is a row of this order",
    found: (s) => sql`(SELECT string_agg('row ' || sl.productsorder_id, ', ' ORDER BY sl.productsorder_id)
                         FROM submission_lines sl
                        WHERE sl.submission_id = ${s}.id
                          AND NOT EXISTS (SELECT 1 FROM productsorder p
                                           WHERE p.id = sl.productsorder_id AND p.order_id = ${s}.order_id))`,
  },
  {
    code: "row-confirmed-unattributed",
    label: "no row of it confirmed, unless another live submission holds that row",
    found: (s) => sql`(SELECT string_agg('row ' || p.id || coalesce(' return ' || p.return_id, ' confirmed'), ', ' ORDER BY p.id)
                         FROM submission_lines sl
                         JOIN productsorder p ON p.id = sl.productsorder_id AND p.order_id = ${s}.order_id
                        WHERE sl.submission_id = ${s}.id
                          AND (p.confirmed IS TRUE OR p.return_id IS NOT NULL)
                          AND ${rowNotHeldBySettlement(sql`p`)})`,
  },
  {
    code: "order-missing",
    label: "its order exists",
    found: (s) => sql`CASE WHEN NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = ${s}.order_id) THEN ${s}.order_id END`,
  },
  {
    code: "self-marker-present",
    label: "its order carries no booking or tracking marker",
    found: (s) => sql`(SELECT NULLIF(concat_ws(', ', ${markerList("o")}), '') FROM orders o WHERE o.id = ${s}.order_id)`,
  },
];

/** The census: an accepted submission that lacks its complete return identity (no lines, or a line without one). */
export const lacksReturnIdentity = (s: SQL) => sql`${s}.state = 'accepted'
  AND (NOT EXISTS (SELECT 1 FROM submission_lines sl WHERE sl.submission_id = ${s}.id)
       OR EXISTS (SELECT 1 FROM submission_lines sl WHERE sl.submission_id = ${s}.id AND sl.return_line_item_id IS NULL))`;

/** Every DB condition holds — the CAS half of the predicate. */
export const allDbChecksHold = (s: SQL) => sql.join(DB_CHECKS.map((c) => sql`(${c.found(s)}) IS NULL`), sql` AND `);

/** The SELECT list of every DB condition's finding, as `c0 … cN`. */
export const dbCheckColumns = (s: SQL) => sql.join(DB_CHECKS.map((c, i) => sql`(${c.found(s)})::text AS ${sql.raw(`c${i}`)}`), sql`, `);

export type StrayLine = {
  productsorderId: number;
  fulfillmentLineItemId: string | null;
  returnLineItemId: string | null;
  action: string;
};

export type StrayCheck = { code: DbCheckCode | ProviderCheckCode; label: string; ok: boolean; found: string | null };

/** A Shopify return touching the stray's lines, as seen. */
export type TouchingReturn = ShopifyOrderReturn & { ours: boolean };

/**
 * The Shopify returns that touch a stray's lines. A return touches when one of
 * its lines is one of the stray's fulfillment line items, or when either side
 * has a line whose fulfillment line item is unknown (then nothing proves it
 * does not). `ours` = its status is not one our only mutation (`returnCreate`)
 * could leave it in (REQUESTED is customer-made; DECLINED/CANCELED hold
 * nothing): an unknown status is ours.
 */
export function touchingReturns(lines: readonly StrayLine[], returns: readonly ShopifyOrderReturn[]): TouchingReturn[] {
  const flis = new Set(lines.map((l) => l.fulfillmentLineItemId).filter((f): f is string => !!f));
  const strayHasUnknownLine = lines.some((l) => !l.fulfillmentLineItemId);
  return returns
    .filter((r) => strayHasUnknownLine || r.lines.some((fli) => fli === null || flis.has(fli)))
    .map((r) => ({ ...r, ours: !(SHOPIFY_STATUSES_NOT_OURS as readonly string[]).includes(r.status) }));
}

/** What one stray's provider evidence is, for display and for the verdict. */
export type ProviderEvidence = {
  shopify: OrderReturnsRead;
  /** The complete Amphora listing this order was checked against, or why there is none. */
  amphora: AmphoraReturnsListing;
};

export function providerChecks(
  orderId: string,
  lines: readonly StrayLine[],
  evidence: ProviderEvidence
): { checks: StrayCheck[]; touching: TouchingReturn[]; bound: ListedAmphoraReturn[] } {
  const { shopify, amphora } = evidence;
  const touching = shopify.ok ? touchingReturns(lines, shopify.returns) : [];
  const ours = touching.filter((r) => r.ours);
  const bound = amphora.ok ? amphoraReturnsBoundTo(amphora.records, orderId) : [];
  const checks: StrayCheck[] = [
    {
      code: "shopify-unreadable",
      label: "Shopify answered completely for the order's returns",
      ok: shopify.ok,
      found: shopify.ok ? null : shopify.reason,
    },
    {
      code: "shopify-return-unrecorded",
      label: `no Shopify return holds its lines unless ${SHOPIFY_STATUSES_NOT_OURS.join("/")}`,
      ok: shopify.ok && ours.length === 0,
      found: !shopify.ok ? "not read" : ours.length ? ours.map((r) => `${r.id} ${r.status}`).join(", ") : null,
    },
    {
      code: "amphora-unreadable",
      label: "Amphora listed every return since the order was created",
      ok: amphora.ok,
      found: amphora.ok ? null : amphora.reason,
    },
    {
      code: "amphora-record-present",
      label: "no Amphora return is bound to the order (order_id / external_id)",
      ok: amphora.ok && bound.length === 0,
      found: !amphora.ok ? "not read" : bound.length ? bound.map((r) => `${r.id} ${r.internal_status} external_id=${r.external_id ?? "null"}`).join(", ") : null,
    },
  ];
  return { checks, touching, bound };
}

/** The refusals of a list of checks, `code` or `code:found`. Empty = eligible. */
export const refusalsOf = (checks: readonly StrayCheck[]) =>
  checks.filter((c) => !c.ok).map((c) => (c.found ? `${c.code}:${c.found}` : c.code));
