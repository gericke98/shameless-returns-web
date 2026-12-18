// Build the agreement for an order's current selection and save it as a
// submission, for checkout (lib/server/payments.ts).
//
// Deliberately NOT a "use server" module: every export of one is a callable
// endpoint. It writes money terms, so it takes a `VerifiedOrderId` (F1): only
// a caller holding a credential for the order can reach it.
import { getOrderTotal } from "@/db/queries";
import type { SubmissionLineInput } from "@/db/submissions";
import type { VerifiedOrderId, VerifiedSubmission } from "@/lib/server/identity";
import { proposeAgreement } from "@/lib/server/checkoutSettlement";
import { acceptCoverage } from "@/lib/settlement/stockGate";
import type { Agreement } from "@/lib/agreement";
import { resolveFulfillmentLineItems } from "@/lib/fulfillmentLines";
import type { PricedBasket } from "@/lib/loadBasket";
import type { NewReturnMethod } from "@/lib/returnMethods";
import { selectionTerms, tenderFromIsCredit } from "@/lib/selectionTerms";
import type { SubmitCommand } from "@/lib/submitCommand";
import { sameTerms, shownTermsOf, type ShownTerms } from "@/lib/shownTerms";

export type Proposal = {
  submission: VerifiedSubmission;
  agreement: Agreement;
  loaded: PricedBasket;
};

/** Why there is no agreement to save. Values, not throws: the customer can act on each. */
export type ProposalRefusal =
  | "nothing-selected"
  | "payout-required"
  | "submission-in-progress"
  /** F5c: the order's earlier proposal was paid meanwhile; it was accepted and stands. */
  | "previous-return-paid"
  /** FX §#1: Amphora cannot cover an exchange line of the agreement. */
  | "replacement-unavailable"
  /** FX §#1: Amphora could not be read; nothing was saved. */
  | "stock-unreadable"
  /** R5: the terms the customer was shown are not the server's. */
  | "terms-changed"
  /** Rev 4.5 F2: an amount of the agreement does not fit an integer column; nothing was saved. */
  | "invalid-input";

export type ProposalOutcome =
  | { ok: true; proposal: Proposal }
  | { ok: false; reason: Exclude<ProposalRefusal, "terms-changed"> }
  /** The server's own terms, for the customer to confirm again. */
  | { ok: false; reason: "terms-changed"; terms: ShownTerms };

/**
 * The agreement for the order's current selection, and each line's identity:
 * its row, its Shopify line item and — resolved here, before anything is paid
 * — the fulfillment line item the Shopify return will name.
 *
 * Built from `loaded`, the ONE valuation the caller made for this proposal
 * (V4), with the method it actually persisted. `payout-required` when money
 * comes back and no payout was chosen; `terms-changed` when what the customer
 * was shown (`shown`) differs from these terms in any amount, the method, the
 * tender or the selection itself (R5, rev 3.1 #3). Throws when a selected line
 * has no fulfillment line item: it was never shipped, so there is nothing to
 * send back.
 */
async function currentAgreement(
  orderId: VerifiedOrderId,
  loaded: PricedBasket,
  isCredit: boolean | null,
  method: NewReturnMethod,
  shown: ShownTerms
) {
  const { order, valuation } = loaded;
  if (!valuation.hasItems) return { ok: false as const, reason: "nothing-selected" as const };

  // The same function the portal decides its payout step from, so the two
  // cannot disagree about whether a choice is owed. `method` is the lane the
  // server derived from the address: a new return is never SELF (17 Dec 2026).
  const terms = selectionTerms(valuation, loaded.legs, tenderFromIsCredit(isCredit));
  // Refused before anything is saved or charged (rev 4.5 F2).
  if ("refused" in terms) return { ok: false as const, reason: terms.refused };
  // The payout is the customer's choice, never a default (#312385).
  if (!terms.agreement) return { ok: false as const, reason: "payout-required" as const };
  const agreement = terms.agreement;

  const rowById = new Map<number, any>((order.products ?? []).map((row: any) => [Number(row.id), row]));
  const serverTerms = shownTermsOf(agreement, method, (id) => rowById.get(id)?.new_variant_id);
  // The browser can only block: on any difference nothing is saved or charged,
  // and the customer is shown the server's terms to confirm.
  if (!sameTerms(shown, serverTerms)) {
    return { ok: false as const, reason: "terms-changed" as const, terms: serverTerms };
  }

  const selected = agreement.lines.map((line) => ({
    productsorderId: line.id,
    lineItemId: String(rowById.get(line.id)?.lineItemId),
  }));
  const fulfillment = await resolveFulfillmentLineItems(selected, await getOrderTotal(orderId));

  const lines: SubmissionLineInput[] = selected.map(({ productsorderId, lineItemId }) => {
    const fulfillmentLineItemId = fulfillment.get(productsorderId);
    if (!fulfillmentLineItemId) {
      throw new Error(
        `Order ${orderId}: line item ${lineItemId} (row ${productsorderId}) has no ` +
          `fulfillment line item in Shopify — it cannot be returned`
      );
    }
    const row = rowById.get(productsorderId);
    return {
      productsorderId,
      shopifyLineItemId: lineItemId,
      fulfillmentLineItemId,
      newVariantId: row?.new_variant_id ?? null,
      newVariantTitle: row?.new_variant_title ?? null,
      reason: row?.reason ?? null,
      notes: row?.notes ?? null,
    };
  });
  return { ok: true as const, agreement, lines };
}

/**
 * Save the current selection as a submission awaiting payment, superseding
 * any earlier one once Stripe's evidence says it can no longer be paid
 * (lib/server/checkoutSettlement.ts `proposeAgreement`, F4-1 T9.2).
 * `submission-in-progress` when the earlier one was paid or may still be, when
 * another submission for the same order is being saved at the same instant (a
 * double submit), or when another submission holds one of these lines: that
 * one carries on, and this one must not open a second checkout for the same goods.
 */
export async function proposeCurrentSelection(
  orderId: VerifiedOrderId,
  loaded: PricedBasket,
  isCredit: boolean | null,
  method: NewReturnMethod,
  shown: ShownTerms,
  /** D11-A/D12-A: the submit command, its canonical request and its email language — stored with the agreement. */
  command: SubmitCommand
): Promise<ProposalOutcome> {
  const current = await currentAgreement(orderId, loaded, isCredit, method, shown);
  if (!current.ok) return current;

  // FX §#1, bound to the exact agreement about to be saved (Codex #1): its
  // exchange lines, with each line's replacement as persisted, against
  // Amphora — BEFORE anything is proposed or charged.
  const replacementOf = new Map(current.lines.map((l) => [l.productsorderId, l.newVariantId]));
  const basket = current.agreement.lines
    .filter((l) => l.action === "CAMBIO")
    .map((l) => ({ variantGid: String(replacementOf.get(l.id) ?? ""), quantity: l.quantity }));
  if (basket.length > 0) {
    const coverage = await acceptCoverage(basket);
    if (coverage.kind === "unreadable") return { ok: false, reason: "stock-unreadable" };
    if (coverage.kind === "short") return { ok: false, reason: "replacement-unavailable" };
  }

  const proposed = await proposeAgreement(orderId, {
    returnMethod: method,
    agreement: current.agreement,
    lines: current.lines,
    command,
  });
  if (!proposed.ok) return { ok: false, reason: proposed.reason };
  return {
    ok: true,
    proposal: { submission: proposed.submission, agreement: current.agreement, loaded },
  };
}
