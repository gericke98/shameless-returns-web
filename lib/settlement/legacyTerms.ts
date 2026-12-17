// The legacy agreement (S2 D1 = A), as data: the terms a pre-S1 basket is
// recorded with, and the CTEs that record them. Shared by lib/settlement/
// legacy.ts (Santi's approved lines, S3 D1/D2 = A) and lib/settlement/
// reconcileLedger.ts (the reconciliation's records, S3 R1). Since D4 = A
// (plan 2026-12-15 rev 4, W1) admission records nothing from computed terms:
// today's valuation (`legacyValuedTerms`) is a diagnostic for the census,
// `legacyTermsCompare` and a reference fee, and no writer accepts it.
//
// Imports nothing request-bound: the fee table and the variant-facts reader
// come in as `deps`, so a script outside Next can build the same terms.
//
// NOT "use server".
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { orders, productsOrder } from "@/db/schema";
import { buildAgreement, type Agreement } from "@/lib/agreement";
import { factIdsFor, lineTotalCents, valueSelection } from "@/lib/basket";
import { sumCents } from "@/lib/exactMoney";
import { feeLegsForOrder } from "@/lib/feeLegs";
import { resolveFee, type FeeTable } from "@/lib/fees";
import { VariantFactsUnreadable, type VariantFacts } from "@/lib/variantFacts";
import type { LineFailure } from "@/lib/replacementPricing";
import type { OrderItem } from "@/types";
import { readReturnFacts, type ReturnRead } from "./facts";
import { returnOwnerProblem } from "./returnOwnership";
import { stockFailureReason, type StockFailure } from "@/lib/stockCoverage";

type Row = typeof productsOrder.$inferSelect;

/** Every row of the basket is of ONE order, and the return Shopify read is that order's. */
function ownerProblem(basket: Row[], returnOrderGid: string): string | null {
  const orderIds = new Set(basket.map((r) => String(r.orderId)));
  if (orderIds.size !== 1) return "legacy-rows-span-orders";
  return returnOwnerProblem(Array.from(orderIds)[0], returnOrderGid);
}
type Order = typeof orders.$inferSelect;

export const idListOf = (ids: number[]) =>
  sql`(SELECT (jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))::int)`;

/**
 * Evidence admission needed and did not get (review F1): typed, so a preview
 * knows it is incomplete without reading a hold reason's text. `unreadable`:
 * the read failed; `missing`: it answered, without the thing asked for.
 * Every required read reports one (Codex P0-1): a Shopify return or paying
 * order that answered "none" is `missing`; a database read that failed while
 * resolving a replacement order's payment root is `db-payment-root`
 * `unreadable` — distinct from a PROVEN invalid relationship (a cycle), which
 * is a decision and carries no gap.
 */
export type EvidenceGap =
  | {
      source: "shopify-return" | "shopify-paying-order" | "db-payment-root";
      /** The identity asked for: a Shopify return gid, or an order id. */
      id: string;
      gap: "unreadable" | "missing";
    }
  | {
      source: "amphora-stock";
      /** The replacement variants the stock check asked about (review F9: identity, never failure text). */
      variants: string[];
      gap: "unreadable";
      /** Why, as a closed classification with safe metadata only. */
      failure: StockFailure;
    };

/** The sources admission reads its evidence from. */
export type EvidenceSource = EvidenceGap["source"];

/**
 * One read admission actually made (Codex P2): which source, the identities
 * asked, and the wall-clock window measured around that call — never a window
 * of anything else, and never one made up when no read happened.
 */
export type EvidenceRead = {
  /**
   * This call's own id, minted when the call starts (rule 4): the same call
   * keeps it through copies and serialization, and two calls never share it —
   * even with identical sources, ids asked and timestamps.
   */
  callId: string;
  source: EvidenceSource;
  /** A Shopify return gid, an order id, or the replacement variants a stock check asked about. */
  asked: string[];
  startedAt: string;
  finishedAt: string;
  /** How the call ENDED: it returned (whatever it answered) or threw. */
  outcome: "answered" | "threw";
  /**
   * Whether it obtained its evidence — separate from how it ended (Codex P2):
   * classified by the source from what it answered (a proven invalid
   * relationship is complete evidence; an unreadable or missing answer is
   * not). A call that threw obtained nothing.
   */
  evidence: "complete" | "incomplete";
};

export type EvidenceClassifier<T> = (value: T) => EvidenceRead["evidence"];

/**
 * Runs one evidence read and reports it to `observe` when it ends, whether it
 * answered or threw — so the call is known even when the preparation that made
 * it later fails.
 */
