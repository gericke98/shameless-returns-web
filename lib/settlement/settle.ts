// L8 — settlement executes the agreement, and reports truthfully.
//
// `settleSubmission` = admit, then run each admitted operation in dependency
// order within the caller's budget, then report one status per line from the
// ledger itself — never from what this call believes it did.
//
// Entry points (L7): the dashboard (`validateReturn`, admin-gated in addition
// to this), the auto-approve cron (gated by decideAutoApprove), and recovery
// (`run` only). Nothing else reaches `send`.
//
// NOT "use server".
import { randomUUID } from "node:crypto";
import { admit, renderRefusal } from "./admission";
import { loadSubmission, operationsOf, type ObservationAuthority } from "./ledger";
import { run } from "./run";
import { readyNow, SETTLE_PASSES } from "./readiness";
import type { LineStatus, Operation } from "./types";
import type { VerifiedOrderId, WriteCapability } from "@/lib/server/identity";
import { BudgetExhausted, type Budget } from "@/lib/budget";

export type SettleReport = {
  submissionId: string;
  /** Status of every line admitted (or asked for, when admission held). */
  lines: Array<{ productsorderId: number; status: LineStatus }>;
};

const MONEY_KINDS = new Set(["process_refund", "gift_card", "root_refund"]);


export function lineStatus(
  productsorderId: number,
  settledAt: Date | null,
  ops: Operation[]
): LineStatus {
  if (settledAt) return { kind: "paid" };
  const mine = ops.filter((o) => o.members.includes(productsorderId));
  if (mine.length === 0) return { kind: "not-admitted" };
  if (mine.some((o) => o.state === "unresolved")) return { kind: "unresolved" };
  const rejected = mine.find((o) => o.state === "rejected");
  if (rejected) return { kind: "rejected", opKind: rejected.kind };
  const money = mine.filter((o) => MONEY_KINDS.has(o.kind));
  if (money.every((o) => o.state === "done")) return { kind: "goods-pending" };
  return { kind: "in-flight" };
}

/** The status as the dashboard has always shown it — presentation only. */
export function renderLineStatus(s: LineStatus): string {
  switch (s.kind) {
    case "paid":
    case "goods-pending":
    case "in-flight":
    case "unresolved":
      return s.kind;
    case "not-admitted":
      return "held:not-admitted";
    case "rejected":
      return `held:rejected:${s.opKind}`;
    case "refused":
      return `held:${renderRefusal(s.refusal)}`;
  }
}

export async function settleSubmission(
  cap: WriteCapability,
  submissionId: string,
  productsorderIds: readonly number[],
  /**
   * `budget` (F4-3 R2-9): the caller's one Budget, through admission (Shopify
   * and stock reads) and every operation dispatch; once spent nothing new
   * starts — what was admitted and not run is recovery's.
   * `authority` (F1): an automatic gate's observation; manual paths pass none.
   * `mintOrder` (R3-2): the caller's credential for the submission's order,
   * to start the stock-hold releases admission inserted, after its commit.
   */
  options: {
    deadline?: number;
    me?: string;
    budget?: Budget;
    authority?: ObservationAuthority;
    mintOrder?: (orderId: string) => VerifiedOrderId;
  } = {}
): Promise<SettleReport> {
  const admitted = await admit(cap, submissionId, productsorderIds, options.budget, options.authority, options.mintOrder);
  if (!admitted.ok) {
    return {
      submissionId,
      lines: productsorderIds.map((id) => ({ productsorderId: id, status: { kind: "refused", refusal: admitted.refusal } })),
    };
  }
  return executeAdmission(cap, submissionId, admitted.admitted, options);
}

/**
 * Run a COMMITTED admission's operations in dependency order within the
 * caller's budget, then report one status per admitted line from the ledger
 * itself — never from what this call believes it did. Called only after the
 * admission's commit is known (D2-A: the cap was counted at commit).
 */
export async function executeAdmission(
  cap: WriteCapability,
  submissionId: string,
  admittedLines: readonly number[],
  options: { deadline?: number; me?: string; budget?: Budget } = {}
): Promise<SettleReport> {
  const me = options.me ?? randomUUID();
  const budget = options.budget;
  // Dependencies first: an op whose `after` just finished becomes runnable on
  // the next pass. Bounded by the op count, so a refusal cannot loop.
  const tried = new Set<string>();
  // The readiness predicate is shared (lib/settlement/readiness.ts).
  let spent = false;
  for (let pass = 0; pass < SETTLE_PASSES && !spent; pass += 1) {
    const ops = await operationsOf(submissionId);
    const next = readyNow(ops, Date.now()).filter((o) => !tried.has(o.id));
    if (next.length === 0) break;
    for (const op of next) {
      if (options.deadline && Date.now() >= options.deadline) break;
      if (budget?.exhausted()) {
        spent = true;
        break;
      }
      tried.add(op.id);
      try {
        await run(cap, op.id, me, budget);
      } catch (error) {
        // Asked before the claim: this op was not claimed, nothing was sent.
        if (!(error instanceof BudgetExhausted)) throw error;
        spent = true;
        break;
      }
    }
  }

  const loaded = await loadSubmission(submissionId);
  const ops = await operationsOf(submissionId);
  const settled = new Map((loaded?.lines ?? []).map((l) => [l.productsorderId, l.settledAt]));
  return {
    submissionId,
    lines: admittedLines.map((id) => ({
      productsorderId: id,
      status: lineStatus(id, settled.get(id) ?? null, ops),
    })),
  };
}
