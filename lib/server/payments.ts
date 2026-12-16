import "server-only";
import { stripeClient } from "@/lib/stripe";
import { alertOps } from "@/lib/server/opsAlert";
import { centsToEuros, checkoutLines, type CheckoutLine } from "@/lib/fees";
import { dictionaries } from "@/lib/i18n";
import { storedEmailLocale } from "@/lib/emailLanguage";
import type { SubmitCommand } from "@/lib/submitCommand";
import type { ReturnMethod } from "@/lib/returnMethods";
import { proposeCurrentSelection, type ProposalRefusal } from "@/lib/submissionProposal";
import type { VerifiedOrderId, VerifiedSubmission } from "./identity";
import { getOrderById } from "@/db/queries";
import { attachStripeSession, loadSubmission } from "./submissionScope";
import { describeError } from "@/lib/describeError";
import { appEnv } from "./serviceEnv";

/** Read per checkout, never at import: without the app's URL, a checkout
 *  refuses (ServiceNotConfigured) before any Stripe session exists. */
function absoluteUrl(path: string) {
  return `${appEnv().publicUrl}${path}`;
}

export type CheckoutOutcome =
  | { ok: true; url: string | null; submission: VerifiedSubmission }
  | { ok: false; reason: ProposalRefusal };

/**
 * Create a Stripe Checkout session for the amount the customer owes.
 *
 * The amount is derived here, from the order's own items and its destination
 * country. It is deliberately NOT accepted from the caller: this used to take
 * a `total` computed in the browser, which meant the page could set its own
 * price. So is the email Stripe receipts go to: the order's own, never the
 * browser's.
 *
 * Saves the submission's agreement first (lib/server/submissionScope.ts) and
 * binds the session to it. `url: null` means nothing is owed to Stripe —
 * callers must accept the submission themselves. A refusal means there is no
 * agreement to save (nothing selected, a payout owed but not chosen, or a
 * concurrent submit).
 */
export const createStripeUrl = async (
  id: VerifiedOrderId,
  isCredit: boolean | null,
  method: ReturnMethod,
  /** D11-A/D12-A: the submit command — its id, canonical request and email language, saved with the agreement. */
  command: SubmitCommand
): Promise<CheckoutOutcome> => {
  // The agreement — what the customer is shown, what Stripe takes and what is
  // later owed — saved BEFORE any session exists, so the webhook confirms what
  // was paid for rather than whatever the rows say by then. Built by the same
  // function the portal total reads (lib/agreement.ts).
  const proposed = await proposeCurrentSelection(id, isCredit, method, command);
  if (!proposed.ok) return proposed;
  const { submission, agreement } = proposed.proposal;
  const { order, basket } = proposed.proposal.loaded;

  const chargeCents = agreement.chargedFeeCents;
  // netAmount is what the customer is owed; the fee reduces it. A negative
  // total means the customer owes us that much.
  const totalEuros = agreement.netCents / 100;
  const amountCents = Math.max(0, -agreement.netCents);

  if (basket.degraded) {
    if (totalEuros >= 0) {
      await alertOps(
        "EXCHANGE PRICED ON A FALLBACK — no charge",
        `Order ${id}: a replacement was priced from a fallback, not its own ` +
          `line. The customer was NOT charged — net amount computed as ` +
          `€${totalEuros.toFixed(2)} (return €${basket.netAmount.toFixed(2)} ` +
          `minus fee €${centsToEuros(chargeCents).toFixed(2)}). That total ` +
          `itself may be wrong — check the pricing, not a refund.`
      );
    } else if (amountCents < 50) {
      await alertOps(
        "EXCHANGE PRICED ON A FALLBACK — no charge",
        `Order ${id}: a replacement was priced from a fallback, not its own ` +
          `line. The amount owed, €${centsToEuros(amountCents).toFixed(2)}, is ` +
          `under Stripe's €0.50 minimum, so the customer was NOT charged. That ` +
          `total itself may be wrong — check the pricing, not a refund.`
      );
    } else {
      await alertOps(
        "EXCHANGE PRICED ON A FALLBACK — charging",
        `Order ${id}: a replacement was priced from a fallback, not its own ` +
          `line. About to charge €${centsToEuros(amountCents).toFixed(2)}. Check ` +
          `the price is right.`
      );
    }
  }

  // Nothing to collect: a refund or a break-even, or a shortfall under
  // Stripe's €0.50 minimum (per-country fees may legitimately be €0.00, which
  // makes a one-cent exchange shortfall possible). The agreement records
  // which, as `waived_cents`.
  if (agreement.stripeChargeCents === 0) return { ok: true, url: null, submission };
  return checkoutFor(id, submission);
};

