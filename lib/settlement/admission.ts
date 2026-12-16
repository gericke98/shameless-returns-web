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
import { readPaymentRoot } from "@/lib/server/replacementOrder";
import { readPayingOrder, readReturnFacts } from "./facts";
import {
  approvalsOf,
  holdOf,
  insertAdmission,
  insertHold,
  loadSubmission,
  operationsOf,
  standingReconciliations,
  type Approval,
  type NewOperation,
  type ShortfallDetail,
  type SubmissionForAdmission,
  type SubmissionLineRow,
} from "./ledger";
import { acceptCoverage, exchangeCoverage } from "./stockGate";
import { planAdmission, type PayingOrder, type ReturnFacts } from "./plan";
import { appDeps, legacyBasketFor } from "./legacy";
import { legacyTerms, observed, returnEvidence, type EvidenceGap, type EvidenceRead, type LegacyDeps } from "./legacyTerms";
import type { Operation } from "./types";
import { stockFailureReason, type Assessment, type DemandLine } from "@/lib/stockCoverage";
import type { WriteCapability } from "@/lib/server/identity";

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
 * Where the agreement being admitted comes from (plan 2026-12-14, D3):
 *   · `persisted` — an accepted submission in the ledger, the only source
 *     `admit` writes from;
 *   · `prospective-legacy` — rows confirmed before submissions existed, as
 *     the legacy submission `submissionForRow` WOULD record for them. Built in
 *     memory with the same checks (lib/settlement/legacy.ts `legacyBasketFor`,
 *     `legacyTerms`); nothing is inserted. Read-only previews only.
 */
export type AgreementSource =
  | { kind: "persisted"; submissionId: string }
  | { kind: "prospective-legacy"; orderId: string; rowIds: readonly number[] };

/** What admission would do, decided on the evidence read now, before any write. */
export type PreparedAdmission =
  | {
      kind: "held";
      reason: string;
      /** The submission, when one exists. */
      submissionId: string | null;
      /**
       * Exactly the rows this refusal is about (review F7): the rows asked OF
       * THIS agreement. For a prospective source that is the asked rows inside
       * the basket, or only the row the basket was looked up from when the
       * refusal came before any basket was known — never rows of another
       * Shopify return.
       */
      requested: number[];
      /** The lines admission had expanded to before refusing; null when it refused before expanding. */
      expanded: number[] | null;
      /** Prospective: the rows the would-be legacy submission holds (its basket). */
      basket: number[];
      /** Every required read that came back without its evidence (review F1, Codex P0-1). */
      gaps: EvidenceGap[];
      /** Every evidence read admission made for this outcome, with its real window (Codex P2). */
      reads: EvidenceRead[];
      /** See `plan`. */
      acceptedDemand: DemandLine[];
      /**
       * True when the refusal came from a stock check that simulated
       * acceptance now (a prospective legacy submission whose stock read
       * failed); false for every other refusal.
       */
      stockSimulated: boolean;
      /** The hold that refuses it (blocking, or resolved by hand), by id (review F2); null for any other refusal. */
      holdId: string | null;
    }
  | {
      kind: "stock-short";
      submissionId: string | null;
      seenSeq: number;
      /** The hold that would be proposed: Amphora cannot cover the replacement. */
      short: ShortfallDetail;
      requested: number[];
      expanded: number[];
      basket: number[];
      /** True for a prospective source: the stock check simulates acceptance now. */
      stockSimulated: boolean;
      gaps: EvidenceGap[];
      reads: EvidenceRead[];
      acceptedDemand: DemandLine[];
    }
  | {
      kind: "plan";
      submissionId: string | null;
      /** The admission fence the writes would be conditioned on. */
      seenSeq: number;
      ops: NewOperation[];
      reverseFulfillment: Array<{ productsorder_id: number; rfo: string }>;
      requested: number[];
      /** The lines admitted: requested plus the exchange siblings `expandAdmission` adds. */
      expanded: number[];
      basket: number[];
      /** The operations the ledger already holds for the submission. */
      existing: Operation[];
      stockSimulated: boolean;
      /** Required reads that answered without their evidence even though a plan was made. */
      gaps: EvidenceGap[];
      reads: EvidenceRead[];
      /**
       * Prospective only: the open replacement demand the legacy submission
       * adds once `submissionForRow` records it — whatever admission then
       * decides (an accepted submission's demand stays open while it is held).
       * Empty for a persisted source (already in the ledger) and for a basket
       * that would not be recorded.
       */
      acceptedDemand: DemandLine[];
    };

type OrderRow = typeof orders.$inferSelect;

/**
 * The read part of admission: every check, every Shopify and Amphora read and
 * the plan `admit` would write, stopping before the writes. `admit` is this
 * plus `insertHold`/`insertAdmission`, so a preview and an armed run decide
 * the same thing on the same evidence.
 */
