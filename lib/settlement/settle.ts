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
import { admit } from "./admission";
import { loadSubmission, operationsOf, type ObservationAuthority } from "./ledger";
import { run } from "./run";
import type { LineStatus, Operation } from "./types";
import type { VerifiedOrderId, WriteCapability } from "@/lib/server/identity";
import { BudgetExhausted, type Budget } from "@/lib/budget";

export type SettleReport = {
  submissionId: string;
  /** Status of every line admitted (or asked for, when admission held). */
  lines: Array<{ productsorderId: number; status: LineStatus }>;
};

const MONEY_KINDS = new Set(["process_refund", "gift_card", "root_refund"]);

/** Ops ready to run now, dependencies first. */
function runnable(ops: Operation[]): Operation[] {
  const done = new Set(ops.filter((o) => o.state === "done").map((o) => o.id));
  const ready = (o: Operation) => !o.after || done.has(o.after);
  return ops.filter(
    (o) =>
      (o.state === "pending" || o.state === "rejected" ||
        // An expired claim that never dispatched. One that did is recovery's,
        // through evidence and replay — never a fresh send.
        (o.state === "claimed" && !o.dispatchedAt && !!o.leaseUntil && o.leaseUntil.getTime() < Date.now())) &&
      ready(o)
  );
}

export function lineStatus(
  productsorderId: number,
  settledAt: Date | null,
  ops: Operation[]
): LineStatus {
  if (settledAt) return "paid";
  const mine = ops.filter((o) => o.members.includes(productsorderId));
  if (mine.length === 0) return "held:not-admitted";
  if (mine.some((o) => o.state === "unresolved")) return "unresolved";
  const rejected = mine.find((o) => o.state === "rejected");
  if (rejected) return `held:rejected:${rejected.kind}`;
  const money = mine.filter((o) => MONEY_KINDS.has(o.kind));
  if (money.every((o) => o.state === "done")) return "goods-pending";
  return "in-flight";
}

export async function settleSubmission(
  cap: WriteCapability,
  submissionId: string,
  productsorderIds: readonly number[],
  /**
   * `budget` (F4-3 R2-9): the caller's one Budget, through admission (Shopify
   * and stock reads) and every operation dispatch; once spent nothing new
   * starts — what was admitted and not run is recovery's.
   */
  /**
   * `authority` (F1): the automatic gate's observation — the fact_version of
   * every parcel it approved. Admission refuses `observation-changed` when the
   * locked registration no longer matches it. Manual paths pass none and keep
   * the stored-count rule.
   */
  /**
   * `mintOrder` (exchange reservation plan R3-2): the caller's credential for
   * the submission's order, to start the stock-hold releases admission
   * inserted right after its commit (else lifecycle recovery starts them).
   */
  options: {
    deadline?: number;
    me?: string;
    budget?: Budget;
    authority?: ObservationAuthority;
    mintOrder?: (orderId: string) => VerifiedOrderId;
  } = {}
): Promise<SettleReport> {
  const me = options.me ?? randomUUID();
  const budget = options.budget;
  const admitted = await admit(cap, submissionId, productsorderIds, budget, options.authority, options.mintOrder);
  if (!admitted.ok) {
    return {
      submissionId,
      lines: productsorderIds.map((id) => ({ productsorderId: id, status: `held:${admitted.held}` as LineStatus })),
    };
  }

  // Dependencies first: an op whose `after` just finished becomes runnable on
  // the next pass. Bounded by the op count, so a refusal cannot loop.
  const tried = new Set<string>();
  let spent = false;
  for (let pass = 0; pass < 4 && !spent; pass += 1) {
    const ops = await operationsOf(submissionId);
    const next = runnable(ops).filter((o) => !tried.has(o.id));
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
    lines: admitted.admitted.map((id) => ({
      productsorderId: id,
      status: lineStatus(id, settled.get(id) ?? null, ops),
    })),
  };
}
