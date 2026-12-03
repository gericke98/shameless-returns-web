// Cancellation's half of submission ownership (S2 plan L2), and the two
// cancellation primitives moved out of the "use server" db/queries.ts — where
// every export was a public endpoint — into a plain server module.
//
// The submission row is the single serialization point between settlement and
// a customer's cancellation. Cancellation takes it with ONE conditional
// UPDATE, before its first external effect (the Amphora cancel), and only when
// settlement has admitted nothing. While cancellation holds it, settlement can
// never admit it; a crash mid-cancel leaves it held, and the recovery cron
// alerts on it after an hour.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { OwnedPayment } from "@/lib/server/refundPayment";
import { SHOPIFY_API_VERSION } from "@/lib/settlement/shopify";
import { shopifyEnv } from "@/lib/server/serviceEnv";
import type { VerifiedSubmission } from "@/lib/server/identity";
import { claimForCancellation, type CancellationClaimOutcome } from "@/lib/server/submissionScope";
import { describeErrorWithStack } from "@/lib/describeError";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** One submission a cancellation reverses, with the identities it reverses by. */
export type CancellationMember = {
  /** Bound to the order being cancelled (F1): its statements carry both ids. */
  submission: VerifiedSubmission;
  /** The Shopify return this submission's lines are on — exactly one. */
  returnId: string;
  /** R6/Q1: what to refund — the payment the submission owns, or nothing when it was free. */
  payment: { kind: "none" } | { kind: "payment"; payment: OwnedPayment };
};

export type CancellationClaim =
  | { ok: true; member: CancellationMember }
  | { ok: false; reason: "already-settled" | "no-return" | "in-transit" }
  /** Membership or a payment could not be established: refused BEFORE any
   *  external effect, for a human (finding 3). */
  | { ok: false; reason: "needs-support"; detail: string };

/**
 * What the customer is told when the claim decided against them. Each is a
 * `CancelBlockedReason` the portal already explains; a submission another
 * cancellation took is no return left to cancel here.
 */
const CLAIM_REFUSAL: Record<
  Exclude<CancellationClaimOutcome, "claimed">,
  "in-transit" | "already-settled" | "no-return" | "needs-support"
> = {
  "in-transit": "in-transit",
  // F4-4a S3/R3-9: a shared legacy parcel is cancelled whole, by an operator
  // (`registration-ops cancel`); the customer cannot cancel part of it.
  "shared-parcel": "needs-support",
  // Q1: one payment, several live submissions — refunding it is a human's call.
  "shared-payment": "needs-support",
  settled: "already-settled",
  // An operator is deciding it (a settlement hold): to the customer, it is
  // already being processed.
  held: "already-settled",
  cancelled: "no-return",
};

type PaymentFacts = { id: string; paymentProvenance: string | null; paymentId: string | null; paymentIntent: string | null };

/** The submission's own return(s) and payment, from the database. */
async function memberOf(sub: VerifiedSubmission): Promise<(PaymentFacts & { returnIds: string[] }) | null> {
  const [r] = rowsOf(
    await readQuery(sql`
      SELECT s.id, s.payment_provenance, s.payment_id, pay.stripe_payment_intent,
             COALESCE(array_agg(DISTINCT p.return_id) FILTER (WHERE p.return_id IS NOT NULL), '{}') AS return_ids
        FROM return_submissions s
        LEFT JOIN order_payments pay ON pay.id = s.payment_id AND pay.order_id = s.order_id
        LEFT JOIN submission_lines sl ON sl.submission_id = s.id
        LEFT JOIN productsorder p
          ON p.id = sl.productsorder_id AND p.return_line_item_id = sl.return_line_item_id
       WHERE s.id = ${sub.id} AND s.order_id = ${sub.orderId}
       GROUP BY s.id, pay.stripe_payment_intent
    `)
  );
  if (!r) return null;
  return {
    ...paymentFactsOf(r),
    returnIds: (Array.isArray(r.return_ids) ? r.return_ids : []).map(String),
  };
}