export async function observed<T>(
  observe: ((read: EvidenceRead) => void) | undefined,
  source: EvidenceSource,
  asked: string[],
  run: () => Promise<T>,
  classify: EvidenceClassifier<T>
): Promise<T> {
  const callId = randomUUID();
  const startedAt = new Date().toISOString();
  let outcome: EvidenceRead["outcome"] = "threw";
  let evidence: EvidenceRead["evidence"] = "incomplete";
  try {
    const value = await run();
    outcome = "answered";
    evidence = classify(value);
    return value;
  } finally {
    observe?.({ callId, source, asked, startedAt, finishedAt: new Date().toISOString(), outcome, evidence });
  }
}

/** A Shopify return read is complete evidence only when Shopify answered WITH the return. */
export const returnEvidence: EvidenceClassifier<Awaited<ReturnType<typeof readReturnFacts>>> = (r) =>
  r.ok && r.value ? "complete" : "incomplete";

/** A gap as one report line, from its structured fields only (never an error's text). */
export function describeGap(g: EvidenceGap): string {
  return g.source === "amphora-stock"
    ? `amphora-stock ${stockFailureReason(g.failure)} for ${g.variants.join(", ")}`
    : `${g.source} ${g.id}`;
}

/** Where the legacy terms read the fee table and the exact variants' facts
 *  from (db/queries.ts `readVariantFacts`). The app passes its cached
 *  readers; a script outside Next passes uncached ones. */
export type LegacyDeps = {
  feeTable: () => Promise<FeeTable>;
  variantFacts: (ids: string[]) => Promise<VariantFacts>;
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
  /**
   * S1 = A (plan rev 4.6): the part of `returned_cents` a replacement of this
   * line carries — what a later return of that replacement refunds, with its
   * Stripe funding (db/replacementLines.ts). Explicit terms: returned − pay
   * (each line's pay is its own). An agreement: returned (its pay is shared).
   */
  carried_cents: number;
};

/** What every legacy agreement carries: the money, its lines and the tender. */
type TermsBody = { agreement: Agreement; lines: LegacyLine[]; tender: "refund" | "credit" };

/**
 * Where a legacy agreement's terms came from, as explicit data (plan rev 4.1
 * #1, D4 = A). Only two may be WRITTEN, each in its own state
 * (`legacySubmissionCtes`):
 *  - `approved` — the amounts Santi stated (`approvedTerms`) → an accepted
 *    submission the ledger pays;
 *  - `recorded` — the reconciliation's evidence (`recordedTerms`) → a
 *    reconciled submission, which pays nothing.
 * `valued` — today's facts and fee table (`legacyValuedTerms`) — is a
 * diagnostic only (the census, `legacyTermsCompare`, a reference fee): no
 * writer accepts it, so computed terms can never become an obligation.
 */
export type ApprovedLegacyTerms = TermsBody & { readonly basis: "approved" };
export type RecordedLegacyTerms = TermsBody & { readonly basis: "recorded" };
export type ValuedLegacyTerms = TermsBody & { readonly basis: "valued" };
export type LegacyTerms = ApprovedLegacyTerms | RecordedLegacyTerms | ValuedLegacyTerms;

/**
 * A legacy refusal. `failures` is every line the valuation refused (rev 3 R7,
 * D4 census): admission holds on the first; the census lists them all.
 */
export type LegacyHold = {
  ok: false;
  held: string;
  failures?: ReadonlyArray<{ readonly id: number; readonly failure: LineFailure }>;
};

/** A basket admission may value: one tender, and every line's fulfillment line item from its own return. */
export type LegacyEligible = {
  tender: "refund" | "credit";
  fulfillmentOf: ReadonlyMap<string, string>;
  /** The Shopify return as eligibility read it — once (W4 reads its line quantities from it, rev 4.3 #6). */
  ret: ReturnRead;
};

/**
 * Admission's eligibility contract for `basket`, read-only (one Shopify read
 * of the return): rows of ONE Shopify return, every line complete, ONE
 * tender, the return belongs to the rows' own order, and it names every
 * line's fulfillment line item. Shared by admission (`legacyTerms`), the
 * explicit terms below and the D4 census (lib/settlement/legacyCensus.ts),
 * so a basket is eligible, or held for the same reason, everywhere.
 *
 * Hold precedence (plan Rev 3.2): every STRUCTURAL check here runs, for the
 * whole basket, before any VALUATION check runs for any line. In order:
 *   1. empty-basket → legacy-not-one-return → legacy-incomplete-line →
 *      legacy-mixed-tender (the rows alone);
 *   2. shopify-unreadable:<return> → the return's owner (the return read);
 *   3. return-line-missing:<id>, for every line;
 * then, only for an eligible basket, valuation: legacyValuedTerms holds
 *   4. shopify-unreadable:variant-facts → unpriceable:<reason>,
 * and explicitTerms holds, per line in basket order,
 *   5. invalid-input:<id> → the caller's own hold (not-approved:<id>).
 * So a basket that fails both ways is held for its structure, and the facts
 * reader is never called (tests/legacyHoldPrecedence.test.ts).
 */
