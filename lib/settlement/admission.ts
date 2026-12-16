// L3 — admission: read the agreement and the Shopify facts, plan every effect
// the admitted lines require, and write them in ONE statement
// (lib/settlement/ledger.ts `insertAdmission`).
//
// Admission is the only step the auto-approve gate, its cap and
// AUTO_APPROVE_ENABLED govern; running admitted operations (lib/settlement/
// run.ts) is not gated.
//
// F4-4a: every admitted row's receipt is decided per parcel and SKU, in
// aggregate (lib/parcels/receipt.ts); the reservations are written with the
// operations, in insertAdmission's statement, under the parcel lock.
//
// FX: a blocking hold, or an operator holding the submission, stops it first.
// When the exchange op will be NEWLY planned, Amphora must cover it (§#4 (d)):
// short → a hold and its alert on the admission fence, no operation planned;
// unreadable → held for this run only (transient; the cron reports it).
//
// NOT "use server".
import { randomBytes, randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import db from "@/db/drizzle";
import { orders, productsOrder } from "@/db/schema";
import { rootOrderIdOf } from "@/lib/server/replacementOrder";
import { readPayingOrder, readReturnFacts } from "./facts";
import {
  approvalsOf,
  firstDisposition,
  holdOf,
  insertAdmission,
  insertHold,
  loadSubmission,
  OBSERVATION_CHANGED,
  type ObservationAuthority,
  operationsOf,
  standingReconciliations,
} from "./ledger";
import { exchangeCoverage } from "./stockGate";
import { stockFailureReason } from "@/lib/stockCoverage";
import { receiptCoverage, receiptRefusal, reservationOf } from "@/lib/parcels/receipt";
import { planAdmission, type PayingOrder, type ReturnFacts } from "./plan";
import type { VerifiedOrderId, WriteCapability } from "@/lib/server/identity";
import { BudgetExhausted, type Budget } from "@/lib/budget";
import { isSettlementEligible } from "@/lib/submissionStates";
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { collectionAskInFlight } from "@/lib/collection/predicates";

export type AdmitOutcome =
  | { ok: true; admitted: number[] }
  | { ok: false; held: string };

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
 * F4-3 R2-9: one Budget from the caller's first line runs through admission —
 * every Shopify read (`read` asks it first; its share is the call's timeout)
 * and the stock read. Spent → `budget-exhausted`, nothing written (a wait:
 * the next run admits it).
 */
export async function admit(
  cap: WriteCapability,
  submissionId: string,
  requested: readonly number[],
  budget?: Budget,
  /** F1: an automatic admission's observation authority (none for manual paths). */
  authority?: ObservationAuthority,
  /**
   * Exchange reservation plan R3-2: the caller's credential for the
   * submission's order, to start the stock-hold releases the admission
   * inserted right after its commit (effectDispatch). A caller without one
   * leaves them to lifecycle recovery's unplanned phase (as any crash between
   * commit and start does).
   */
  mintOrder?: (orderId: string) => VerifiedOrderId
): Promise<AdmitOutcome> {
  try {
    const outcome = await admitWithin(cap, submissionId, requested, budget, authority);
    if (outcome.ok && outcome.releases.length > 0 && mintOrder) {
      const { startEffectDispatch } = await import("@/lib/lifecycle/run");
      for (const effectId of outcome.releases) {
        try {
          await startEffectDispatch(mintOrder(outcome.orderId), effectId);
        } catch (error) {
          console.error(`[settlement] could not start stock-hold release ${effectId}; lifecycle recovery will:`, error);
        }
      }
    }
    if (outcome.ok) return { ok: true, admitted: outcome.admitted };
    return outcome;
  } catch (error) {
    if (error instanceof BudgetExhausted) return { ok: false, held: BUDGET_EXHAUSTED };
    throw error;
  }
}

/** Change-method R3-7: the submission is held by a method change (`holder = 'method_change'`). */
export const METHOD_CHANGE_HELD = "method-change";

/** cm-plan N1 R2-3: the submission's parcel's collection ask is being sent (or its send is unknown). */
export const COLLECTION_ASK_HELD = "collection-ask";

async function collectionAskHolds(submissionId: string): Promise<boolean> {
  const result: any = await readQuery(sql`
    SELECT 1 FROM return_shipments sh
     WHERE sh.submission_id = ${submissionId} AND sh.registration_id IS NOT NULL
       AND ${collectionAskInFlight(sql`sh.registration_id`)}`);
  return (result?.rows ?? result ?? []).length > 0;
}

/** The admission hold of a spent budget: nothing was written. */
export const BUDGET_EXHAUSTED = "budget-exhausted";

async function admitWithin(
  cap: WriteCapability,
  submissionId: string,
  requested: readonly number[],
  budget: Budget | undefined,
  authority: ObservationAuthority | undefined
): Promise<{ ok: true; admitted: number[]; releases: string[]; orderId: string } | { ok: false; held: string }> {
  // One retry on a lost admission_seq race; a cancellation is final.
  for (let round = 0; round < 2; round += 1) {
    const loaded = await loadSubmission(submissionId);
    if (!loaded) return { ok: false, held: "no-submission" };
    const { submission, lines } = loaded;
    if (!isSettlementEligible(submission.state)) return { ok: false, held: `not-accepted:${submission.state}` };
    if (submission.holder === "cancellation") return { ok: false, held: "cancelling" };
    // Change-method R3-7: a method change's sends are in flight — no money moves until they are final.
    if (submission.holder === "method_change") return { ok: false, held: METHOD_CHANGE_HELD };
    // cm-plan N1 R2-3: nor while its parcel's collection ask is in flight (the
    // parcel-level holder). An early read only; insertAdmission's CAS decides.
    if (await collectionAskHolds(submissionId)) return { ok: false, held: COLLECTION_ASK_HELD };
    // FX §#7 / A2: a hold blocks everything of the submission; one settled by
    // hand blocks it forever.
    const hold = await holdOf(submissionId);
    if (hold) {
      return { ok: false, held: hold.resolution === "manual" ? `resolved-by-hand:${hold.id}` : `${hold.cause}:${hold.id}` };
    }
    if (submission.holder === "manual") return { ok: false, held: "taken-by-hand" };

    // Santi's approvals recorded with this submission (drizzle/0010).
    const approved = await approvalsOf(submissionId);
    const admitIds = expandAdmission(lines, requested, new Set(approved.keys()));
    // S3: the reconciliation found this line paid before the ledger, or left
    // it for a human. Either way no new obligation may be planned for it.
    const reconciled = await standingReconciliations(
      admitIds,
      new Map(Array.from(approved, ([po, a]) => [po, a.basis]))
    );
    if (reconciled.size > 0) {
      const [po, rec] = Array.from(reconciled)[0];
      return { ok: false, held: `reconciliation-${rec.state}:${po}` };
    }
    // Codex F2: a row a human disposed (not-a-return, paid-outside,
    // no-payment-decided) is terminal; the CAS re-checks it under the locks.
    const disposed = await firstDisposition(admitIds);
    if (disposed) return { ok: false, held: `disposed:${disposed.disposition}:${disposed.productsorderId}` };
    const existing = await operationsOf(submissionId);

    const [order] = await db.select().from(orders).where(eq(orders.id, submission.orderId));
    if (!order) return { ok: false, held: "no-order" };
    const rowList = admitIds.length
      ? await db.select().from(productsOrder).where(inArray(productsOrder.id, lines.map((l) => l.productsorderId)))
      : [];
    const rows = new Map(
      rowList.map((r) => [r.id, { returnId: r.return_id ?? null, transactionId: r.transaction_id ?? null }])
    );

    const returns = new Map<string, ReturnFacts>();
    for (const returnId of Array.from(new Set(admitIds.map((id) => rows.get(id)?.returnId).filter(Boolean))) as string[]) {
      const facts = await readReturnFacts(returnId, budget);
      if (!facts.ok) return { ok: false, held: `shopify-unreadable:${returnId}` };
      if (facts.value) returns.set(returnId, facts.value);
    }

    // F4-4a §4 / R3-1: the goods. Every row of the expanded unit must be
    // covered by its parcel's stored count, or already hold a reservation;
    // the CAS in insertAdmission re-decides it under the parcel lock. A
    // money-only approved payment (a closed or processed return, plan.ts) never
    // reserves: it needs the reservation its goods already took, else it is
    // `closed_in_shopify_with_payable_lines` (an investigation, never a guess).
    const moneyOnly = admitIds.filter((po) => {
      if (!approved.has(po)) return false;
      const ret = returns.get(rows.get(po)?.returnId ?? "");
      const rli = ret?.returnLines.get(String(lines.find((l) => l.productsorderId === po)?.returnLineItemId ?? ""));
      return !ret || ret.status !== "OPEN" || (rli?.processedQuantity ?? 0) > 0;
    });
    const coverage = await receiptCoverage(admitIds);
    for (const po of moneyOnly) {
      const c = coverage.find((x) => x.productsorderId === po);
      if (!(await reservationOf(po))) {
        return { ok: false, held: `receipt:closed_in_shopify_with_payable_lines:${c?.registrationId ?? "-"}:${c?.sku ?? "-"}:${po}` };
      }
    }
    const receipt = receiptRefusal(coverage.filter((c) => !moneyOnly.includes(c.productsorderId)));
    if (receipt) return { ok: false, held: receipt };

    // The payment a refund outside a returnProcess goes against: the root's
    // largest settled payment for a replacement order (as refundSourceFor
    // resolves it), the rows' stored parent for an ordinary one. An approved
    // legacy payment is always outside a returnProcess (lib/settlement/plan.ts).
    let paying: PayingOrder | null = null;
    const isReplacement = !!order.exchangeOf;
    const needsPaying =
      submission.tender === "refund" &&
      (isReplacement || submission.residualCents > 0 || admitIds.some((id) => approved.has(id)));
    if (needsPaying) {
      let payingOrderId = order.id;
      let parent: string | null = null;
      if (isReplacement) {
        try {
          payingOrderId = await rootOrderIdOf(order.id);
        } catch {
          return { ok: false, held: "root-unresolvable" };
        }
      } else {
        const parents = new Set(
          lines.map((l) => rows.get(l.productsorderId)?.transactionId).filter(Boolean) as string[]
        );
        if (parents.size !== 1) return { ok: false, held: `refund-parents:${parents.size}` };
        parent = Array.from(parents)[0];
      }
      const read = await readPayingOrder(payingOrderId, parent, budget);
      if (!read.ok) return { ok: false, held: `shopify-unreadable:order-${payingOrderId}` };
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
    if (!plan.ok) return { ok: false, held: plan.held };

    // FX §#4 (d): the replacement order is about to be planned — Amphora must
    // cover exactly the lines it freezes, net of earlier-accepted promises.
    const exchange = plan.ops.find((o) => o.kind === "exchange_order");
    if (exchange && exchange.request.kind === "exchange_order") {
      const coverage = await exchangeCoverage(
        submission.id,
        exchange.request.check.lines.map((l) => ({ variantGid: l.variantGid, quantity: l.quantity, productsorderId: l.sourceProductsorderId })),
        budget
      );
      if (coverage.kind === "unreadable" && coverage.failure.kind === "budget-exhausted") return { ok: false, held: BUDGET_EXHAUSTED };
      if (coverage.kind === "unreadable") return { ok: false, held: `stock-unreadable:${stockFailureReason(coverage.failure)}` };
      if (coverage.kind === "short") {
        const recorded = await insertHold(cap, {
          submissionId,
          seenSeq: submission.admissionSeq,
          short: coverage.short,
        });
        if (recorded.held) return { ok: false, held: `stock-short:${recorded.holdId}` };
        continue; // the fence moved: read again
      }
    }

    const written = await insertAdmission(cap, {
      submissionId,
      seenSeq: submission.admissionSeq,
      rows: admitIds.filter((po) => !moneyOnly.includes(po)),
      reservedOnly: moneyOnly,
      ops: plan.ops,
      reverseFulfillment: plan.reverseFulfillment,
      authority,
    });
    if (written.admitted) return { ok: true, admitted: admitIds, releases: written.releases, orderId: submission.orderId };
    // F1: the facts the gate approved are not the facts under the lock — no retry.
    if (written.observationChanged) return { ok: false, held: OBSERVATION_CHANGED };
    // cm-plan N1 R2-3: an ask claimed after the early read below — the CAS refused it under the locks.
    if (written.collectionAskHeld) return { ok: false, held: COLLECTION_ASK_HELD };
  }
  const after = await loadSubmission(submissionId);
  if (after?.submission.holder === "cancellation") return { ok: false, held: "cancelling" };
  if (after?.submission.holder === "method_change") return { ok: false, held: METHOD_CHANGE_HELD };
  return { ok: false, held: "admission-contended" };
}