export type PrepareOptions = {
  /**
   * A preview's simulation of the armed run (Codex P1): the replacement demand
   * of prospective legacy submissions the simulated run accepted before this
   * one, in its acceptance order. The ledger does not hold them, so a
   * prospective stock check would otherwise reuse the units they promise.
   */
  simulatedDemand?: readonly DemandLine[];
  /**
   * Told of every evidence call as it ends (Codex P2), independently of how
   * the preparation ends: a preparation that throws after a read still
   * reports that read here. The outcome's own `reads` lists the same calls.
   */
  observe?: (read: EvidenceRead) => void;
};

export async function prepareAdmission(
  source: AgreementSource,
  requested: readonly number[],
  deps: LegacyDeps = appDeps,
  options: PrepareOptions = {}
): Promise<PreparedAdmission> {
  const asked = Array.from(new Set(requested)).sort((a, b) => a - b);
  if (source.kind === "prospective-legacy") return prepareProspective(source, asked, deps, options);

  const submissionId = source.submissionId;
  const held = (
    reason: string,
    basket: number[] = [],
    expanded: number[] | null = null,
    holdId: string | null = null
  ): PreparedAdmission => ({
    kind: "held",
    reason,
    submissionId,
    requested: asked,
    expanded,
    basket,
    gaps: [],
    reads: [],
    acceptedDemand: [],
    stockSimulated: false,
    holdId,
  });
  const loaded = await loadSubmission(submissionId);
  if (!loaded) return held("no-submission");
  const { submission, lines } = loaded;
  const basket = lines.map((l) => l.productsorderId);
  const heldIn = (reason: string, expanded: number[] | null = null, holdId: string | null = null) =>
    held(reason, basket, expanded, holdId);
  if (submission.state !== "accepted") return heldIn(`not-accepted:${submission.state}`);
  if (submission.holder === "cancellation") return heldIn("cancelling");
  // FX §#7 / A2: a hold blocks everything of the submission; one settled by
  // hand blocks it forever.
  const hold = await holdOf(submissionId);
  if (hold) {
    return heldIn(hold.resolution === "manual" ? `resolved-by-hand:${hold.id}` : `${hold.cause}:${hold.id}`, null, hold.id);
  }
  if (submission.holder === "manual") return heldIn("taken-by-hand");

  // Santi's approvals recorded with this submission (drizzle/0010).
  const approved = await approvalsOf(submissionId);
  const admitIds = expandAdmission(lines, asked, new Set(approved.keys()));
  // S3: the reconciliation found this line paid before the ledger, or left
  // it for a human. Either way no new obligation may be planned for it.
  const reconciled = await standingReconciliations(
    admitIds,
    new Map(Array.from(approved, ([po, a]) => [po, a.basis]))
  );
  if (reconciled.size > 0) {
    const [po, rec] = Array.from(reconciled)[0];
    return heldIn(`reconciliation-${rec.state}:${po}`, admitIds);
  }
  const existing = await operationsOf(submissionId);

  const [order] = await db.select().from(orders).where(eq(orders.id, submission.orderId));
  if (!order) return heldIn("no-order", admitIds);
  const rowList = admitIds.length
    ? await db.select().from(productsOrder).where(inArray(productsOrder.id, lines.map((l) => l.productsorderId)))
    : [];
  return planFromAgreement({
    submissionId,
    submission,
    lines,
    asked,
    admitIds,
    approved,
    existing,
    order,
    rowList,
    basket,
    coverage: (check) => exchangeCoverage(submission.id, check),
    stockSimulated: false,
    reads: [],
    observe: options.observe,
    acceptedDemand: [],
  });
}

