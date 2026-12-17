// D1 = A — rows confirmed before S1 have no accepted submission. Until D4
// they got one at admission, from terms computed then. D4 = A (Santi, 15 Dec
// 2026; plan 2026-12-15 rev 4, W1): NOTHING is admitted without evidence or
// terms an operator approved. A legacy row no accepted submission owns is
// held `legacy-unapproved` by every caller (settleRow, auto-approve,
// cancellation), and admission never computes, reads Shopify for, or writes
// its terms.
//
// The only ways a legacy row gets a submission are explicit (S3,
// scripts/reconcile-legacy.ts):
//  * a line Santi APPROVED for payment, with the amount he stated (D1/D2 =
//    A), gets its accepted legacy submission here —
//    `recordApprovedLegacySubmission` — even if `refunded` is already set,
//    because `refunded` was never evidence of payment;
//  * the reconciliation's own records (a `reconciled` submission, from its
//    evidence: lib/settlement/reconcileLedger.ts).
//
// The basket is the rows of ONE Shopify return (one parcel): confirmed, not
// yet settled, and not already part of an accepted submission.
//
// NOT "use server".
import { randomUUID } from "node:crypto";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { VerifiedOrderId } from "@/lib/server/identity";
import db, { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import { readFeeTable } from "@/db/fees";
import { readVariantFacts } from "@/db/queries";
import { orders, productsOrder } from "@/db/schema";
import { approvalsOf, standingReconciliations, submissionOfRow, type ApprovalBasis } from "./ledger";
import {
  approvedTerms,
  idListOf,
  legacySubmissionCtes,
  noAcceptedSubmission,
  type ApprovedLegacyTerms,
  type LegacyDeps,
} from "./legacyTerms";

export type { LegacyDeps } from "./legacyTerms";

export type SubmissionLookup = { ok: true; submissionId: string } | { ok: false; held: string };

type Order = typeof orders.$inferSelect;

/**
 * The reads a script outside Next values a legacy basket with — the census,
 * the reference fee — with NO cache in between (plan 2026-12-14, D2; review
 * F4): `getFeeTable` is Next's `unstable_cache`, and a miss WRITES the shared
 * cache, so a read-only run reads `readFeeTable` directly. `readVariantFacts`
 * is not cached. Admission itself reads neither (D4 = A).
 */
export const uncachedLegacyDeps: LegacyDeps = { feeTable: readFeeTable, variantFacts: readVariantFacts };

/** The D4 refusal (plan rev 4, W1): a legacy basket with no approved terms and no evidence. */
export const LEGACY_UNAPPROVED = "legacy-unapproved";

/**
 * The accepted submission a row of `orderId` belongs to. A row of any other
 * order is `no-such-line` (F1 §10): the caller's credential is for the order,
 * and the row id is only a filter.
 *
 * Read-only (D4 = A): a row no accepted submission owns gets admission's
 * DB-only holds (`legacyRefusalOf`) and is otherwise `legacy-unapproved`.
 * Nothing is valued, no Shopify or fee table is read, nothing is written.
 */
export async function submissionForRow(orderId: VerifiedOrderId, productsorderId: number): Promise<SubmissionLookup> {
  const [owned] = await db
    .select({ id: productsOrder.id })
    .from(productsOrder)
    .where(and(eq(productsOrder.id, productsorderId), eq(productsOrder.orderId, orderId)));
  if (!owned) return { ok: false, held: "no-such-line" };
  const existing = await submissionOfRow(productsorderId);
  if (existing) return { ok: true, submissionId: existing };
  return { ok: false, held: (await legacyRefusalOf(orderId, productsorderId)).held };
}

type Row = typeof productsOrder.$inferSelect;

/** Admission's basket for one row, or the hold admission gives it. */
export type AdmissionBasket = { ok: true; order: Order; basket: Row[]; all: Row[] } | { ok: false; held: string };

/**
 * Admission's population and grouping for one row of `orderId`, read-only:
 * the row must be confirmed on a Shopify return line and not refunded, and
 * its basket is that Shopify return's confirmed, unsettled rows that are in
 * no accepted submission and no standing reconciliation record (S3). `all` is
 * every row of the order. Shared by admission's D4 refusal
 * (`legacyRefusalOf`) and the D4 census (lib/settlement/legacyCensus.ts), so
 * both see the same baskets and the same holds.
 */
export async function admissionBasketOf(orderId: string, productsorderId: number): Promise<AdmissionBasket> {
  const [row] = await db
    .select()
    .from(productsOrder)
    .where(and(eq(productsOrder.id, productsorderId), eq(productsOrder.orderId, orderId)));
  if (!row) return { ok: false, held: "no-such-line" };
  if (row.confirmed !== true || !row.return_id || !row.return_line_item_id) {
    return { ok: false, held: "not-confirmed" };
  }
  if (row.refunded) return { ok: false, held: "already-refunded" };
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) return { ok: false, held: "no-order" };

  const all = await db.select().from(productsOrder).where(eq(productsOrder.orderId, order.id));
  // The parcel: this row's Shopify return, unsettled, not yet in a submission.
  const candidates = all.filter(
    (r) => r.confirmed === true && r.return_id === row.return_id && !r.refunded && r.action && r.return_line_item_id
  );
  // S3: a row the reconciliation found paid, or left for a human, is never
  // put in a submission that would pay it.
  const reconciled = await standingReconciliations(candidates.map((r) => r.id));
  if (reconciled.has(row.id)) return { ok: false, held: `reconciliation-${reconciled.get(row.id)!.state}` };
  const basket: typeof candidates = [];
  for (const r of candidates) {
    if (!reconciled.has(r.id) && !(await submissionOfRow(r.id))) basket.push(r);
  }
  if (!basket.some((r) => r.id === row.id)) return { ok: false, held: "not-in-basket" };
  return { ok: true, order, basket, all };
}

