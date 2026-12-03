// D1 = A — rows confirmed before S1 have no accepted submission. At
// admission (or at a cancellation, which needs the same claim) record one,
// `provenance = 'legacy'`, from the current rows with `buildAgreement`: the
// same arithmetic the portal showed (fee once per basket, credit ×1.15), the
// path S1 already uses for pre-deploy Stripe sessions. The ledger then pays it,
// so there is one writer.
//
// S3 reuses the same terms twice (scripts/reconcile-legacy.ts):
//  * a line Santi APPROVED for payment after the reconciliation found no
//    payment for it (D1/D2 = A) gets its accepted legacy submission here —
//    `recordApprovedLegacySubmission` — even if `refunded` is already set,
//    because `refunded` was never evidence of payment;
//  * the reconciliation's own records (a `reconciled` submission) are built
//    from `legacyTerms` too (lib/settlement/reconcileLedger.ts).
//
// The basket is the rows of ONE Shopify return (one parcel): confirmed, not
// yet settled, and not already part of an accepted submission.
//
// NOT "use server".
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { VerifiedOrderId } from "@/lib/server/identity";
import db, { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import { getFeeTable } from "@/db/fees";
import { getProducts } from "@/db/queries";
import { orders, productsOrder } from "@/db/schema";
import type { Product } from "@/types";
import { approvalsOf, standingReconciliations, submissionOfRow, type ApprovalBasis } from "./ledger";
import { liveParcelOfRow, recordLegacyParcel } from "@/lib/parcels/legacyParcel";
import { withFrozenReturnMethod } from "@/lib/parcels/cutover";
import { isReconciled } from "@/lib/submissionStates";
import {
  approvedTerms,
  idListOf,
  legacySubmissionCtes,
  legacyTerms,
  noLineDisposition,
  noOwningSubmission,
  noStandingReconciliation,
  type LegacyDeps,
  type LegacyTerms,
} from "./legacyTerms";

export type { LegacyDeps } from "./legacyTerms";

export type SubmissionLookup = { ok: true; submissionId: string } | { ok: false; held: string };

type Order = typeof orders.$inferSelect;

const appDeps: LegacyDeps = { feeTable: getFeeTable, catalogue: getProducts as () => Promise<Product[]> };

/**
 * A line another submission holds (drizzle/0017 `submission_lines_one_holder`,
 * F4-1 T9.1): the database refused the legacy submission. Not a retry and not
 * a guess — a human decides which submission the garment belongs to.
 */
const LINE_HELD = "line-held-by-another-submission";
const isOneHolderViolation = (error: any) =>
  (error?.code ?? error?.cause?.code) === "23505" &&
  (error?.constraint ?? error?.cause?.constraint) === "submission_lines_one_holder";

/**
 * The accepted submission a row of `orderId` belongs to. A row of any other
 * order is `no-such-line` (F1 §10): the caller's credential is for the order,
 * and the row id is only a filter.
 *
 * F4-4a §5 [F4] / S1: a legacy submission is recorded ONLY with its parcel,
 * by `recordLegacyParcel` from an operator's decision. A row with no
 * submission is recorded here only when it travels in a decided legacy parcel
 * (the decision is replayed, idempotently); otherwise it is refused
 * `no-parcel-decision` — after cutover no legacy submission exists without its
 * parcel, and none is ever inferred from the order.
 */
export async function submissionForRow(orderId: VerifiedOrderId, productsorderId: number): Promise<SubmissionLookup> {
  const [owned] = await db
    .select({ id: productsOrder.id })
    .from(productsOrder)
    .where(and(eq(productsOrder.id, productsorderId), eq(productsOrder.orderId, orderId)));
  if (!owned) return { ok: false, held: "no-such-line" };
  const existing = await submissionOfRow(productsorderId);
  if (existing) return { ok: true, submissionId: existing };

  // The row's own facts first: a row that is no return, or is settled, or
  // that the reconciliation found paid / left for a human, is never put in a
  // submission — whatever parcel it travels in.
  const [row] = await db
    .select()
    .from(productsOrder)
    .where(and(eq(productsOrder.id, productsorderId), eq(productsOrder.orderId, orderId)));
  if (row.confirmed !== true || !row.return_id || !row.return_line_item_id) return { ok: false, held: "not-confirmed" };
  if (row.refunded) return { ok: false, held: "already-refunded" };
  const reconciled = await standingReconciliations([row.id]);
  if (reconciled.has(row.id)) return { ok: false, held: `reconciliation-${reconciled.get(row.id)!.state}` };

  const parcel = await liveParcelOfRow(productsorderId);
  if (!parcel?.decisionId) return { ok: false, held: "no-parcel-decision" };
  const recorded = await recordLegacyParcel(orderId, parcel.decisionId);
  if (!recorded.ok) return recorded;
  const found = await submissionOfRow(productsorderId);
  return found ? { ok: true, submissionId: found } : { ok: false, held: "legacy-not-recorded" };
}

/** One line Santi approved, with the amount HE stated (never computed). */
export type ApprovalInput = {
  productsorderId: number;
  basis: ApprovalBasis;
  amountCents: number;
  /** returned − replacement at approval time: the most it may pay. */
  capCents: number;
  approvedBy: string;
};

/** The amount rule, before anything is written (0010 enforces it again). */
export function approvalProblem(a: ApprovalInput): string | null {
  if (!Number.isInteger(a.amountCents) || a.amountCents <= 0) return `amount must be an integer > 0 (${a.amountCents})`;
  if (!Number.isInteger(a.capCents) || a.amountCents > a.capCents) {
    return `amount ${a.amountCents} exceeds returned − replacement = ${a.capCents}`;
  }
  if (!a.approvedBy.trim()) return "approved_by is required";
  return null;
}

/**
 * D1/D2 = A, and Santi's "you set each amount" (30 Oct): the lines he
 * approved, each with the amount he stated, recorded as ONE accepted legacy
 * submission whose lines pay exactly those amounts — and each approval row
 * (drizzle/0010) in the same statement. They must be confirmed lines of one
 * Shopify return and one tender, in no accepted submission and with no
 * standing reconciliation record (a `swap` approval over a done exchange
 * record excepted). `refunded` is deliberately NOT a refusal here: it is what
 * the reconciliation proved wrong.
 */
export async function recordApprovedLegacySubmission(cap: WriteCapability, approvals: ApprovalInput[]): Promise<SubmissionLookup> {
  const ids = approvals.map((a) => a.productsorderId).sort((a, b) => a - b);
  if (ids.length === 0) return { ok: false, held: "nothing-approved" };
  if (new Set(ids).size !== ids.length) return { ok: false, held: "duplicate-approval" };
  for (const a of approvals) {
    const problem = approvalProblem(a);
    if (problem) return { ok: false, held: `approval-invalid:${a.productsorderId}:${problem}` };
  }
  // Resumable (Codex #6): the same approval already recorded is the same
  // obligation — hand back its submission so admission resumes; never a
  // second approval or payment. A different one is refused.
  const prior = await approvalRowsOf(ids);
  if (prior.length > 0) return resumeApproval(approvals, prior);

  const rows = await db.select().from(productsOrder).where(sql`${productsOrder.id} IN ${idListOf(ids)}`);
  if (rows.length !== ids.length) return { ok: false, held: "no-such-line" };
  if (rows.some((r) => r.confirmed !== true || !r.return_id || !r.return_line_item_id || !r.action)) {
    return { ok: false, held: "not-confirmed" };
  }
  const orderIds = new Set(rows.map((r) => String(r.orderId)));
  if (orderIds.size !== 1) return { ok: false, held: "approved-lines-span-orders" };
  const [orderRow] = await db.select().from(orders).where(eq(orders.id, Array.from(orderIds)[0]));
  if (!orderRow) return { ok: false, held: "no-order" };
  const order = await withFrozenReturnMethod(orderRow);
  for (const id of ids) {
    if (await submissionOfRow(id)) return { ok: false, held: `already-in-submission:${id}` };
  }
  const bases = new Map(approvals.map((a) => [a.productsorderId, a.basis]));
  const reconciled = await standingReconciliations(ids, bases);
  if (reconciled.size > 0) {
    const [po, rec] = Array.from(reconciled)[0];
    return { ok: false, held: `reconciliation-${rec.state}:${po}` };
  }
  const built = await approvedTerms(rows, approvals);
  if (!built.ok) return built;

  // F4-4a [F4]: the approved lines travel in ONE decided parcel; the new
  // submission is linked to it (and gets its shipment) in the same statement.
  const parcels = new Set<string>();
  for (const id of ids) {
    const parcel = await liveParcelOfRow(id);
    if (!parcel) return { ok: false, held: `no-parcel-decision:${id}` };
    parcels.add(parcel.registrationId);
  }
  if (parcels.size !== 1) return { ok: false, held: "approved-lines-span-parcels" };
  const registrationId = Array.from(parcels)[0];
  const approvedBy = approvals[0].approvedBy;
  const decisionId = randomUUID();
  const returnId = String(rows[0].return_id);

  const submissionId = randomUUID();
  const records = approvals.map((a) => ({
    productsorder_id: a.productsorderId,
    basis: a.basis,
    amount_cents: a.amountCents,
    cap_cents: a.capCents,
    approved_by: a.approvedBy,
  }));
  // Every approved line held by a standing record, but for the swap exception.
  const stillHeld = sql`NOT EXISTS (
           SELECT 1 FROM settlement_operations o
             JOIN return_submissions rs ON rs.id = o.submission_id AND ${isReconciled(sql`rs`)}
             JOIN jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS a(productsorder_id integer, basis text)
               ON a.productsorder_id = ANY (o.members)
            WHERE o.state <> 'rejected'
              AND NOT (a.basis = 'swap' AND o.state = 'done' AND o.kind = 'exchange_order'))`;
  try {
    await writeDb(cap).transact([
      sql`SELECT id FROM productsorder WHERE id IN ${idListOf(ids)} FOR UPDATE`,
      sql`SELECT id FROM parcel_registrations WHERE id = ${registrationId} AND state = 'live' FOR UPDATE`,
      // The approval IS the human decision that links this submission to the parcel.
      sql`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
          VALUES (${decisionId}, ${order.id},
                  ${JSON.stringify({ kind: "approval", registrationId, rows: ids, returns: [returnId] })}::jsonb,
                  ${approvedBy}, ${JSON.stringify({ approvals: records })}::jsonb)`,
      sql`WITH ${legacySubmissionCtes(
        order,
        built.terms,
        "accepted",
        sql`${noOwningSubmission(ids)} AND ${stillHeld} AND ${noLineDisposition(ids)}`,
        submissionId
      )},
        link AS (
          INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
          SELECT ${registrationId}::uuid, ins.id, ${order.id}, ${returnId}, ${approvedBy}, ${decisionId}::uuid FROM ins
          RETURNING 1
        ),
        sh AS (
          INSERT INTO return_shipments (submission_id, order_id, method, registration_id)
          SELECT ins.id, ${order.id},
                 -- How the parcel travels: the legacy decision's method; a
                 -- lifecycle parcel's one lifecycle shipment's.
                 (SELECT CASE WHEN r.origin = 'legacy' THEN d.payload ->> 'method'
                              ELSE (SELECT o.method FROM return_shipments o
                                     JOIN registration_links k ON k.registration_id = o.registration_id
                                      AND k.submission_id = o.submission_id AND k.decided_by = 'lifecycle'
                                    WHERE o.registration_id = r.id) END
                    FROM parcel_registrations r LEFT JOIN parcel_decisions d ON d.id = r.decision_id
                   WHERE r.id = ${registrationId}::uuid),
                 ${registrationId}::uuid
            FROM ins
          RETURNING 1
        ),
        -- The approved submission becomes the rows' owner in the parcel (R3-7:
        -- a row no submission owned until now; never re-owned).
        own AS (
          UPDATE parcel_lines pl SET submission_id = ins.id
            FROM ins
           WHERE pl.registration_id = ${registrationId}::uuid AND pl.registration_state = 'live'
             AND pl.productsorder_id IN ${idListOf(ids)} AND pl.submission_id IS NULL
          RETURNING 1
        ),
        approvals AS (
          INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
          SELECT a.productsorder_id, ins.id, a.basis, a.amount_cents, a.cap_cents, a.approved_by
            FROM ins, jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS a(
              productsorder_id integer, basis text, amount_cents integer, cap_cents integer, approved_by text)
          RETURNING 1
        )
        SELECT (SELECT count(*) FROM ins)::int AS n, (SELECT count(*) FROM approvals)::int AS a`,
    ]);
  } catch (error) {
    if (isOneHolderViolation(error)) return { ok: false, held: LINE_HELD };
    throw error;
  }
  const recorded = await submissionOfRow(ids[0]);
  return recorded === submissionId ? { ok: true, submissionId } : { ok: false, held: "legacy-not-recorded" };
}

type ApprovalRow = {
  productsorder_id: number;
  submission_id: string;
  basis: string;
  amount_cents: number;
  cap_cents: number;
  approved_by: string;
};

async function approvalRowsOf(ids: number[]): Promise<ApprovalRow[]> {
  const result: any = await readQuery(sql`
    SELECT productsorder_id, submission_id::text AS submission_id, basis, amount_cents, cap_cents, approved_by
      FROM settlement_approvals WHERE productsorder_id IN ${idListOf(ids)}`);
  return (result?.rows ?? result ?? []).map((r: any) => ({
    productsorder_id: Number(r.productsorder_id),
    submission_id: String(r.submission_id),
    basis: String(r.basis),
    amount_cents: Number(r.amount_cents),
    cap_cents: Number(r.cap_cents),
    approved_by: String(r.approved_by),
  }));
}

/** The identical approval, already recorded with ONE submission that holds
 *  exactly these lines → that submission; anything else is refused. */
async function resumeApproval(approvals: ApprovalInput[], prior: ApprovalRow[]): Promise<SubmissionLookup> {
  const byLine = new Map(prior.map((p) => [p.productsorder_id, p]));
  for (const a of approvals) {
    const p = byLine.get(a.productsorderId);
    if (!p) return { ok: false, held: `approval-partly-recorded:${a.productsorderId}` };
    if (
      p.basis !== a.basis ||
      p.amount_cents !== a.amountCents ||
      p.cap_cents !== a.capCents ||
      p.approved_by !== a.approvedBy
    ) {
      return { ok: false, held: `approval-differs:${a.productsorderId}` };
    }
  }
  const submissions = new Set(prior.map((p) => p.submission_id));
  if (submissions.size !== 1) return { ok: false, held: "approval-spans-submissions" };
  const submissionId = Array.from(submissions)[0];
  const all = await approvalsOf(submissionId);
  if (all.size !== approvals.length) return { ok: false, held: "approval-submission-holds-other-lines" };
  return { ok: true, submissionId };
}
