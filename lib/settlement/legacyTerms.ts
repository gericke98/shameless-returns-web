// The legacy agreement (S2 D1 = A), as data: the terms a pre-S1 basket is
// recorded with, and the CTEs that record them. Shared by lib/settlement/
// legacy.ts (admission, and Santi's approved lines, S3 D1/D2 = A) and
// lib/settlement/reconcileLedger.ts (the reconciliation's records, S3 R1).
//
// Imports nothing request-bound: the fee table and the catalogue come in as
// `deps`, so a script outside Next can build the same terms.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import type { orders, productsOrder } from "@/db/schema";
import { buildAgreement, type Agreement } from "@/lib/agreement";
import { lineTotalCents, valueSelection } from "@/lib/basket";
import { feeLegsForOrder } from "@/lib/feeLegs";
import { resolveFee, type FeeTable } from "@/lib/fees";
import { indexCatalogue } from "@/lib/replacementPricing";
import type { OrderItem, Product } from "@/types";
import { readReturnFacts } from "./facts";
import { returnOwnerProblem } from "./returnOwnership";
import { isReconciled, ownsItsLines } from "@/lib/submissionStates";
import { orderRecordLanguage } from "@/lib/emailLanguage";
import type { WriterSchema } from "@/lib/cutover/writerSchema";

type Row = typeof productsOrder.$inferSelect;

/** Every row of the basket is of ONE order, and the return Shopify read is that order's. */
function ownerProblem(basket: Row[], returnOrderGid: string): string | null {
  const orderIds = new Set(basket.map((r) => String(r.orderId)));
  if (orderIds.size !== 1) return "legacy-rows-span-orders";
  return returnOwnerProblem(Array.from(orderIds)[0], returnOrderGid);
}
/**
 * A legacy order with the lane it recorded before cutover — the frozen
 * `orders.return_method` (§9), read only by lib/parcels/frozenReturnMethod.ts
 * `withFrozenReturnMethod`. Required here so every legacy caller reads it
 * through that one reader (the compiler finds them).
 */
export type LegacyOrder = typeof orders.$inferSelect & { frozenReturnMethod: string | null };
type Order = LegacyOrder;

export const idListOf = (ids: number[]) =>
  sql`(SELECT (jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))::int)`;

/** Where the legacy terms read the fee table and the catalogue from. The app
 *  passes its cached readers; a script outside Next passes uncached ones. */
export type LegacyDeps = {
  feeTable: () => Promise<FeeTable>;
  catalogue: () => Promise<Product[]>;
};

/** One submission line, as `submission_lines` stores it. */
export type LegacyLine = {
  productsorder_id: number;
  shopify_line_item_id: string;
  fulfillment_line_item_id: string;
  return_line_item_id: string | null;
  quantity: number;
  action: string;
  new_variant_id: string | null;
  reason: string | null;
  notes: string | null;
  returned_cents: number;
  replacement_cents: number;
  pay_cents: number;
  stripe_funded_cents: number;
};

export type LegacyTerms = { agreement: Agreement; lines: LegacyLine[]; tender: "refund" | "credit" };

/**
 * The legacy agreement for `basket` — rows of ONE Shopify return, one tender —
 * from the current rows, the fee table and the catalogue: the arithmetic the
 * portal shows, once per basket.
 */