/** The legacy submission `submissionForRow` would record, built in memory (D3). */
async function prepareProspective(
  source: { orderId: string; rowIds: readonly number[] },
  asked: number[],
  deps: LegacyDeps,
  options: PrepareOptions
): Promise<PreparedAdmission> {
  const first = source.rowIds[0];
  if (first === undefined) {
    return { kind: "held", reason: "nothing-requested", submissionId: null, requested: [], expanded: null, basket: [], gaps: [], reads: [], acceptedDemand: [], stockSimulated: false, holdId: null };
  }
  const found = await legacyBasketFor(source.orderId, first);
  // No basket yet: the refusal is about the row the basket was looked up from, and only it.
  if (!found.ok) {
    return { kind: "held", reason: found.held, submissionId: null, requested: [first], expanded: null, basket: [], gaps: [], reads: [], acceptedDemand: [], stockSimulated: false, holdId: null };
  }
  const basket = found.basket.map((r) => r.id).sort((a, b) => a - b);
  // From here on the agreement's membership is known: only the asked rows of this basket.
  const inBasket = asked.filter((id) => basket.includes(id));
  const reads: EvidenceRead[] = [];
  const built = await legacyTerms(found.order, found.basket, found.all, deps, (r) => {
    reads.push(r);
    options.observe?.(r);
  });
  if (!built.ok) {
    return {
      kind: "held",
      reason: built.held,
      submissionId: null,
      requested: inBasket,
      expanded: null,
      basket,
      gaps: built.unreadable ? [built.unreadable] : [],
      reads,
      acceptedDemand: [],
      stockSimulated: false,
      holdId: null,
    };
  }

  const a = built.terms.agreement;
  // The submission as legacySubmissionCtes would insert it: accepted,
  // provenance legacy, the column defaults for currency and the fence.
  const submission: SubmissionForAdmission = {
    id: `prospective-legacy:${source.orderId}:${basket.join(",")}`,
    orderId: found.order.id,
    state: "accepted",
    tender: built.terms.tender,
    currency: "EUR",
    residualCents: a.residualCents,
    holder: null,
    admissionSeq: 0,
    provenance: "legacy",
  };
  const lines: SubmissionLineRow[] = built.terms.lines.map((l) => ({
    productsorderId: l.productsorder_id,
    shopifyLineItemId: l.shopify_line_item_id,
    quantity: l.quantity,
    action: l.action,
    newVariantId: l.new_variant_id,
    payCents: l.pay_cents,
    stripeFundedCents: l.stripe_funded_cents,
    returnedCents: l.returned_cents,
    fulfillmentLineItemId: l.fulfillment_line_item_id,
    returnLineItemId: l.return_line_item_id,
    reverseFulfillmentLineItemId: null,
    settledAt: null,
  }));
  // Only the requested rows of this basket; the caller asks again for the rest.
  const admitIds = expandAdmission(lines, inBasket, new Set());
  return planFromAgreement({
    submissionId: null,
    submission,
    lines,
    asked: inBasket,
    admitIds,
    approved: new Map(),
    existing: [],
    order: found.order,
    rowList: found.all,
    basket,
    // Acceptance-time semantics (stockGate.ts acceptCoverage): the would-be
    // submission is the newest, so every open accepted promise is earlier.
    coverage: (check) => acceptCoverage(check, options.simulatedDemand ?? []),
    stockSimulated: true,
    reads,
    observe: options.observe,
    // What `openDemandWhere` (ledger.ts) will count for it once recorded: its CAMBIO lines.
    acceptedDemand: built.terms.lines
      .filter((l) => l.action === "CAMBIO")
      .map((l) => ({ variantGid: String(l.new_variant_id), quantity: l.quantity })),
  });
}

