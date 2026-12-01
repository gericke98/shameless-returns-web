// The submission agreement's shared types (drizzle/0006_return_submissions.sql)
// and the one cron transition that is not keyed by a submission.
//
// Everything keyed by a submission lives in lib/server/submissionScope.ts and
// takes a `VerifiedSubmission` (F1): a submission id is never enough on its own.
//
// NOT a "use server" module, for the same reason as db/opsAlerts.ts: nothing
// here may be callable from a browser.
import { sql } from "drizzle-orm";
import db, { writeDb } from "./drizzle";
import type { SystemTarget } from "@/lib/server/identity";
import { awaitingPayment } from "@/lib/submissionStates";

export type SubmissionLineInput = {
  productsorderId: number;
  shopifyLineItemId: string;
  /** Resolved before checkout: the garment the Shopify return will name. */
  fulfillmentLineItemId: string;
  newVariantId: string | null;
  reason: string | null;
  notes: string | null;
};

export type PaymentEvidence = {
  sessionId: string;
  amountTotal: number | null;
  currency: string | null;
  paymentStatus: string | null;
  paymentIntent: string | null;
};

/**
 * What a Stripe payment did to its submission. `accepted` and `duplicate`
 * carry the lifecycle generation the run must be started for (F4 R1); a
 * `duplicate` also says where the submission is now, so a redelivery can
 * (re)start a run that a crash between intent and start never started.
 */
export type PaidOutcome =
  | { kind: "accepted"; generation: number }
  | { kind: "duplicate"; state: string; generation: number }
  | { kind: "superseded"; state: string }
  | { kind: "mismatch"; detail: string }
  | { kind: "unknown-submission" };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** Expire submissions whose Stripe session can no longer be paid (24 h, plus margin). */
export async function abandonExpiredSubmissions(job: SystemTarget): Promise<string[]> {
  const result = await writeDb(job).execute(sql`
    UPDATE return_submissions SET state = 'abandoned'
     WHERE ${awaitingPayment(sql`return_submissions`)} AND created_at < now() - interval '25 hours'
    RETURNING id
  `);
  return rowsOf(result).map((r) => String(r.id));
}