export async function legacyTerms(
  order: Order,
  basket: Row[],
  all: Row[],
  deps: LegacyDeps
): Promise<{ ok: true; terms: LegacyTerms } | { ok: false; held: string }> {
  if (basket.length === 0) return { ok: false, held: "empty-basket" };
  const returns = new Set(basket.map((r) => r.return_id));
  if (returns.size !== 1 || !basket[0].return_id) return { ok: false, held: "legacy-not-one-return" };
  if (basket.some((r) => !r.action || !r.return_line_item_id)) return { ok: false, held: "legacy-incomplete-line" };
  const credits = new Set(basket.map((r) => r.credit === true));
  if (credits.size !== 1) return { ok: false, held: "legacy-mixed-tender" };
  const tender = basket[0].credit === true ? "credit" : "refund";

  // Fulfillment line items from the return itself, by its return line item.
  const returnId = String(basket[0].return_id);
  const ret = await readReturnFacts(returnId);
  if (!ret.ok || !ret.value) return { ok: false, held: `shopify-unreadable:${returnId}` };
  const foreign = ownerProblem(basket, ret.value.orderGid);
  if (foreign) return { ok: false, held: foreign };
  const fulfillmentOf = ret.value.fulfillmentByReturnLine;

  const catalogue = await deps.catalogue();
  const valued = valueSelection(basket as unknown as OrderItem[], all as unknown as OrderItem[], catalogue);
  // Rev 5 R5-1a (Codex round 2): a replacement the catalogue read cannot
  // price is never a price — the basket is held for a person. Two cases:
  // priced from the order median or from nothing (`degraded`), and a
  // replacement variant ABSENT from the catalogue read (or not named), which
  // the pricing rule would otherwise silently price at the paid price.
  const index = indexCatalogue(catalogue);
  const unpriced = basket
    .filter((r) => r.action === "CAMBIO" && (!r.new_variant_id || index.priceOf(String(r.new_variant_id)) === null))
    .map((r) => r.id);
  if (unpriced.length > 0) return { ok: false, held: `valuation-incomplete:${unpriced.join(",")}` };
  if (valued.degraded) {
    return { ok: false, held: `valuation-degraded:${valued.lines.filter((l) => l.degraded).map((l) => l.id).join(",")}` };
  }
  const legs = feeLegsForOrder(await deps.feeTable(), order);
  const fee = resolveFee(legs, valued);
  const agreement = buildAgreement({
    lines: valued.lines,
    returnLegCents: fee.returnLegCents,
    outboundLegCents: fee.outboundLegCents,
    feeCents: fee.feeCents,
    selfBooked: order.frozenReturnMethod === "SELF",
    tender,
  });

  const byId = new Map(basket.map((r) => [r.id, r]));
  const lines: LegacyLine[] = [];
  for (const line of agreement.lines) {
    const r = byId.get(line.id)!;
    const fli = fulfillmentOf.get(String(r.return_line_item_id));
    if (!fli) return { ok: false, held: `return-line-missing:${r.id}` };
    lines.push({
      productsorder_id: r.id,
      shopify_line_item_id: r.lineItemId,
      fulfillment_line_item_id: fli,
      return_line_item_id: r.return_line_item_id,
      quantity: line.quantity,
      action: line.action,
      new_variant_id: line.action === "CAMBIO" ? r.new_variant_id : null,
      reason: r.reason,
      notes: r.notes,
      returned_cents: line.returnedCents,
      replacement_cents: line.replacementCents,
      pay_cents: line.payCents,
      stripe_funded_cents: line.stripeFundedCents,
    });
  }
  return { ok: true, terms: { agreement, lines, tender } };
}

/** No submission that owns its lines (R2 OWN: processing, accepted, failed)
 *  covers any of these rows by their return line item. A processing or failed
 *  submission carries no return line item yet, so in practice the accepted
 *  one is what this finds. */
export const noOwningSubmission = (ids: number[]) => sql`NOT EXISTS (
           SELECT 1 FROM submission_lines sl
             JOIN return_submissions s ON s.id = sl.submission_id
             JOIN productsorder p ON p.id = sl.productsorder_id
            WHERE sl.productsorder_id IN ${idListOf(ids)}
              AND ${ownsItsLines(sql`s`)}
              AND sl.return_line_item_id = p.return_line_item_id)`;

/**
 * F4-4a R3-3: no terminal human disposition (`line_dispositions`: not-a-return,
 * paid-outside, no-payment-decided) covers any of these rows — such a row is
 * inadmissible: no legacy submission is ever recorded for it.
 */
export const noLineDisposition = (ids: number[]) => sql`NOT EXISTS (
           SELECT 1 FROM line_dispositions d WHERE d.productsorder_id IN ${idListOf(ids)})`;