/**
 * What admission decides for a row of `orderId` that no accepted submission
 * owns (D4 = A), from the database alone: admission's basket holds in their
 * order (`admissionBasketOf`), else `legacy-unapproved` for the whole basket.
 * `basket` is that basket's row ids (ascending) when it was found, so a
 * preview names exactly the rows the refusal is about. Shared by
 * `submissionForRow` (settleRow, auto-approve, cancellation) and admission's
 * preview (lib/settlement/admission.ts), so they cannot drift.
 */
export async function legacyRefusalOf(
  orderId: string,
  productsorderId: number
): Promise<{ held: string; basket: number[] | null }> {
  const found = await admissionBasketOf(orderId, productsorderId);
  if (!found.ok) return { held: found.held, basket: null };
  return { held: LEGACY_UNAPPROVED, basket: found.basket.map((r) => r.id).sort((a, b) => a - b) };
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
  const [order] = await db.select().from(orders).where(eq(orders.id, Array.from(orderIds)[0]));
  if (!order) return { ok: false, held: "no-order" };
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
             JOIN return_submissions rs ON rs.id = o.submission_id AND rs.state = 'reconciled'
             JOIN jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS a(productsorder_id integer, basis text)
               ON a.productsorder_id = ANY (o.members)
            WHERE o.state <> 'rejected'
              AND NOT (a.basis = 'swap' AND o.state = 'done' AND o.kind = 'exchange_order'))`;
  const { submissionId } = await recordLegacyAcceptance(cap, {
    order,
    terms: built.terms,
    locks: [sql`SELECT id FROM productsorder WHERE id IN ${idListOf(ids)} FOR UPDATE`],
    guard: sql`${noAcceptedSubmission(ids)} AND ${stillHeld}`,
    audit: sql`
      approvals AS (
        INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
        SELECT a.productsorder_id, ins.id, a.basis, a.amount_cents, a.cap_cents, a.approved_by
          FROM ins, jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS a(
            productsorder_id integer, basis text, amount_cents integer, cap_cents integer, approved_by text)
        RETURNING 1
      )`,
    select: sql`SELECT (SELECT count(*) FROM ins)::int AS n, (SELECT count(*) FROM approvals)::int AS a`,
  });
  const recorded = await submissionOfRow(ids[0]);
  return recorded === submissionId ? { ok: true, submissionId } : { ok: false, held: "legacy-not-recorded" };
}

/**
 * The one writer of an ACCEPTED legacy submission (plan rev 4.2 W4, "one
 * shared core"): the caller's locks, then ONE statement — the submission and
 * its lines (`legacySubmissionCtes`, approved terms only, inserted only when
 * `guard` holds) + the caller's audit CTE(s) + the caller's final SELECT —
 * all in one non-interactive transaction (`writeDb(cap).transact`). Shared
 * by Santi's money approvals (`recordApprovedLegacySubmission`,
 * settlement_approvals) and W4's stated terms
 * (lib/settlement/legacyTermsApproval.ts, legacy_terms_approvals). Returns
 * the id the submission WOULD carry and the final SELECT's row: the caller
 * proves it was written (`submissionOfRow`, or its own counts).
 */
export async function recordLegacyAcceptance(
  cap: WriteCapability,
  input: { order: Order; terms: ApprovedLegacyTerms; locks: SQL[]; guard: SQL; audit: SQL; select: SQL }
): Promise<{ submissionId: string; result: Record<string, unknown> | null }> {
  const submissionId = randomUUID();
  const results = await writeDb(cap).transact([
    ...input.locks,
    sql`WITH ${legacySubmissionCtes(input.order, input.terms, "accepted", input.guard, submissionId)},
      ${input.audit}
      ${input.select}`,
  ]);
  return { submissionId, result: results.at(-1)?.[0] ?? null };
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