export async function legacyEligibility(basket: Row[]): Promise<{ ok: true; value: LegacyEligible } | LegacyHold> {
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
  for (const r of basket) {
    if (!ret.value.fulfillmentByReturnLine.get(String(r.return_line_item_id))) {
      return { ok: false, held: `return-line-missing:${r.id}` };
    }
  }
  return { ok: true, value: { tender, fulfillmentOf: ret.value.fulfillmentByReturnLine, ret: ret.value } };
}

/**
 * The legacy agreement for an ELIGIBLE basket (`legacyEligibility`), from the
 * current rows, the fee table and each row's exact variant facts: the
 * arithmetic the portal shows, once per basket. `grams` is the parcel the
 * fee was resolved for.
 *
 * A row that cannot be valued from its own facts is refused before anything
 * is inserted, `held: unpriceable:<reason>` (rev 3 R7), with every failing
 * line in `failures`. Nothing is guessed for a legacy basket either.
 */
export async function legacyValuedTerms(
  order: Order,
  basket: Row[],
  eligible: Pick<LegacyEligible, "tender" | "fulfillmentOf">,
  deps: LegacyDeps
): Promise<{ ok: true; terms: ValuedLegacyTerms; grams: number } | LegacyHold> {
  let facts: VariantFacts;
  try {
    facts = await deps.variantFacts(factIdsFor(basket as unknown as OrderItem[]));
  } catch (error) {
    if (error instanceof VariantFactsUnreadable) return { ok: false, held: "shopify-unreadable:variant-facts" };
    throw error;
  }
  const valued = valueSelection(basket as unknown as OrderItem[], facts);
  if (valued.kind === "incomplete") {
    return { ok: false, held: `unpriceable:${valued.failures[0].failure.reason}`, failures: valued.failures };
  }
  const legs = feeLegsForOrder(await deps.feeTable(), order);
  const fee = resolveFee(legs, valued);
  const built = buildAgreement({
    lines: valued.lines,
    returnLegCents: fee.returnLegCents,
    outboundLegCents: fee.outboundLegCents,
    feeCents: fee.feeCents,
    selfBooked: order.returnMethod === "SELF",
    tender: eligible.tender,
  });
  // An amount that does not fit an integer column (rev 4.5 F2): the same hold
  // as a line whose own amount does not.
  if (!built.ok) return { ok: false, held: `unpriceable:${built.reason}`, failures: [] };
  const agreement = built.agreement;

  const byId = new Map(basket.map((r) => [r.id, r]));
  const lines: LegacyLine[] = agreement.lines.map((line) => {
    const r = byId.get(line.id)!;
    return {
      productsorder_id: r.id,
      shopify_line_item_id: r.lineItemId,
      fulfillment_line_item_id: eligible.fulfillmentOf.get(String(r.return_line_item_id))!,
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
      // An agreement's pay is shared by weight (lib/agreement.ts): the whole
      // returned value is carried, as the portal writer states it.
      carried_cents: line.returnedCents,
    };
  });
  return { ok: true, terms: { basis: "valued", agreement, lines, tender: eligible.tender }, grams: valued.grams };
}

/**
 * Today's valuation of `basket`: admission's eligibility, then
 * `legacyValuedTerms`. A DIAGNOSTIC since D4 = A (plan rev 4, W1): admission
 * never computes a legacy basket's terms (lib/settlement/legacy.ts
 * `submissionForRow` holds it `legacy-unapproved`), and `ValuedLegacyTerms`
 * is accepted by no writer. Consumers: the reference fee of
 * scripts/reconcile-legacy.ts.
 */
export async function legacyTerms(
  order: Order,
  basket: Row[],
  deps: LegacyDeps
): Promise<{ ok: true; terms: ValuedLegacyTerms; grams: number } | LegacyHold> {
  const eligible = await legacyEligibility(basket);
  if (!eligible.ok) return eligible;
  return legacyValuedTerms(order, basket, eligible.value, deps);
}