/** No standing reconciliation record (done or unresolved) covers any of these rows. */
export const noStandingReconciliation = (ids: number[]) => sql`NOT EXISTS (
           SELECT 1 FROM settlement_operations o
             JOIN return_submissions s ON s.id = o.submission_id AND ${isReconciled(sql`s`)}
            WHERE o.state <> 'rejected'
              AND o.members && ARRAY${idListOf(ids)})`;

/**
 * The `ins` and `lines` CTEs: the submission (in `state`) and its lines,
 * inserted only when `guard` holds. Each line carries the state `ins` returned
 * (drizzle/0017's one-holder index reads it, T9.1): an `accepted` legacy
 * submission holds its lines, so a line another submission holds is refused
 * by the database (a 23505 on `submission_lines_one_holder`, which legacy.ts
 * reports as a refusal for a human); a `reconciled` record holds none. Callers
 * follow them with their own CTEs and a final SELECT.
 */
export function legacySubmissionCtes(
  order: Order,
  terms: LegacyTerms,
  state: "accepted" | "reconciled",
  guard: SQL,
  /** The submission's id when the caller must name it; Postgres picks one otherwise. */
  id: string | undefined,
  /** The schema this insert runs against (lib/cutover/writerSchema.ts). */
  schema: WriterSchema
): SQL {
  const a = terms.agreement;
  // D11-A (drizzle/0030): a legacy submission records a return made before
  // the portal stored a language per agreement — it takes the census rule,
  // the order's stored language (lib/emailLanguage.ts). D1-A: the historical
  // import runs before 0030 exists; 0030's census assigns that same rule.
  const language = orderRecordLanguage(sql`${order.id}`);
  const languageColumns = schema === "final" ? sql`, email_locale, email_locale_basis` : sql``;
  const languageValues = schema === "final" ? sql`, ${language.locale}, ${language.basis}` : sql``;
  return sql`
      ins AS (
        INSERT INTO return_submissions (
          id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
          charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
          stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at${languageColumns})
        SELECT ${id ? sql`${id}::uuid` : sql`gen_random_uuid()`}, ${order.id}, ${state}, 'legacy', ${terms.tender}, ${order.frozenReturnMethod ?? "LEGACY"},
               ${a.returnLegCents}, ${a.outboundLegCents}, ${a.chargedFeeCents},
               ${a.returnedValueCents}, ${a.replacementValueCents}, ${a.netCents},
               ${a.stripeChargeCents}, ${a.waivedCents}, ${a.owedCents}, ${a.residualCents}, now()${languageValues}
         WHERE ${guard}
        RETURNING id, state
      ),
      lines AS (
        INSERT INTO submission_lines (
          submission_id, submission_state, productsorder_id, shopify_line_item_id, fulfillment_line_item_id,
          return_line_item_id, quantity, action, new_variant_id, reason, notes, returned_cents,
          replacement_cents, pay_cents, stripe_funded_cents)
        SELECT ins.id, ins.state, l.productsorder_id, l.shopify_line_item_id, l.fulfillment_line_item_id,
               l.return_line_item_id, l.quantity, l.action, l.new_variant_id, l.reason, l.notes,
               l.returned_cents, l.replacement_cents, l.pay_cents, l.stripe_funded_cents
          FROM ins, jsonb_to_recordset(${JSON.stringify(terms.lines)}::jsonb) AS l(
            productsorder_id integer, shopify_line_item_id text, fulfillment_line_item_id text,
            return_line_item_id text, quantity integer, action text, new_variant_id text,
            reason text, notes text, returned_cents integer, replacement_cents integer,
            pay_cents integer, stripe_funded_cents integer)
        RETURNING 1
      )`;
}

/**
 * Terms built ONLY from the rows and what was stated or found — never from
 * today's catalogue or fee table (Codex #5: a historical figure is never
 * reconstructed). Each line's replacement and pay come from `valueOf`; the
 * fee is 0 and nothing is Stripe-funded. returned − replacement − fee = net.
 */
