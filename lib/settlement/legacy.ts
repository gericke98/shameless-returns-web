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
import db, { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import { readFeeTable } from "@/db/fees";
import { readVariantFacts } from "@/db/queries";
import { orders, productsOrder } from "@/db/schema";
import { approvalsOf, ownerOfRow, standingReconciliations, submissionOfRow, type ApprovalBasis } from "./ledger";
import { isReconciled } from "@/lib/submissionStates";
import {
  approvedTerms,
  idListOf,
  legacySubmissionCtes,
  noLineDisposition,
  noOwningSubmission,
  type ApprovedLegacyTerms,
  type LegacyDeps,
  type LegacyOrder,
} from "./legacyTerms";
import { liveParcelOfRow } from "@/lib/parcels/legacyParcel";
import { censusReadLock, orderLock, rowHolders, rowLocks, withFrozenMembers } from "@/lib/parcels/locks";
import { withFrozenReturnMethod } from "@/lib/parcels/frozenReturnMethod";
import { holdStartStatement } from "@/lib/stockHolds/start";
import { noSkuAlert, replacementsOf } from "@/lib/stockHolds/replacements";
import { noteQueued, opsAlertStatement } from "@/lib/server/opsAlertOutbox";

export type { LegacyDeps } from "./legacyTerms";

export type SubmissionLookup = { ok: true; submissionId: string } | { ok: false; held: string };

type Order = LegacyOrder;

/**
 * A line another submission holds (drizzle/0017 `submission_lines_one_holder`,
 * F4-1 T9.1), or a row already in another live parcel (0018
 * `parcel_lines_one_live_parcel`): the database refused the acceptance. Not a
 * retry and not a guess — a human decides. Only these NAMED constraints are a
 * refusal (Rev 5 R5-2a); any other violation is a defect and throws.
 */
function namedRefusal(error: any): string | null {
  // Rev 7 B3: a guard re-checked under the locks refused (assert_true, RG001).
  const pg = error?.cause?.code ? error.cause : error;
  if (pg?.code === "RG001") return String(pg.message);
  const code = error?.code ?? error?.cause?.code;
  const constraint = error?.constraint ?? error?.cause?.constraint;
  if (code === "23505" && constraint === "submission_lines_one_holder") return "line-held-by-another-submission";
  if (code === "23505" && constraint === "parcel_lines_one_live_parcel") return "row-in-another-live-parcel";
  return null;
}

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

type Row = typeof productsOrder.$inferSelect;

/** Admission's basket for one row, or the hold admission gives it. */
export type AdmissionBasket = { ok: true; order: Order; basket: Row[]; all: Row[] } | { ok: false; held: string };

/**
 * Admission's population and grouping for one row of `orderId`, read-only:
 * the row must be confirmed on a Shopify return line and not refunded, and
 * its basket is that Shopify return's confirmed, unsettled rows that no
 * submission owns (R2 OWN, `ownerOfRow`) and no standing reconciliation record
 * covers (S3). `all` is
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
  const [orderRow] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!orderRow) return { ok: false, held: "no-order" };
  // F4 §9: a legacy order's lane is the frozen one (lib/parcels/frozenReturnMethod.ts).
  const order = await withFrozenReturnMethod(orderRow);

  const all = await db.select().from(productsOrder).where(eq(productsOrder.orderId, order.id));
  // F4-4a R3-3: a row a person disposed (line_dispositions) is never admitted.
  const disposed = await disposedRows(all.map((r) => r.id));
  if (disposed.has(row.id)) return { ok: false, held: `disposed:${disposed.get(row.id)}` };
  // The parcel: this row's Shopify return, unsettled, not yet in a submission.
  const candidates = all.filter(
    (r) =>
      r.confirmed === true && r.return_id === row.return_id && !r.refunded && r.action && r.return_line_item_id &&
      !disposed.has(r.id)
  );
  // S3: a row the reconciliation found paid, or left for a human, is never
  // put in a submission that would pay it.
  const reconciled = await standingReconciliations(candidates.map((r) => r.id));
  if (reconciled.has(row.id)) return { ok: false, held: `reconciliation-${reconciled.get(row.id)!.state}` };
  const basket: typeof candidates = [];
  for (const r of candidates) {
    // Rev 7.1 change 7: a row any submission OWNS (R2 OWN) is in no legacy basket.
    if (!reconciled.has(r.id) && !(await ownerOfRow(r.id))) basket.push(r);
  }
  if (!basket.some((r) => r.id === row.id)) return { ok: false, held: "not-in-basket" };
  return { ok: true, order, basket, all };
}

async function disposedRows(ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const result: any = await readQuery(
    sql`SELECT productsorder_id, disposition FROM line_dispositions WHERE productsorder_id IN ${idListOf(ids)}`
  );
  return new Map((result?.rows ?? result ?? []).map((r: any) => [Number(r.productsorder_id), String(r.disposition)]));
}

/** Settled before the ledger (`refunded`), or by a `done` operation. */
async function settledRows(ids: number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const result: any = await readQuery(sql`
    SELECT p.id FROM productsorder p
     WHERE p.id IN ${idListOf(ids)}
       AND (p.refunded IS TRUE
            OR EXISTS (SELECT 1 FROM settlement_operations o WHERE o.state = 'done' AND p.id = ANY (o.members)))`);
  return new Set((result?.rows ?? result ?? []).map((r: any) => Number(r.id)));
}

/**
 * What admission decides for a row of `orderId` that no accepted submission
 * owns (D4 = A), from the database alone: admission's basket holds in their
 * order (`admissionBasketOf`), else `legacy-unapproved` for the whole basket.
 * `basket` is that basket's row ids (ascending) when it was found, so a
 * census names exactly the rows the refusal is about. Shared by the D4 census
 * (lib/settlement/legacyCensus.ts). Under F4 such a row, once its parcel is
 * recorded, is AWAITING TERMS (Rev 6 R6-1): F4 admits only persisted
 * submissions, and under D1 = B (Rev 7 B1) a person disposes it.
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
  /**
   * Rev 7 B4: the published residual census run the approval was reviewed on
   * (null: an R1-population approval, made with no census).
   */
  censusRunId?: string | null;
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
    if (await ownerOfRow(id)) return { ok: false, held: `already-in-submission:${id}` };
  }
  // Rev 6 R6-1 (#63 rev 4.2) / Rev 7 B1: a money approval is for a line the
  // reconciliation found SETTLED. An unsettled row has no terms writer under
  // D1 = B: its instrument is a line disposition (`registration-ops dispose`).
  const settled = await settledRows(ids);
  for (const id of ids) {
    if (!settled.has(id)) return { ok: false, held: `unsettled-row:${id}` };
  }
  const bases = new Map(approvals.map((a) => [a.productsorderId, a.basis]));
  const reconciled = await standingReconciliations(ids, bases);
  if (reconciled.size > 0) {
    const [po, rec] = Array.from(reconciled)[0];
    return { ok: false, held: `reconciliation-${rec.state}:${po}` };
  }
  const built = await approvedTerms(rows, approvals);
  if (!built.ok) return built;

  const records: ApprovalRecord[] = approvals.map((a) => ({
    productsorder_id: a.productsorderId,
    basis: a.basis,
    amount_cents: a.amountCents,
    cap_cents: a.capCents,
    approved_by: a.approvedBy,
    census_run_id: a.censusRunId ?? null,
  }));
  return acceptApproved(cap, { order, terms: built.terms, records, approvedBy: approvals[0].approvedBy });
}

