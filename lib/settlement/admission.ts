// L3 — admission, in two halves (F4 cutover M3-A, R2-2, R2-3, D2-A, D3-A):
//
//   prepareAdmission  a pure READ: the agreement, the ledger, the Shopify facts,
//                     the receipt coverage (from the caller's evidence view:
//                     stored facts, or a dry run's projection of this run's
//                     observation) and Amphora's stock — then the plan. It
//                     writes nothing and dispatches nothing, so a manual dry
//                     run calls exactly this and reports the real decision.
//   commitAdmission   the guarded, non-interactive commit (ledger.ts
//                     insertAdmission / insertHold): it re-decides every
//                     ownership predicate, the observation's fact versions,
//                     the receipt and the run's cap under the locks, and
//                     records the admission under an id chosen BEFORE the
//                     commit. A lost fence is a typed `contention`, never a
//                     second attempt; an answer lost after COMMIT is resolved
//                     from that id's record.
//
// `admit` = prepare (stored view) + commit, then the stock-hold releases the
// commit inserted are started (dispatch only after the commit is known).
//
// Admission is the only step the auto-approve gate, its cap and
// AUTO_APPROVE_ENABLED govern; running admitted operations (lib/settlement/
// run.ts) is not gated.
//
// NOT "use server".
import { randomBytes, randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import db, { readQuery } from "@/db/drizzle";
import { orders, productsOrder } from "@/db/schema";
import { readPaymentRoot, type PaymentRoot } from "@/lib/server/replacementOrder";
import { readPayingOrder, readReturnFacts } from "./facts";
import {
  type AdmissionGuard,
  admissionRecord,
  approvalsOf,
  firstDisposition,
  holdOf,
  type HoldCause,
  insertAdmission,
  insertHold,
  loadSubmission,
  type NewOperation,
  type ObservationAuthority,
  operationsOf,
  type RunSlot,
  runAdmissionCount,
  type ShortfallDetail,
  slotRefused,
  standingReconciliations,
} from "./ledger";
import { exchangeCoverage } from "./stockGate";
import { stockFailureReason, type StockFailure } from "@/lib/stockCoverage";
import { receiptCoverage, reservationOf, type LineCoverage, type ReceiptOutcome } from "@/lib/parcels/receipt";
import { planAdmission, renderPlanRefusal, type PayingOrder, type PlanRefusal, type ReturnFacts, type ReturnSubject } from "./plan";
import type { VerifiedOrderId, WriteCapability } from "@/lib/server/identity";
import { BudgetExhausted, type Budget } from "@/lib/budget";
import { isSettlementEligible } from "@/lib/submissionStates";
import { collectionAskInFlight } from "@/lib/collection/predicates";
import { describeError } from "@/lib/describeError";

/**
 * Why admission did not admit — typed at its producer (R2-3, P1-3). Strings
 * exist only at presentation (`renderRefusal`); nothing parses them back.
 */
export type AdmissionRefusal =
  | { kind: "no-submission" }
  | { kind: "not-accepted"; state: string }
  | { kind: "cancelling" }
  /** Change-method R3-7: a method change's sends are in flight. */
  | { kind: "method-change" }
  /** cm-plan N1 R2-3: the submission's parcel's collection ask is in flight. */
  | { kind: "collection-ask" }
  /** FX §#7 / A2: a hold blocks the submission (open, or resolved by hand: `resolution` manual). */
  | { kind: "settlement-hold"; holdId: string; cause: HoldCause; resolution: "manual" | null }
  | { kind: "taken-by-hand" }
  | { kind: "reconciliation"; state: string; productsorderId: number }
  | { kind: "disposed"; disposition: string; productsorderId: number }
  | { kind: "no-order" }
  /** A Shopify read that failed: a return, the paying order, or the return the plan needed for the exchange or the residual. */
  | { kind: "shopify-unreadable"; read: ShopifyRead }
  /** R3-1: an approved money-only line on a closed/processed return whose goods hold no reservation. */
  | { kind: "closed-without-reservation"; registrationId: string | null; sku: string | null; productsorderId: number }
  | { kind: "receipt"; outcome: ReceiptOutcome; registrationId: string | null; sku: string | null; productsorderId: number }
  /**
   * R2-8: the payment root could not be established — PROVEN invalid (the
   * stored `exchange_of` links form a cycle: complete evidence, a decision)
   * or unreadable (a database read failed: evidence not obtained). The
   * refusal is the same; the evidence differs.
   */
  | { kind: "root-unresolvable"; root: Exclude<PaymentRoot, { kind: "resolved" }> }
  | { kind: "refund-parents"; count: number }
  /** planAdmission's own refusal, typed (lib/settlement/plan.ts). */
  | { kind: "plan"; refusal: Exclude<PlanRefusal, { kind: "return-facts-missing" }> }
  /** F4-3 R2-9: the run's budget is spent; nothing was written. */
  | { kind: "budget-exhausted" }
  | { kind: "stock-unreadable"; failure: StockFailure }
  /** FX §#4 (d): Amphora short — the hold this commit recorded. */
  | { kind: "stock-short"; holdId: string }
  /** F1: the facts the gate decided from are not the facts under the lock. */
  | { kind: "observation-changed" }
  | { kind: "reservation-missing"; productsorderId: number }
  /** D2-A: the run already committed its cap of admissions. */
  | { kind: "cap-reached" }
  /** The submission's fence moved between prepare and commit (another admission or hold). No retry. */
  | { kind: "contention" };

/** The refusal as the dashboard and the ledger's line status have always shown it. */
export function renderRefusal(r: AdmissionRefusal): string {
  switch (r.kind) {
    case "no-submission":
    case "cancelling":
    case "method-change":
    case "collection-ask":
    case "taken-by-hand":
    case "no-order":
    case "root-unresolvable":
    case "budget-exhausted":
    case "observation-changed":
    case "cap-reached":
      return r.kind;
    case "not-accepted":
      return `not-accepted:${r.state}`;
    case "settlement-hold":
      return r.resolution === "manual" ? `resolved-by-hand:${r.holdId}` : `${r.cause}:${r.holdId}`;
    case "reconciliation":
      return `reconciliation-${r.state}:${r.productsorderId}`;
    case "disposed":
      return `disposed:${r.disposition}:${r.productsorderId}`;
    case "shopify-unreadable":
      return `shopify-unreadable:${shopifySubject(r.read)}`;
    case "closed-without-reservation":
      return `receipt:closed_in_shopify_with_payable_lines:${r.registrationId ?? "-"}:${r.sku ?? "-"}:${r.productsorderId}`;
    case "receipt":
      return `receipt:${r.outcome}:${r.registrationId ?? "-"}:${r.sku ?? "-"}:${r.productsorderId}`;
    case "refund-parents":
      return `refund-parents:${r.count}`;
    case "plan":
      return renderPlanRefusal(r.refusal);
    case "stock-unreadable":
      return `stock-unreadable:${stockFailureReason(r.failure)}`;
    case "stock-short":
      return `stock-short:${r.holdId}`;
    case "reservation-missing":
      return `reservation-missing:${r.productsorderId}`;
    case "contention":
      return "admission-contended";
    default:
      return unreachable(r);
  }
}

function unreachable(x: never): never {
  throw new Error(`admission: unhandled value ${JSON.stringify(x)}`);
}

/** Which Shopify read failed: explicit data (D9-A), never a parsed string. */
export type ShopifyRead = ReturnSubject | { kind: "paying-order"; orderId: string };

const shopifySubject = (r: ShopifyRead): string =>
  r.kind === "return" ? r.returnId : r.kind === "paying-order" ? `order-${r.orderId}` : r.kind;

/** 16 characters from an unambiguous alphabet: the gift card's code, frozen at admission. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function newGiftCardCode(): string {
  const bytes = randomBytes(16);
  let code = "";
  for (const b of Array.from(bytes)) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

/**
 * The admission unit (FX §#4). The whole exchange travels as one parcel, and
 * it gates every other effect of its submission: whenever ANY line of a
 * submission with a (non-approved) exchange is requested, every such CAMBIO
 * line is admitted with it — so a refund sibling is never admitted without its
 * exchange gate.
 */
export function expandAdmission(
  lines: ReadonlyArray<{ productsorderId: number; action: string }>,
  requested: readonly number[],
  approved: ReadonlySet<number> = new Set()
): number[] {
  const set = new Set(requested);
  if (requested.length > 0) {
    for (const line of lines) {
      if (line.action === "CAMBIO" && !approved.has(line.productsorderId)) set.add(line.productsorderId);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

/**
 * Where prepare reads the goods' coverage from (R2-3): the stored facts
 * (armed, and every manual path), or a dry run's projection of this run's
 * observation (lib/parcels/receipt.ts projectedCoverage) — the same SQL
 * definition over the facts the observation would write.
 */
export type AdmissionView = { coverage(pos: readonly number[]): Promise<LineCoverage[]> };
export const STORED_VIEW: AdmissionView = { coverage: receiptCoverage };

/** What prepare decided: nothing written. */
export type Prepared =
  | { kind: "refused"; submissionId: string; refusal: AdmissionRefusal }
  /** FX §#4 (d): Amphora cannot cover the replacement — the commit records a hold. */
  | { kind: "short"; submissionId: string; orderId: string; seenSeq: number; short: ShortfallDetail }
  | {
      kind: "ready";
      submissionId: string;
      orderId: string;
      /** The `admission_seq` this decision was prepared on: the commit's fence. */
      seenSeq: number;
      /** Every row the admission covers (the expanded unit), as reported. */
      admitted: number[];
      /** Rows whose goods it reserves. */
      rows: number[];
      /** Money-only rows that must already hold a reservation. */
      reservedOnly: number[];
      ops: NewOperation[];
      reverseFulfillment: Array<{ productsorder_id: number; rfo: string }>;
    };

async function collectionAskHolds(submissionId: string): Promise<boolean> {
  const result: any = await readQuery(sql`
    SELECT 1 FROM return_shipments sh
     WHERE sh.submission_id = ${submissionId} AND sh.registration_id IS NOT NULL
       AND ${collectionAskInFlight(sql`sh.registration_id`)}`);
  return (result?.rows ?? result ?? []).length > 0;
}

/**
 * Prepare an admission: READ ONLY. One Budget from the caller's first line
 * runs through every Shopify read and the stock read; spent →
 * `budget-exhausted`, nothing decided (a wait).
 */
export async function prepareAdmission(
  submissionId: string,
  requested: readonly number[],
  view: AdmissionView = STORED_VIEW,
  budget?: Budget
): Promise<Prepared> {
  try {
    return await prepareWithin(submissionId, requested, view, budget);
  } catch (error) {
    if (error instanceof BudgetExhausted) return { kind: "refused", submissionId, refusal: { kind: "budget-exhausted" } };
    throw error;
  }
}

async function prepareWithin(
  submissionId: string,
  requested: readonly number[],
  view: AdmissionView,
  budget: Budget | undefined
): Promise<Prepared> {
  const refused = (refusal: AdmissionRefusal): Prepared => ({ kind: "refused", submissionId, refusal });
  const loaded = await loadSubmission(submissionId);
  if (!loaded) return refused({ kind: "no-submission" });
  const { submission, lines } = loaded;
  if (!isSettlementEligible(submission.state)) return refused({ kind: "not-accepted", state: submission.state });
  if (submission.holder === "cancellation") return refused({ kind: "cancelling" });
  if (submission.holder === "method_change") return refused({ kind: "method-change" });
  // An early read only; the commit's CAS decides under the locks.
  if (await collectionAskHolds(submissionId)) return refused({ kind: "collection-ask" });
  // FX §#7 / A2: a hold blocks everything of the submission; one settled by hand blocks it forever.
  const hold = await holdOf(submissionId);
  if (hold) {
    return refused({ kind: "settlement-hold", holdId: hold.id, cause: hold.cause, resolution: hold.resolution === "manual" ? "manual" : null });
  }
  if (submission.holder === "manual") return refused({ kind: "taken-by-hand" });

  // Santi's approvals recorded with this submission (drizzle/0010).
  const approved = await approvalsOf(submissionId);
  const admitIds = expandAdmission(lines, requested, new Set(approved.keys()));
  // S3: the reconciliation found this line paid before the ledger, or left
  // it for a human. Either way no new obligation may be planned for it.
  const reconciled = await standingReconciliations(admitIds, new Map(Array.from(approved, ([po, a]) => [po, a.basis])));
  if (reconciled.size > 0) {
    const [po, rec] = Array.from(reconciled)[0];
    return refused({ kind: "reconciliation", state: rec.state, productsorderId: po });
  }
  // Codex F2: a row a human disposed is terminal; the CAS re-checks it under the locks.
  const disposed = await firstDisposition(admitIds);
  if (disposed) return refused({ kind: "disposed", disposition: disposed.disposition, productsorderId: disposed.productsorderId });
  const existing = await operationsOf(submissionId);

  const [order] = await db.select().from(orders).where(eq(orders.id, submission.orderId));
  if (!order) return refused({ kind: "no-order" });
  const rowList = admitIds.length
    ? await db.select().from(productsOrder).where(inArray(productsOrder.id, lines.map((l) => l.productsorderId)))
    : [];
  const rows = new Map(rowList.map((r) => [r.id, { returnId: r.return_id ?? null, transactionId: r.transaction_id ?? null }]));

  const returns = new Map<string, ReturnFacts>();
  for (const returnId of Array.from(new Set(admitIds.map((id) => rows.get(id)?.returnId).filter(Boolean))) as string[]) {
    const facts = await readReturnFacts(returnId, budget);
    if (!facts.ok) return refused({ kind: "shopify-unreadable", read: { kind: "return", returnId } });
    if (facts.value) returns.set(returnId, facts.value);
  }

  // F4-4a §4 / R3-1: the goods. Every row of the expanded unit must be
  // covered by its parcel's count (the view's), or already hold a
  // reservation; the commit re-decides it under the parcel lock. A
  // money-only approved payment (a closed or processed return, plan.ts) never
  // reserves: it needs the reservation its goods already took.
  const moneyOnly = admitIds.filter((po) => {
    if (!approved.has(po)) return false;
    const ret = returns.get(rows.get(po)?.returnId ?? "");
    const rli = ret?.returnLines.get(String(lines.find((l) => l.productsorderId === po)?.returnLineItemId ?? ""));
    return !ret || ret.status !== "OPEN" || (rli?.processedQuantity ?? 0) > 0;
  });
  const coverage = await view.coverage(admitIds);
  for (const po of moneyOnly) {
    const c = coverage.find((x) => x.productsorderId === po);
    if (!(await reservationOf(po))) {
      return refused({ kind: "closed-without-reservation", registrationId: c?.registrationId ?? null, sku: c?.sku ?? null, productsorderId: po });
    }
  }
  const blocked = coverage.find((c) => !moneyOnly.includes(c.productsorderId) && c.outcome !== "covered");
  if (blocked) {
    return refused({
      kind: "receipt",
      outcome: blocked.outcome,
      registrationId: blocked.registrationId,
      sku: blocked.sku,
      productsorderId: blocked.productsorderId,
    });
  }

  // The payment a refund outside a returnProcess goes against: the root's
  // largest settled payment for a replacement order, the rows' stored parent
  // for an ordinary one. An approved legacy payment is always outside a
  // returnProcess (lib/settlement/plan.ts).
  let paying: PayingOrder | null = null;
  const isReplacement = !!order.exchangeOf;
  const needsPaying =
    submission.tender === "refund" && (isReplacement || submission.residualCents > 0 || admitIds.some((id) => approved.has(id)));
  if (needsPaying) {
    let payingOrderId = order.id;
    let parent: string | null = null;
    if (isReplacement) {
      const root = await readPaymentRoot(order.id);
      if (root.kind !== "resolved") return refused({ kind: "root-unresolvable", root });
      payingOrderId = root.orderId;
    } else {
      const parents = new Set(lines.map((l) => rows.get(l.productsorderId)?.transactionId).filter(Boolean) as string[]);
      if (parents.size !== 1) return refused({ kind: "refund-parents", count: parents.size });
      parent = Array.from(parents)[0];
    }
    const read = await readPayingOrder(payingOrderId, parent, budget);
    if (!read.ok) return refused({ kind: "shopify-unreadable", read: { kind: "paying-order", orderId: payingOrderId } });
    paying = read.value;
  }

  const plan = planAdmission({
    submission,
    lines,
    admit: admitIds,
    existing: existing.map((o) => ({ id: o.id, kind: o.kind, scopeKey: o.scopeKey, members: o.members })),
    rows,
    returns,
    isReplacement,
    paying,
    approved,
    order: order as any,
    newId: randomUUID,
    newGiftCardCode,
  });
  if (!plan.ok) {
    const r = plan.refusal;
    return refused(r.kind === "return-facts-missing" ? { kind: "shopify-unreadable", read: r.subject } : { kind: "plan", refusal: r });
  }

  // FX §#4 (d): the replacement order is about to be planned — Amphora must
  // cover exactly the lines it freezes, net of earlier-accepted promises.
  const exchange = plan.ops.find((o) => o.kind === "exchange_order");
  if (exchange && exchange.request.kind === "exchange_order") {
    const stock = await exchangeCoverage(
      submission.id,
      exchange.request.check.lines.map((l) => ({ variantGid: l.variantGid, quantity: l.quantity, productsorderId: l.sourceProductsorderId })),
      budget
    );
    if (stock.kind === "unreadable" && stock.failure.kind === "budget-exhausted") return refused({ kind: "budget-exhausted" });
    if (stock.kind === "unreadable") return refused({ kind: "stock-unreadable", failure: stock.failure });
    if (stock.kind === "short") {
      return { kind: "short", submissionId, orderId: submission.orderId, seenSeq: submission.admissionSeq, short: stock.short };
    }
  }

  return {
    kind: "ready",
    submissionId,
    orderId: submission.orderId,
    seenSeq: submission.admissionSeq,
    admitted: admitIds,
    rows: admitIds.filter((po) => !moneyOnly.includes(po)),
    reservedOnly: moneyOnly,
    ops: plan.ops,
    reverseFulfillment: plan.reverseFulfillment,
  };
}

/** D2-A: the identity a commit is made under, chosen before it. */
export type CommitIdentity = {
  admissionId: string;
  runId: string;
  /** R1-A2: the run's slot this commit spends (auto-approve); none on manual paths. */
  slot?: RunSlot;
  /** F1: an automatic admission's observation authority (none for manual paths). */
  authority?: ObservationAuthority;
};

export type Committed =
  | {
      kind: "admitted";
      admissionId: string;
      runId: string;
      submissionId: string;
      orderId: string;
      /** The rows this admission covers. */
      admitted: number[];
      operationIds: string[];
      /** Stock-hold releases to start AFTER the commit. Empty when read back: lifecycle recovery starts them. */
      releases: string[];
      /** Admissions committed under this run, this one included. */
      runAdmissions: number;
      /** D2-A: the commit's answer was lost; this was read back from the admission's record. */
      readBack: boolean;
    }
  | { kind: "refused"; submissionId: string; refusal: AdmissionRefusal; runAdmissions: number | null }
  /**
   * R1-A2: the commit threw and its record is not visible. That proves
   * nothing: a transaction still in flight is invisible too, and may yet
   * commit. Its slot stays SPENT (the caller never gives it to another
   * admission); if it committed, settlement recovery runs its operations.
   */
  | { kind: "commit-unknown"; submissionId: string; admissionId: string; error: string };

/** A commit whose answer was lost AND whose record could not be read: the caller must stop (D2-A). */
export class AdmissionCommitUnknown extends Error {
  constructor(readonly admissionId: string, readonly readError: unknown) {
    super(`admission ${admissionId}: commit outcome unknown and its record unreadable (${describeError(readError)})`);
  }
}

/**
 * The guarded commit of a prepared admission (D3-A: F4's existing
 * non-interactive transaction). `short` records the stock hold on the same
 * fence; `ready` writes the admission, its record and its operations. Nothing
 * is dispatched here.
 */
export async function commitAdmission(
  cap: WriteCapability,
  prepared: Extract<Prepared, { kind: "ready" | "short" }>,
  identity: CommitIdentity
): Promise<Committed> {
  const submissionId = prepared.submissionId;
  if (prepared.kind === "short") {
    const recorded = await insertHold(cap, { submissionId, seenSeq: prepared.seenSeq, short: prepared.short });
    // A lost fence: the submission moved since prepare — contention, read again next run.
    return {
      kind: "refused",
      submissionId,
      refusal: recorded.held ? { kind: "stock-short", holdId: recorded.holdId } : { kind: "contention" },
      runAdmissions: null,
    };
  }
  let written;
  try {
    written = await insertAdmission(cap, {
      admissionId: identity.admissionId,
      runId: identity.runId,
      slot: identity.slot,
      submissionId,
      seenSeq: prepared.seenSeq,
      rows: prepared.rows,
      reservedOnly: prepared.reservedOnly,
      ops: prepared.ops,
      reverseFulfillment: prepared.reverseFulfillment,
      authority: identity.authority,
    });
  } catch (error) {
    // R1-A2: the server's definitive answer that this run's slot is not
    // ours to spend — nothing of this admission committed.
    if (slotRefused(error)) return { kind: "refused", submissionId, refusal: { kind: "cap-reached" }, runAdmissions: null };
    return resolveUncertainCommit(prepared, identity, error);
  }
  if (written.admitted) {
    return {
      kind: "admitted",
      admissionId: identity.admissionId,
      runId: identity.runId,
      submissionId,
      orderId: prepared.orderId,
      admitted: prepared.admitted,
      operationIds: written.operationIds,
      releases: written.releases,
      runAdmissions: written.runAdmissions,
      readBack: false,
    };
  }
  return { kind: "refused", submissionId, refusal: refusalOfGuard(written.guard), runAdmissions: written.runAdmissions };
}

function refusalOfGuard(g: AdmissionGuard): AdmissionRefusal {
  switch (g.kind) {
    case "holder":
      if (g.holder === "cancellation") return { kind: "cancelling" };
      if (g.holder === "method_change") return { kind: "method-change" };
      if (g.holder === "manual") return { kind: "taken-by-hand" };
      throw new Error(`admission: unknown holder ${g.holder}`);
    case "receipt":
      return {
        kind: "receipt",
        outcome: g.outcome as ReceiptOutcome,
        registrationId: g.registrationId,
        sku: g.sku,
        productsorderId: g.productsorderId,
      };
    case "cap-reached":
      return { kind: "cap-reached" };
    case "not-accepted":
    case "settlement-hold":
    case "disposed":
    case "observation-changed":
    case "collection-ask":
    case "reservation-missing":
    case "contention":
      return g;
    default:
      return unreachable(g);
  }
}

/**
 * D2-A: the commit threw — before sending, mid-flight, or after COMMIT with
 * its answer lost. The admission's own record decides only what it can:
 * present → this admission committed (its operations from the record);
 * absent → UNKNOWN (R1-A2: an in-flight transaction is invisible to this
 * read, and may still commit). An unreadable record stops the caller.
 */
async function resolveUncertainCommit(
  prepared: Extract<Prepared, { kind: "ready" }>,
  identity: CommitIdentity,
  error: unknown
): Promise<Committed> {
  let record;
  let runAdmissions: number;
  try {
    record = await admissionRecord(identity.admissionId);
    runAdmissions = await runAdmissionCount(identity.runId);
  } catch (readError) {
    throw new AdmissionCommitUnknown(identity.admissionId, readError);
  }
  if (!record) return { kind: "commit-unknown", submissionId: prepared.submissionId, admissionId: identity.admissionId, error: describeError(error) };
  return {
    kind: "admitted",
    admissionId: record.admissionId,
    runId: record.runId,
    submissionId: record.submissionId,
    orderId: prepared.orderId,
    admitted: prepared.admitted,
    operationIds: record.operationIds,
    releases: [],
    runAdmissions,
    readBack: true,
  };
}

/**
 * Exchange reservation plan R3-2: start the stock-hold releases an admission
 * inserted — only after its commit is known. A caller without a credential
 * (or a release whose start fails) leaves them to lifecycle recovery.
 */
export async function startReleases(
  mintOrder: (orderId: string) => VerifiedOrderId,
  committed: Extract<Committed, { kind: "admitted" }>
): Promise<void> {
  if (committed.releases.length === 0) return;
  const { startEffectDispatch } = await import("@/lib/lifecycle/run");
  for (const effectId of committed.releases) {
    try {
      await startEffectDispatch(mintOrder(committed.orderId), effectId);
    } catch (error) {
      console.error(`[settlement] could not start stock-hold release ${effectId}; lifecycle recovery will:`, error);
    }
  }
}

export type AdmitOutcome =
  | { ok: true; admitted: number[]; admissionId: string; operationIds: string[] }
  /** Typed; a caller that shows it renders it (`renderRefusal`) at its own edge. */
  | { ok: false; refusal: AdmissionRefusal };

/**
 * Manual paths (dashboard, recovery, reconcile-legacy): prepare from the
 * stored facts, commit under a fresh identity, then start releases.
 */
export async function admit(
  cap: WriteCapability,
  submissionId: string,
  requested: readonly number[],
  budget?: Budget,
  /** F1: an automatic admission's observation authority (none for manual paths). */
  authority?: ObservationAuthority,
  mintOrder?: (orderId: string) => VerifiedOrderId,
  runId: string = randomUUID()
): Promise<AdmitOutcome> {
  const refused = (refusal: AdmissionRefusal): AdmitOutcome => ({ ok: false, refusal });
  const prepared = await prepareAdmission(submissionId, requested, STORED_VIEW, budget);
  if (prepared.kind === "refused") return refused(prepared.refusal);
  const committed = await commitAdmission(cap, prepared, { admissionId: randomUUID(), runId, authority });
  if (committed.kind === "refused") return refused(committed.refusal);
  if (committed.kind === "commit-unknown") {
    throw new Error(`admission ${committed.admissionId} of ${submissionId}: outcome unknown (no record visible yet; recovery runs it if it committed): ${committed.error}`);
  }
  if (mintOrder) await startReleases(mintOrder, committed);
  return { ok: true, admitted: committed.admitted, admissionId: committed.admissionId, operationIds: committed.operationIds };
}