async function planFromAgreement(input: {
  /** The persisted submission's id; null for a prospective one (nothing to name). */
  submissionId: string | null;
  submission: SubmissionForAdmission;
  lines: SubmissionLineRow[];
  asked: number[];
  admitIds: number[];
  approved: ReadonlyMap<number, Approval>;
  existing: Operation[];
  order: OrderRow;
  rowList: Array<typeof productsOrder.$inferSelect>;
  basket: number[];
  coverage: (lines: Array<{ variantGid: string; quantity: number }>) => Promise<Assessment>;
  stockSimulated: boolean;
  /** Evidence reads already made for this agreement (a prospective one's legacy terms). */
  reads: EvidenceRead[];
  /** The caller's sink for every evidence call this makes (PrepareOptions.observe). */
  observe: ((read: EvidenceRead) => void) | undefined;
  acceptedDemand: DemandLine[];
}): Promise<PreparedAdmission> {
  const { submission, lines, admitIds, approved, existing, order } = input;
  const submissionId = input.submissionId;
  // Every required read's missing evidence, whatever admission then decides,
  // and every read's real window.
  const gaps: EvidenceGap[] = [];
  const reads: EvidenceRead[] = [...input.reads];
  const observe = (r: EvidenceRead) => {
    reads.push(r);
    input.observe?.(r);
  };
  const held = (reason: string, gap: EvidenceGap | null = null, stockSimulated = false): PreparedAdmission => ({
    kind: "held",
    reason,
    submissionId,
    requested: input.asked,
    expanded: admitIds,
    basket: input.basket,
    gaps: gap ? [...gaps, gap] : [...gaps],
    reads: [...reads],
    acceptedDemand: input.acceptedDemand,
    stockSimulated,
    holdId: null,
  });
  const rows = new Map(
    input.rowList.map((r) => [r.id, { returnId: r.return_id ?? null, transactionId: r.transaction_id ?? null }])
  );

  const returns = new Map<string, ReturnFacts>();
  for (const returnId of Array.from(new Set(admitIds.map((id) => rows.get(id)?.returnId).filter(Boolean))) as string[]) {
    const facts = await observed(observe, "shopify-return", [returnId], () => readReturnFacts(returnId), returnEvidence);
    if (!facts.ok) return held(`shopify-unreadable:${returnId}`, { source: "shopify-return", id: returnId, gap: "unreadable" });
    // Shopify answered without the return: the plan refuses it (as before);
    // the evidence is missing, and says so.
    if (facts.value) returns.set(returnId, facts.value);
    else gaps.push({ source: "shopify-return", id: returnId, gap: "missing" });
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
      // A cycle is a proven invalid relationship: complete evidence, a
      // decision, no gap. A failed database read of a link is evidence not
      // read. The armed refusal is the same hold either way.
      const root = await observed(observe, "db-payment-root", [String(order.id)], () => readPaymentRoot(order.id), (r) =>
        r.kind === "unreadable" ? "incomplete" : "complete"
      );
      if (root.kind === "proven-invalid") return held("root-unresolvable");
      if (root.kind === "unreadable") {
        return held("root-unresolvable", { source: "db-payment-root", id: String(order.id), gap: "unreadable" });
      }
      payingOrderId = root.orderId;
    } else {
      const parents = new Set(
        lines.map((l) => rows.get(l.productsorderId)?.transactionId).filter(Boolean) as string[]
      );
      if (parents.size !== 1) return held(`refund-parents:${parents.size}`);
      parent = Array.from(parents)[0];
    }
    const read = await observed(observe, "shopify-paying-order", [String(payingOrderId)], () => readPayingOrder(payingOrderId, parent), (r) =>
      r.ok && r.value ? "complete" : "incomplete"
    );
    if (!read.ok) {
      return held(`shopify-unreadable:order-${payingOrderId}`, {
        source: "shopify-paying-order",
        id: String(payingOrderId),
        gap: "unreadable",
      });
    }
    paying = read.value;
    if (!paying) gaps.push({ source: "shopify-paying-order", id: String(payingOrderId), gap: "missing" });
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
  if (!plan.ok) return held(plan.held);

  // FX §#4 (d): the replacement order is about to be planned — Amphora must
  // cover exactly the lines it freezes, net of earlier-accepted promises.
  const exchange = plan.ops.find((o) => o.kind === "exchange_order");
  if (exchange && exchange.request.kind === "exchange_order") {
    const lines = exchange.request.check.lines;
    const asked = Array.from(new Set(lines.map((l) => l.variantGid))).sort();
    const coverage = await observed(observe, "amphora-stock", asked, () => input.coverage(lines), (c) =>
      c.kind === "unreadable" ? "incomplete" : "complete"
    );
    if (coverage.kind === "unreadable") {
      return held(
        `stock-unreadable:${stockFailureReason(coverage.failure)}`,
        { source: "amphora-stock", variants: asked, gap: "unreadable", failure: coverage.failure },
        // The check that failed was the simulated one (Codex P1 provenance).
        input.stockSimulated
      );
    }
    if (coverage.kind === "short") {
      return {
        kind: "stock-short",
        submissionId,
        seenSeq: submission.admissionSeq,
        short: coverage.short,
        requested: input.asked,
        expanded: admitIds,
        basket: input.basket,
        stockSimulated: input.stockSimulated,
        gaps,
        reads,
        acceptedDemand: input.acceptedDemand,
      };
    }
  }

  return {
    kind: "plan",
    submissionId,
    seenSeq: submission.admissionSeq,
    ops: plan.ops,
    reverseFulfillment: plan.reverseFulfillment,
    requested: input.asked,
    expanded: admitIds,
    basket: input.basket,
    existing,
    stockSimulated: input.stockSimulated,
    gaps,
    reads,
    acceptedDemand: input.acceptedDemand,
  };
}

export async function admit(cap: WriteCapability, submissionId: string, requested: readonly number[]): Promise<AdmitOutcome> {
  // One retry on a lost admission_seq race; a cancellation is final.
  for (let round = 0; round < 2; round += 1) {
    const prepared = await prepareAdmission({ kind: "persisted", submissionId }, requested);
    if (prepared.kind === "held") return { ok: false, held: prepared.reason };
    if (prepared.kind === "stock-short") {
      // FX §#4 (d): short → a hold and its alert on the admission fence.
      const recorded = await insertHold(cap, {
        submissionId,
        seenSeq: prepared.seenSeq,
        short: prepared.short,
      });
      if (recorded.held) return { ok: false, held: `stock-short:${recorded.holdId}` };
      continue; // the fence moved: read again
    }

    const written = await insertAdmission(cap, {
      submissionId,
      seenSeq: prepared.seenSeq,
      ops: prepared.ops,
      reverseFulfillment: prepared.reverseFulfillment,
    });
    if (written.admitted) return { ok: true, admitted: prepared.expanded };
  }
  const after = await loadSubmission(submissionId);
  if (after?.submission.holder === "cancellation") return { ok: false, held: "cancelling" };
  return { ok: false, held: "admission-contended" };
}