type ApprovalRecord = {
  productsorder_id: number;
  basis: ApprovalBasis;
  amount_cents: number;
  cap_cents: number;
  approved_by: string;
  census_run_id: string | null;
};

/**
 * The one writer of an ACCEPTED legacy submission (F4 merge Rev 6 R6-2,
 * parcel-linked; Rev 7.1 change 7: module-private — its only entry is
 * `recordApprovedLegacySubmission`, and its locks, guards and audit are built
 * here, never passed in). W4's writer is retired (Rev 7 Q2 = A).
 *
 * The rows must travel in exactly ONE live parcel (a recorded parcel
 * decision, lib/parcels/legacyParcel.ts): the approval is the human decision
 * that links the new submission to it.
 *
 * Rev 7 B3 (Codex r2 B3): F4's real lock protocol, in ONE non-interactive
 * transaction — the order row (the common first lock, Rev 7.1 change 4),
 * then `withFrozenMembers` + `rowLocks`: frozen holders → their submissions →
 * shipments → the registrations (the rows' live parcel) → the productsorder
 * rows → the membership assertion. Under those locks every fact the approval
 * was made on is re-checked as its own assertion (RG001, typed): the parcel
 * is still live and still holds exactly these rows unowned; each row is the
 * one approved (order, return, return line, quantity, confirmed) and settled;
 * no submission owns it, no line disposition and no standing reconciliation
 * covers it. Then the approval's `parcel_decisions` row and ONE statement —
 * the submission and its lines, its link, its shipment, the rows' parcel
 * lines owned and the `settlement_approvals` rows — whose final SELECT
 * asserts every dependent CTE wrote exactly what it must (no `count = 0 OR`
 * escape: a guard that fails raised before it). Then the stock holds of its
 * exchange lines (R2-1) and, in the same transaction, the no-SKU alert. The
 * acceptance writes no payment: an approved residual's payment is bound by
 * the runbook's `residual-payments` step (A6b = B; postcondition j).
 */