async function explicitTerms(
  basket: Row[],
  valueOf: (r: Row, returned: number) => { replacement: number; pay: number } | { held: string },
  owed: (net: number) => number
): Promise<{ ok: true; terms: LegacyTerms } | { ok: false; held: string }> {
  if (basket.length === 0) return { ok: false, held: "empty-basket" };
  const returns = new Set(basket.map((r) => r.return_id));
  if (returns.size !== 1 || !basket[0].return_id) return { ok: false, held: "legacy-not-one-return" };
  if (basket.some((r) => !r.action || !r.return_line_item_id)) return { ok: false, held: "legacy-incomplete-line" };
  const credits = new Set(basket.map((r) => r.credit === true));
  if (credits.size !== 1) return { ok: false, held: "legacy-mixed-tender" };
  const tender = basket[0].credit === true ? "credit" : "refund";

  const returnId = String(basket[0].return_id);
  const ret = await readReturnFacts(returnId);
  if (!ret.ok || !ret.value) return { ok: false, held: `shopify-unreadable:${returnId}` };
  const foreign = ownerProblem(basket, ret.value.orderGid);
  if (foreign) return { ok: false, held: foreign };

  const lines: LegacyLine[] = [];
  for (const r of basket) {
    const fli = ret.value.fulfillmentByReturnLine.get(String(r.return_line_item_id));
    if (!fli) return { ok: false, held: `return-line-missing:${r.id}` };
    const returned = lineTotalCents(r.price, r.quantity);
    const v = valueOf(r, returned);
    if ("held" in v) return { ok: false, held: v.held };
    lines.push({
      productsorder_id: r.id,
      shopify_line_item_id: r.lineItemId,
      fulfillment_line_item_id: fli,
      return_line_item_id: r.return_line_item_id,
      quantity: r.quantity,
      action: String(r.action),
      new_variant_id: r.action === "CAMBIO" ? r.new_variant_id : null,
      reason: r.reason,
      notes: r.notes,
      returned_cents: returned,
      replacement_cents: v.replacement,
      pay_cents: v.pay,
      stripe_funded_cents: 0,
    });
  }
  const sum = (f: (l: LegacyLine) => number) => lines.reduce((t, l) => t + f(l), 0);
  const net = sum((l) => l.returned_cents) - sum((l) => l.replacement_cents);
  const agreement = {
    tender,
    returnLegCents: 0,
    outboundLegCents: 0,
    chargedFeeCents: 0,
    returnedValueCents: sum((l) => l.returned_cents),
    replacementValueCents: sum((l) => l.replacement_cents),
    netCents: net,
    stripeChargeCents: 0,
    waivedCents: 0,
    owedCents: owed(net),
    residualCents: 0,
    lines: [],
  } as unknown as Agreement;
  return { ok: true, terms: { agreement, lines, tender } };
}

/**
 * The terms of an APPROVED legacy payment (S3, Santi 30 Oct: "you set each
 * amount"): each line pays exactly the amount Santi stated, in the line's
 * tender — nothing is valued, no fee is charged and no ×1.15 applied, because
 * the stated amount already is the payment. returned − replacement − fee =
 * net holds by construction (replacement = returned − amount, fee 0).
 */
export async function approvedTerms(
  basket: Row[],
  approvals: ReadonlyArray<{ productsorderId: number; amountCents: number }>
): Promise<{ ok: true; terms: LegacyTerms } | { ok: false; held: string }> {
  const amount = new Map(approvals.map((a) => [a.productsorderId, a.amountCents]));
  return explicitTerms(
    basket,
    (r, returned) => {
      const pay = amount.get(r.id);
      return pay === undefined ? { held: `not-approved:${r.id}` } : { replacement: returned - pay, pay };
    },
    (net) => net
  );
}

/**
 * The terms a RECONCILED submission records (S3 R1): a record pays nothing.
 * Each line carries its exact returned total and nothing else — no
 * replacement value, fee, payment or funding; what was found lives in the
 * operations' evidence, and funding only in replacement_lines from a real
 * Stripe read. returned − 0 − 0 = net; owed 0.
 */
export async function recordedTerms(basket: Row[]): Promise<{ ok: true; terms: LegacyTerms } | { ok: false; held: string }> {
  return explicitTerms(basket, () => ({ replacement: 0, pay: 0 }), () => 0);
}
