// L3 — admission: read the agreement and the Shopify facts, plan every effect
// the admitted lines require, and write them in ONE statement
// (lib/settlement/ledger.ts `insertAdmission`).
//
// Admission is the only step the auto-approve gate, its cap and
// AUTO_APPROVE_ENABLED govern; running admitted operations (lib/settlement/
// run.ts) is not gated.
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
  holdOf,
  insertAdmission,
  insertHold,
  loadSubmission,
  operationsOf,
  standingReconciliations,
} from "./ledger";
import { exchangeCoverage } from "./stockGate";
import { planAdmission, type PayingOrder, type ReturnFacts } from "./plan";
import type { WriteCapability } from "@/lib/server/identity";
import { isSettlementEligible } from "@/lib/submissionStates";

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

export async function admit(cap: WriteCapability, submissionId: string, requested: readonly number[]): Promise<AdmitOutcome> {
  // One retry on a lost admission_seq race; a cancellation is final.
  for (let round = 0; round < 2; round += 1) {
    const loaded = await loadSubmission(submissionId);
    if (!loaded) return { ok: false, held: "no-submission" };
    const { submission, lines } = loaded;
    if (!isSettlementEligible(submission.state)) return { ok: false, held: `not-accepted:${submission.state}` };
    if (submission.holder === "cancellation") return { ok: false, held: "cancelling" };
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
      const facts = await readReturnFacts(returnId);
      if (!facts.ok) return { ok: false, held: `shopify-unreadable:${returnId}` };
      if (facts.value) returns.set(returnId, facts.value);
    }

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
      const read = await readPayingOrder(payingOrderId, parent);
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
      const coverage = await exchangeCoverage(submission.id, exchange.request.check.lines);
      if (coverage.kind === "unreadable") return { ok: false, held: `stock-unreadable:${coverage.reason}` };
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
      ops: plan.ops,
      reverseFulfillment: plan.reverseFulfillment,
    });
    if (written.admitted) return { ok: true, admitted: admitIds };
  }
  const after = await loadSubmission(submissionId);
  if (after?.submission.holder === "cancellation") return { ok: false, held: "cancelling" };
  return { ok: false, held: "admission-contended" };
}