/** No accepted submission covers any of these rows (by their return line item). */
export const noAcceptedSubmission = (ids: number[]) => sql`NOT EXISTS (
           SELECT 1 FROM submission_lines sl
             JOIN return_submissions s ON s.id = sl.submission_id
             JOIN productsorder p ON p.id = sl.productsorder_id
            WHERE sl.productsorder_id IN ${idListOf(ids)}
              AND s.state = 'accepted'
              AND sl.return_line_item_id = p.return_line_item_id)`;

/**
 * The `ins` and `lines` CTEs: the submission (in `state`) and its lines,
 * inserted only when `guard` holds. Callers follow them with their own CTEs
 * and a final SELECT.
 *
 * The write contract is split by the terms' basis (plan rev 4.1 #1): an
 * ACCEPTED submission — one the ledger pays — is written only from approved
 * terms, a RECONCILED one only from the reconciliation's recorded terms.
 * Valued terms (today's arithmetic) type-check against neither.
 */
export function legacySubmissionCtes(
  order: Order,
  terms: ApprovedLegacyTerms,
  state: "accepted",
  guard: SQL,
  id?: string
): SQL;
export function legacySubmissionCtes(
  order: Order,
  terms: RecordedLegacyTerms,
  state: "reconciled",
  guard: SQL,
  id?: string
): SQL;
export function legacySubmissionCtes(
  order: Order,
  terms: ApprovedLegacyTerms | RecordedLegacyTerms,
  state: "accepted" | "reconciled",
  guard: SQL,
  /** The submission's id when the caller must name it; Postgres picks one otherwise. */
  id?: string
): SQL {
  const a = terms.agreement;
  return sql`
      ins AS (
        INSERT INTO return_submissions (
          id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
          charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
          stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
        SELECT ${id ? sql`${id}::uuid` : sql`gen_random_uuid()`}, ${order.id}, ${state}, 'legacy', ${terms.tender}, ${order.returnMethod ?? "LEGACY"},
               ${a.returnLegCents}, ${a.outboundLegCents}, ${a.chargedFeeCents},
               ${a.returnedValueCents}, ${a.replacementValueCents}, ${a.netCents},
               ${a.stripeChargeCents}, ${a.waivedCents}, ${a.owedCents}, ${a.residualCents}, now()
         WHERE ${guard}
        RETURNING id
      ),
      lines AS (
        INSERT INTO submission_lines (
          submission_id, productsorder_id, shopify_line_item_id, fulfillment_line_item_id,
          return_line_item_id, quantity, action, new_variant_id, reason, notes, returned_cents,
          replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
        SELECT ins.id, l.productsorder_id, l.shopify_line_item_id, l.fulfillment_line_item_id,
               l.return_line_item_id, l.quantity, l.action, l.new_variant_id, l.reason, l.notes,
               l.returned_cents, l.replacement_cents, l.pay_cents, l.stripe_funded_cents, l.carried_cents
          FROM ins, jsonb_to_recordset(${JSON.stringify(terms.lines)}::jsonb) AS l(
            productsorder_id integer, shopify_line_item_id text, fulfillment_line_item_id text,
            return_line_item_id text, quantity integer, action text, new_variant_id text,
            reason text, notes text, returned_cents integer, replacement_cents integer,
            pay_cents integer, stripe_funded_cents integer, carried_cents integer)
        RETURNING 1
      )`;
}

/** One line's stated value: the replacement it keeps, what it pays, the Stripe funding of its replacement. */
type StatedValue = { replacement: number; pay: number; funded: number };

/**
 * Terms built ONLY from the rows and what was stated or found — never from
 * today's catalogue or fee table (Codex #5: a historical figure is never
 * reconstructed). Each line's replacement, pay and funding come from
 * `valueOf`; the fee is 0 and nothing is charged now (a W4 line's funding is
 * a PAST Stripe payment, not this submission's charge). returned −
 * replacement − fee = net. Every line's pay is that line's OWN, so its
 * replacement carries returned − pay (S1 = A, plan rev 4.6).
 *
 * Takes the basket's eligibility, decided for the whole basket before any
 * line's amount is read (Rev 3.2); the callers read it first. Totals go
 * through the exact-money layer: one that does not fit an integer column is
 * `invalid-input:basket` (rev 4.5 F2).
 */
