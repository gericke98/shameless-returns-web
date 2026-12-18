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
import { claimForCancellationWithPayments, type CancellationClaimOutcome } from "@/lib/server/submissionScope";
import { describeErrorWithStack } from "@/lib/describeError";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** One submission a cancellation reverses, with the identities it reverses by. */
export type CancellationMember = {
  /** Bound to the order being cancelled (F1): its statements carry both ids. */
  submission: VerifiedSubmission;
  /** The Shopify return this submission's lines are on — exactly one. */
  returnId: string;
  /**
   * R2-2/R3-1: EVERY payment that funds the submission (`submission_payments`:
   * its original and any method change's), frozen by the claim under its
   * lock. Empty when it was free. Each is refunded once, by its own id.
   */
  payments: OwnedPayment[];
};

/** What one planned refund of a registration cancel names (its plan; cm R3-2: recorded as a payment_refunds obligation). */
export type RefundTarget = { kind: "none" } | { kind: "payment"; payment: OwnedPayment };

export type CancellationClaim =
  /** K1: `commandId` — the durable `customer-cancel` command that owns the hold and the conditional refunds. */
  | { ok: true; member: CancellationMember; commandId: string }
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
  // R3-1: paid or free is not on record — a human binds it first.
  "unbound-payment": "needs-support",
  settled: "already-settled",
  // An operator is deciding it (a settlement hold): to the customer, it is
  // already being processed.
  held: "already-settled",
  cancelled: "no-return",
};

/** The submission's own Shopify return(s), from the database. */
async function memberOf(sub: VerifiedSubmission): Promise<{ id: string; returnIds: string[]; termsApproved: boolean } | null> {
  const [r] = rowsOf(
    await readQuery(sql`
      SELECT s.id,
             COALESCE(array_agg(DISTINCT p.return_id) FILTER (WHERE p.return_id IS NOT NULL), '{}') AS return_ids,
             EXISTS (SELECT 1 FROM legacy_terms_approvals t WHERE t.submission_id = s.id) AS terms_approved
        FROM return_submissions s
        LEFT JOIN submission_lines sl ON sl.submission_id = s.id
        LEFT JOIN productsorder p
          ON p.id = sl.productsorder_id AND p.return_line_item_id = sl.return_line_item_id
       WHERE s.id = ${sub.id} AND s.order_id = ${sub.orderId}
       GROUP BY s.id
    `)
  );
  if (!r) return null;
  return {
    id: String(r.id),
    returnIds: (Array.isArray(r.return_ids) ? r.return_ids : []).map(String),
    termsApproved: r.terms_approved === true || r.terms_approved === "t",
  };
}

const NEEDS_SUPPORT_DETAIL: Partial<Record<CancellationClaimOutcome, (id: string) => string>> = {
  "shared-parcel": (id) =>
    `submission ${id} travels in a parcel with other live submissions: only the whole parcel is cancelled, by registration-ops cancel`,
  "shared-payment": (id) => `submission ${id} shares its payment with another live submission: refund it by hand`,
  "unbound-payment": (id) => `submission ${id} has no payment binding (paid or free is not on record)`,
};

/**
 * Take the ONE submission the customer named (R3) for cancellation, with its
 * own Shopify return and — read under the claim's lock — every payment that
 * funds it. A submission whose parcel or payment is shared with another live
 * submission, or whose payment is not on record, is refused for a human (the
 * claim decides all three under its lock). Nothing external has happened
 * when this refuses.
 */
export async function claimSubmissionForCancellation(sub: VerifiedSubmission): Promise<CancellationClaim> {
  const m = await memberOf(sub);
  if (!m) return { ok: false, reason: "no-return" };
  // S2 = A (Santi, 17 Dec 2026; #63 plan rev 4.6, F4 merge Rev 6 R6-2): an
  // operator approved this submission's terms (W4, legacy_terms_approvals),
  // so a customer never cancels it here — an operator does. Explicit data,
  // written with the submission; refused before any claim or external effect.
  if (m.termsApproved) {
    return { ok: false, reason: "needs-support", detail: `submission ${m.id} carries operator-approved terms: an operator cancels it` };
  }
  if (m.returnIds.length !== 1) {
    return { ok: false, reason: "needs-support", detail: `submission ${m.id} is on ${m.returnIds.length} Shopify returns` };
  }
  const { outcome, payments, commandId } = await claimForCancellationWithPayments(sub);
  if (outcome === "claimed") {
    if (!commandId) throw new Error(`submission ${sub.id} claimed without its cancel command`);
    return { ok: true, member: { submission: sub, returnId: m.returnIds[0], payments }, commandId };
  }
  const detail = NEEDS_SUPPORT_DETAIL[outcome];
  if (detail) return { ok: false, reason: "needs-support", detail: detail(sub.id) };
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