async function acceptApproved(
  cap: WriteCapability,
  approved: { order: Order; terms: ApprovedLegacyTerms; records: ApprovalRecord[]; approvedBy: string }
): Promise<{ ok: true; submissionId: string } | { ok: false; held: string }> {
  const { records, order, terms } = approved;
  const ids = terms.lines.map((l) => l.productsorder_id).sort((a, b) => a - b);
  if (ids.length === 0) return { ok: false, held: "empty-basket" };
  const recordIds = records.map((r) => r.productsorder_id).sort((a, b) => a - b);
  if (JSON.stringify(recordIds) !== JSON.stringify(ids)) return { ok: false, held: "approval-terms-mismatch" };
  const parcels = new Set<string>();
  for (const id of ids) {
    const parcel = await liveParcelOfRow(id);
    if (!parcel) return { ok: false, held: `no-parcel-decision:${id}` };
    parcels.add(parcel.registrationId);
  }
  if (parcels.size !== 1) return { ok: false, held: "approved-lines-span-parcels" };
  const registrationId = Array.from(parcels)[0];
  const [row] = await db.select({ returnId: productsOrder.return_id }).from(productsOrder).where(eq(productsOrder.id, ids[0]));
  const returnId = String(row?.returnId ?? "");
  const skus = await replacementsOf(
    terms.lines.map((l) => ({ productsorderId: l.productsorder_id, action: l.action, newVariantId: l.new_variant_id }))
  );
  if (!skus.ok) return { ok: false, held: `replacement-skus-unreadable:${skus.error}` };
  const { replacements, noSku } = skus;
  const submissionId = randomUUID();
  const decisionId = randomUUID();
  const approvedLines = JSON.stringify(
    terms.lines.map((l) => ({ productsorder_id: l.productsorder_id, return_line_item_id: l.return_line_item_id, quantity: l.quantity }))
  );
  const recordsJson = JSON.stringify(records);
  const n = ids.length;
  // Every approved line held by a standing record, but for the swap exception.
  const stillHeld = sql`NOT EXISTS (
           SELECT 1 FROM settlement_operations o
             JOIN return_submissions rs ON rs.id = o.submission_id AND ${isReconciled(sql`rs`)}
             JOIN jsonb_to_recordset(${recordsJson}::jsonb) AS a(productsorder_id integer, basis text)
               ON a.productsorder_id = ANY (o.members)
            WHERE o.state <> 'rejected'
              AND NOT (a.basis = 'swap' AND o.state = 'done' AND o.kind = 'exchange_order'))`;
  const refusal = (name: string) => `${name}:${ids.join(",")}`;
  const revalidate: SQL[] = [
    sql`SELECT assert_true(
          EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.id = ${registrationId} AND r.order_id = ${order.id} AND r.state = 'live')
          AND (SELECT count(*) FROM parcel_lines pl
                WHERE pl.registration_id = ${registrationId}::uuid AND pl.registration_state = 'live'
                  AND pl.productsorder_id IN ${idListOf(ids)} AND pl.submission_id IS NULL) = ${n},
          ${refusal(`parcel-changed:${registrationId}`)})`,
    sql`SELECT assert_true((SELECT count(*) FROM productsorder p
                             JOIN jsonb_to_recordset(${approvedLines}::jsonb) AS l(productsorder_id integer, return_line_item_id text, quantity integer)
                               ON l.productsorder_id = p.id
                            WHERE p.order_id = ${order.id} AND p.return_id = ${returnId} AND p.confirmed = true
                              AND p.return_line_item_id = l.return_line_item_id AND p.quantity = l.quantity) = ${n},
                           ${refusal("row-changed")})`,
    sql`SELECT assert_true((SELECT count(*) FROM productsorder p
                            WHERE p.id IN ${idListOf(ids)}
                              AND (p.refunded IS TRUE
                                   OR EXISTS (SELECT 1 FROM settlement_operations o WHERE o.state = 'done' AND p.id = ANY (o.members)))) = ${n},
                           ${refusal("unsettled-row")})`,
    sql`SELECT assert_true(${noOwningSubmission(ids)}, ${refusal("already-in-submission")})`,
    sql`SELECT assert_true(${noLineDisposition(ids)}, ${refusal("row-disposed")})`,
    sql`SELECT assert_true(${stillHeld}, ${refusal("reconciliation-standing")})`,
    // Rev 7 B4 + review P1-2: an approval reviewed on a census run is made on
    // the PUBLISHED run, whose row for it still admits exactly this basis and
    // cap, AND whose persisted facts (residual_row_facts: the row, its basket's
    // members, every processing and effect record) are the row's NOW, under
    // these locks — the full comparison happens here, not before the lock.
    sql`SELECT assert_true(NOT EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${recordsJson}::jsonb) AS a(productsorder_id integer, basis text, cap_cents integer, census_run_id uuid)
           WHERE a.census_run_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM residual_census c JOIN residual_census_runs r ON r.id = c.run_id AND r.state = 'published'
                              WHERE c.run_id = a.census_run_id AND c.productsorder_id = a.productsorder_id
                                AND c.admits AND c.basis = a.basis AND c.cap_cents = a.cap_cents
                                AND c.persisted_facts = residual_row_facts(a.productsorder_id))),
          ${refusal("census-changed")})`,
  ];
  const accept = sql`WITH ${legacySubmissionCtes(order, terms, "accepted", sql`true`, submissionId)},
        link AS (
          INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
          SELECT ${registrationId}::uuid, ins.id, ${order.id}, ${returnId}, ${approved.approvedBy}, ${decisionId}::uuid FROM ins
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
        -- The accepted submission becomes the rows' owner in the parcel (R3-7:
        -- a row no submission owned until now; never re-owned).
        own AS (
          UPDATE parcel_lines pl SET submission_id = ins.id
            FROM ins
           WHERE pl.registration_id = ${registrationId}::uuid AND pl.registration_state = 'live'
             AND pl.productsorder_id IN ${idListOf(ids)} AND pl.submission_id IS NULL
          RETURNING 1
        ),
        approvals AS (
          INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by, census_run_id)
          SELECT a.productsorder_id, ins.id, a.basis, a.amount_cents, a.cap_cents, a.approved_by, a.census_run_id
            FROM ins, jsonb_to_recordset(${recordsJson}::jsonb) AS a(
              productsorder_id integer, basis text, amount_cents integer, cap_cents integer, approved_by text, census_run_id uuid)
          RETURNING 1
        )
      -- B3: every dependent write happened exactly — asserted from RETURNING.
      SELECT assert_true(
               (SELECT count(*) FROM ins) = 1 AND (SELECT count(*) FROM lines) = ${n}
               AND (SELECT count(*) FROM link) = 1 AND (SELECT count(*) FROM sh) = 1
               AND (SELECT count(*) FROM own) = ${n} AND (SELECT count(*) FROM approvals) = ${records.length},
               ${refusal("acceptance-incomplete")})`;
  try {
    const frozen = await withFrozenMembers(() => rowHolders(ids), (holders) =>
      writeDb(cap).transact([
        orderLock(order.id),
        ...rowLocks(ids, holders, [registrationId]),
        // Rev 7 B4: no census publication between the census check below and the commit.
        censusReadLock(),
        ...revalidate,
        sql`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
            VALUES (${decisionId}, ${order.id},
                    ${JSON.stringify({ kind: "approval", registrationId, rows: ids, returns: [returnId] })}::jsonb,
                    ${approved.approvedBy}, ${JSON.stringify({ approvals: records })}::jsonb)`,
        accept,
        holdStartStatement(submissionId, order.id, replacements, sql`true`),
        // Rev 5 R5-2a: the no-SKU alert commits WITH the acceptance it reports.
        ...(noSku.length > 0
          ? [opsAlertStatement(noSkuAlert(order.id, noSku), sql`EXISTS (SELECT 1 FROM return_submissions WHERE id = ${submissionId})`)]
          : []),
      ])
    );
    if (!frozen.ok) return { ok: false, held: frozen.refused };
  } catch (error) {
    const refused = namedRefusal(error);
    if (refused) return { ok: false, held: refused };
    throw error;
  }
  if (noSku.length > 0) noteQueued(noSkuAlert(order.id, noSku));
  return { ok: true, submissionId };
}