function explicitTerms(
  basket: Row[],
  eligible: Pick<LegacyEligible, "tender" | "fulfillmentOf">,
  valueOf: (r: Row, returned: number) => StatedValue | { held: string },
  owed: (net: number) => number
): { ok: true; terms: TermsBody } | { ok: false; held: string } {
  const { tender, fulfillmentOf } = eligible;
  const lines: LegacyLine[] = [];
  for (const r of basket) {
    const fli = fulfillmentOf.get(String(r.return_line_item_id))!;
    const returned = lineTotalCents(r.price, r.quantity);
    if (returned === null) return { ok: false, held: `invalid-input:${r.id}` };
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
      stripe_funded_cents: v.funded,
      carried_cents: returned - v.pay,
    });
  }
  const returnedValue = sumCents(lines.map((l) => l.returned_cents));
  const replacementValue = sumCents(lines.map((l) => l.replacement_cents));
  if (returnedValue === null || replacementValue === null) return { ok: false, held: "invalid-input:basket" };
  const net = returnedValue - replacementValue;
  const agreement = {
    tender,
    returnLegCents: 0,
    outboundLegCents: 0,
    chargedFeeCents: 0,
    returnedValueCents: returnedValue,
    replacementValueCents: replacementValue,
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
): Promise<{ ok: true; terms: ApprovedLegacyTerms } | { ok: false; held: string }> {
  const eligible = await legacyEligibility(basket);
  if (!eligible.ok) return eligible;
  const amount = new Map(approvals.map((a) => [a.productsorderId, a.amountCents]));
  const built = explicitTerms(
    basket,
    eligible.value,
    (r, returned) => {
      const pay = amount.get(r.id);
      return pay === undefined ? { held: `not-approved:${r.id}` } : { replacement: returned - pay, pay, funded: 0 };
    },
    (net) => net
  );
  return built.ok ? { ok: true, terms: { ...built.terms, basis: "approved" } } : built;
}

/**
 * W4 (plan rev 4.2 Q2 = A): the terms Santi STATED for one held legacy basket
 * (lib/settlement/legacyTermsApproval.ts). Each row receives exactly its
 * stated `pay`, in the basket's tender, final — no fee, no ×1.15 — and keeps
 * returned − pay as its replacement (an exchange row is fulfilled with its
 * stored variant; a refund row keeps the goods' value with nothing to send).
 * `funded` is each exchange row's share of the order's PAST paid Stripe
 * sessions (0 when none); it is the replacement's funding, never charged
 * again. Agreement: fee 0, Stripe charge 0, net = Σ pay, owed = net, residual
 * 0. Approved terms (rev 4.1 #1's write-only type): only an accepted
 * submission is written from them.
 *
 * `eligible` is the basket's `legacyEligibility`, which the caller read once.
 */
export function statedTerms(
  basket: Row[],
  eligible: Pick<LegacyEligible, "tender" | "fulfillmentOf">,
  pay: ReadonlyMap<number, number>,
  funded: ReadonlyMap<number, number>
): { ok: true; terms: ApprovedLegacyTerms } | { ok: false; held: string } {
  const built = explicitTerms(
    basket,
    eligible,
    (r, returned) => {
      // The submission_lines action domain (drizzle/0006), checked before a dry
      // run can succeed: a row the write would refuse is refused here.
      if (r.action !== "DEVOLUCIÓN" && r.action !== "CAMBIO") return { held: `unknown-action:${r.id}` };
      const p = pay.get(r.id);
      if (p === undefined) return { held: `not-approved:${r.id}` };
      if (!Number.isInteger(p) || p < 0) return { held: `invalid-input:${r.id}` };
      if (p > returned) return { held: `pay-exceeds-returned:${r.id}` };
      return { replacement: returned - p, pay: p, funded: funded.get(r.id) ?? 0 };
    },
    (net) => net
  );
  return built.ok ? { ok: true, terms: { ...built.terms, basis: "approved" } } : built;
}

/**
 * The terms a RECONCILED submission records (S3 R1): a record pays nothing.
 * Each line carries its exact returned total and nothing else — no
 * replacement value, fee, payment or funding; what was found lives in the
 * operations' evidence, and funding only in replacement_lines from a real
 * Stripe read. returned − 0 − 0 = net; owed 0.
 */
export async function recordedTerms(basket: Row[]): Promise<{ ok: true; terms: RecordedLegacyTerms } | { ok: false; held: string }> {
  const eligible = await legacyEligibility(basket);
  if (!eligible.ok) return eligible;
  const built = explicitTerms(basket, eligible.value, () => ({ replacement: 0, pay: 0, funded: 0 }), () => 0);
  return built.ok ? { ok: true, terms: { ...built.terms, basis: "recorded" } } : built;
}