/**
 * Create the submission's Checkout session and attach it (F4-2 R5/Q2). Every
 * parameter comes from the STORED agreement — its amounts, its lane, its
 * tender and the expiry frozen at proposal — and the create carries
 * `idempotencyKey = checkout:<submission id>`: a repeat (a replayed command
 * resuming a proposal whose first create died before it attached) sends the
 * identical request and Stripe returns the same session. The attach is a CAS
 * (no session yet, or this one); when another session is attached, only the
 * session THIS call received is expired — never the attached one.
 *
 * The line labels' language is the submission's own (D11-A, drizzle/0030),
 * decided with the agreement and never changed, so every create of this
 * session sends the same text. The customer's email is read from the order
 * (not frozen): if it changed between two creates, Stripe refuses the repeat
 * (an idempotency error) — no second session is ever made.
 */
export async function checkoutFor(id: VerifiedOrderId, submission: VerifiedSubmission): Promise<CheckoutOutcome> {
  const stored = await loadSubmission(submission);
  if (!stored) throw new Error(`checkout: submission ${submission.id} is gone`);
  const agreed = stored.submission;
  if (!agreed.stripeSessionExpiresAt) throw new Error(`checkout: submission ${submission.id} has no stored session expiry`);
  const order = await getOrderById(id);
  if (!order) throw new Error(`checkout: order ${id} is gone`);

  // Itemise the checkout the same way the on-site summary itemises it, so the
  // customer is not asked to approve a single "fee" that silently bundles a
  // price difference and two shipping legs. checkoutLines returns [] when the
  // amount cannot be decomposed exactly, and the total is always amountCents
  // either way — this changes the description, never the charge.
  const t = dictionaries[storedEmailLocale(agreed.emailLocale, `submission ${submission.id}`)];
  const LINE_LABEL: Record<CheckoutLine["kind"], string> = {
    difference: t.summary.newProducts,
    shipping: t.summary.shipping,
    returnShipping: t.summary.returnShipping,
    deliveryShipping: t.summary.deliveryShipping,
  };

  const lines = checkoutLines(
    { netAmount: (agreed.returnedValueCents - agreed.replacementValueCents) / 100 },
    {
      returnLegCents: agreed.returnMethod === "SELF" ? 0 : agreed.returnLegCents,
      outboundLegCents: agreed.outboundLegCents,
    },
    agreed.stripeChargeCents
  );
  const stripeLines = lines.length
    ? lines.map((line) => ({ name: LINE_LABEL[line.kind], amountCents: line.amountCents }))
    : [{ name: "Returns & Exchanges Fee", amountCents: agreed.stripeChargeCents }];

  const isCreditMeta = agreed.tender === "credit" ? "true" : "false";
  const returnUrl = absoluteUrl("/");
  const stripeSession = await stripeClient().checkout.sessions.create({
    mode: "payment",
    payment_method_types: ["card"],
    customer_email: order.email,
    line_items: stripeLines.map((line) => ({
      quantity: 1,
      price_data: {
        currency: "EUR",
        product_data: {
          name: line.name,
          description: "Shameless Collective",
        },
        unit_amount: line.amountCents,
      },
    })),
    // The submission id is what the webhook confirms: this session can only
    // ever accept THIS agreement (db/submissions.ts acceptPaidSubmission).
    client_reference_id: submission.id,
    metadata: {
      id: id,
      isCredit: isCreditMeta,
      submission_id: submission.id,
    },
    expires_at: Math.floor(agreed.stripeSessionExpiresAt.getTime() / 1000),
    // §2: the submission id only (a UUID, no personal data); the page binds it to the session's order.
    success_url: absoluteUrl(`/success?submission=${submission.id}`),
    cancel_url: returnUrl,
  }, { idempotencyKey: `checkout:${submission.id}` });
  const attach = await attachStripeSession(submission, stripeSession.id, stripeSession.url);
  if (!attach.attached && attach.attachedSession !== stripeSession.id) {
    // Superseded between the insert and now: a newer checkout owns the order.
    // This session's URL is never handed out, and it is expired so it can
    // never be paid (F4-1 T9.2): a proposal without a session never had a
    // payable checkout, which is what lets the abandonment job release one on
    // "no session" (checkoutSettlement.ts settleStaleProposals). If the
    // expiry fails the session still lapses at Stripe in 24 h unpaid — no URL
    // reached the customer — and the failure is logged.
    try {
      await stripeClient().checkout.sessions.expire(stripeSession.id);
    } catch (error) {
      console.error(
        `Checkout for order ${id}: session ${stripeSession.id} did not attach and could not be expired:`,
        describeError(error)
      );
    }
    return { ok: false, reason: "submission-in-progress" };
  }
  if (!attach.attached) return { ok: false, reason: "submission-in-progress" };
  return { ok: true, url: stripeSession.url, submission };
}