/** The payment columns as `cancellationPayment` reads them (both planners select the same three). */
export const paymentFactsOf = (r: any): PaymentFacts => ({
  id: String(r.id),
  paymentProvenance: r.payment_provenance ? String(r.payment_provenance) : null,
  paymentId: r.payment_id ? String(r.payment_id) : null,
  paymentIntent: r.stripe_payment_intent ? String(r.stripe_payment_intent) : null,
});

/**
 * What a cancelled submission's refund is — ONE rule for the customer's
 * cancel and the registration command (R6): the `order_payments` row it owns
 * (`payment_id`, written by the paid acceptance or bound at cutover from
 * evidence), or nothing when its provenance says it was free. Anything else —
 * a legacy submission nobody has bound yet — is a human's, never resolved
 * from the order.
 */
export function cancellationPayment(
  m: PaymentFacts
): { ok: true; payment: CancellationMember["payment"] } | { ok: false; detail: string } {
  if (m.paymentId) {
    if (!m.paymentIntent) return { ok: false, detail: `submission ${m.id}: payment ${m.paymentId} is not this order's` };
    return { ok: true, payment: { kind: "payment", payment: { id: m.paymentId, paymentIntent: m.paymentIntent } } };
  }
  if (m.paymentProvenance === "free") return { ok: true, payment: { kind: "none" } };
  return { ok: false, detail: `submission ${m.id} has no payment binding (paid or free is not on record)` };
}

/**
 * Take the ONE submission the customer named (R3) for cancellation, with its
 * own Shopify return and payment. A submission whose parcel or payment is
 * shared with another live submission is refused for a human (the claim
 * decides both under its lock). Nothing external has happened when this
 * refuses.
 */
export async function claimSubmissionForCancellation(sub: VerifiedSubmission): Promise<CancellationClaim> {
  const m = await memberOf(sub);
  if (!m) return { ok: false, reason: "no-return" };
  if (m.returnIds.length !== 1) {
    return { ok: false, reason: "needs-support", detail: `submission ${m.id} is on ${m.returnIds.length} Shopify returns` };
  }
  const payment = cancellationPayment(m);
  if (!payment.ok) return { ok: false, reason: "needs-support", detail: payment.detail };

  const outcome = await claimForCancellation(sub);
  if (outcome === "claimed") return { ok: true, member: { submission: sub, returnId: m.returnIds[0], payment: payment.payment } };
  if (outcome === "shared-parcel") {
    return {
      ok: false,
      reason: "needs-support",
      detail: `submission ${sub.id} travels in a parcel with other live submissions: only the whole parcel is cancelled, by registration-ops cancel`,
    };
  }
  if (outcome === "shared-payment") {
    return {
      ok: false,
      reason: "needs-support",
      detail: `submission ${sub.id} shares its payment with another live submission: refund it by hand`,
    };
  }
  return { ok: false, reason: CLAIM_REFUSAL[outcome] as "already-settled" | "no-return" | "in-transit" };
}

const RETURN_CANCEL = `
  mutation CancelReturn($id: ID!) {
    returnCancel(id: $id) {
      return { id status }
      userErrors { field message }
    }
  }`;

/**
 * Cancel a Shopify return. Reports failure rather than throwing: its only
 * caller has already cancelled the Amphora return and cannot undo that, so it
 * must carry on and alert a human instead of dying mid-chain.
 */
export async function cancelShopifyReturn(
  returnId: string
): Promise<{ success: boolean; errors?: unknown }> {
  try {
    const { adminToken, shopUrl } = shopifyEnv();
    const response = await fetch(`${shopUrl}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "X-Shopify-Access-Token": adminToken, "Content-Type": "application/json" },
      body: JSON.stringify({ query: RETURN_CANCEL, variables: { id: returnId } }),
    });
    const data = await response.json();
    const userErrors = data?.data?.returnCancel?.userErrors ?? [];
    if (data.errors || userErrors.length > 0) {
      console.error("Error cancelling return:", data.errors || userErrors);
      return { success: false, errors: data.errors || userErrors };
    }
    return { success: true };
  } catch (error) {
    console.error("Fetch error cancelling return:", describeErrorWithStack(error));
    return { success: false, errors: error };
  }
}