type ApprovalRow = {
  productsorder_id: number;
  submission_id: string;
  basis: string;
  amount_cents: number;
  cap_cents: number;
  approved_by: string;
  census_run_id: string | null;
};

async function approvalRowsOf(ids: number[]): Promise<ApprovalRow[]> {
  const result: any = await readQuery(sql`
    SELECT productsorder_id, submission_id::text AS submission_id, basis, amount_cents, cap_cents, approved_by,
           census_run_id::text AS census_run_id
      FROM settlement_approvals WHERE productsorder_id IN ${idListOf(ids)}`);
  return (result?.rows ?? result ?? []).map((r: any) => ({
    productsorder_id: Number(r.productsorder_id),
    submission_id: String(r.submission_id),
    basis: String(r.basis),
    amount_cents: Number(r.amount_cents),
    cap_cents: Number(r.cap_cents),
    approved_by: String(r.approved_by),
    census_run_id: r.census_run_id === null || r.census_run_id === undefined ? null : String(r.census_run_id),
  }));
}

/** The identical approval, already recorded with ONE submission that holds
 *  exactly these lines → that submission; anything else is refused. */
async function resumeApproval(approvals: ApprovalInput[], prior: ApprovalRow[]): Promise<SubmissionLookup> {
  const byLine = new Map(prior.map((p) => [p.productsorder_id, p]));
  for (const a of approvals) {
    const p = byLine.get(a.productsorderId);
    if (!p) return { ok: false, held: `approval-partly-recorded:${a.productsorderId}` };
    // Review P1-3: the SUPPLIED approval is compared with the persisted one —
    // including the census run it was reviewed on — never replaced by it.
    if (
      p.basis !== a.basis ||
      p.amount_cents !== a.amountCents ||
      p.cap_cents !== a.capCents ||
      p.approved_by !== a.approvedBy ||
      p.census_run_id !== (a.censusRunId ?? null)
    ) {
      return { ok: false, held: `approval-differs:${a.productsorderId}` };
    }
  }
  const submissions = new Set(prior.map((p) => p.submission_id));
  if (submissions.size !== 1) return { ok: false, held: "approval-spans-submissions" };
  const submissionId = Array.from(submissions)[0];
  const all = await approvalsOf(submissionId);
  if (all.size !== approvals.length) return { ok: false, held: "approval-submission-holds-other-lines" };
  // Rev 7 B3: the persisted parcel relation is the one the acceptance wrote —
  // the submission linked to ONE live parcel whose lines it owns, exactly these
  // rows. (Its payment is bound by `residual-payments`, A6b = B, not here.)
  const ids = approvals.map((a) => a.productsorderId).sort((a, b) => a - b);
  const result: any = await readQuery(sql`
    SELECT k.registration_id::text AS registration_id, d.payload AS decision_payload, d.evidence AS decision_evidence,
           ARRAY(SELECT pl.productsorder_id FROM parcel_lines pl
                  WHERE pl.registration_id = k.registration_id AND pl.registration_state = 'live'
                    AND pl.submission_id = k.submission_id ORDER BY pl.productsorder_id) AS owned
      FROM registration_links k JOIN parcel_registrations r ON r.id = k.registration_id AND r.state = 'live'
      LEFT JOIN parcel_decisions d ON d.id = k.decision_id
     WHERE k.submission_id = ${submissionId}`);
  const links = result?.rows ?? result ?? [];
  if (links.length !== 1) return { ok: false, held: `approval-parcel-changed:${submissionId}` };
  const owned = (links[0].owned as unknown[]).map(Number);
  if (JSON.stringify(owned) !== JSON.stringify(ids)) return { ok: false, held: `approval-parcel-changed:${submissionId}` };
  // Review P1-3: the link's decision is the approval decision the acceptance
  // wrote for exactly these rows and this parcel, and the approvals it recorded
  // are, field by field, the ones supplied now.
  const payload = links[0].decision_payload as { kind?: string; registrationId?: string; rows?: number[] } | null;
  const recorded = ((links[0].decision_evidence as { approvals?: ApprovalRecord[] } | null)?.approvals ?? []) as ApprovalRecord[];
  const canonical = (list: ApprovalRecord[]) =>
    JSON.stringify(
      [...list]
        .map((r) => [Number(r.productsorder_id), r.basis, Number(r.amount_cents), Number(r.cap_cents), r.approved_by, r.census_run_id ?? null])
        .sort((x, y) => Number(x[0]) - Number(y[0]))
    );
  const supplied: ApprovalRecord[] = approvals.map((a) => ({
    productsorder_id: a.productsorderId, basis: a.basis, amount_cents: a.amountCents, cap_cents: a.capCents,
    approved_by: a.approvedBy, census_run_id: a.censusRunId ?? null,
  }));
  if (
    payload?.kind !== "approval" ||
    payload.registrationId !== String(links[0].registration_id) ||
    JSON.stringify([...(payload.rows ?? [])].map(Number).sort((x, y) => x - y)) !== JSON.stringify(ids) ||
    canonical(recorded) !== canonical(supplied)
  ) {
    return { ok: false, held: `approval-decision-differs:${submissionId}` };
  }
  return { ok: true, submissionId };
}
