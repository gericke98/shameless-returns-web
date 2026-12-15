// Whether settlement would run an operation (Codex P1, "runnable existing
// ops"): ONE predicate, used by `settleSubmission` (lib/settlement/settle.ts)
// to pick what to run and by the preview (lib/server/autoApprovePreview.ts)
// to say what an armed run would execute. The ledger's `claim`
// (lib/settlement/ledger.ts) enforces the same conditions in SQL — the op's
// state, its predecessor done — plus the submission-level ones (no blocking
// hold, not taken by hand), which admission refuses on before any op runs.
//
// NOT "use server". Pure.
import type { Operation } from "./types";

type Op = Pick<Operation, "id" | "state" | "after" | "dispatchedAt" | "leaseUntil">;

/** How many passes settleSubmission makes: a dependency chain deeper than this does not finish in one run. */
export const SETTLE_PASSES = 4;

/**
 * Its own state lets a run claim it: pending, rejected, or an expired claim
 * that never dispatched. One that dispatched is recovery's, through evidence
 * and replay — never a fresh send.
 */
export function claimableState(o: Op, nowMs: number): boolean {
  return (
    o.state === "pending" ||
    o.state === "rejected" ||
    (o.state === "claimed" && !o.dispatchedAt && !!o.leaseUntil && o.leaseUntil.getTime() < nowMs)
  );
}

/**
 *   ready              — claimable, and its predecessor (if any) is done: a run executes it now;
 *   after-predecessor  — claimable, waiting on a predecessor that is itself ready or
 *                        after-predecessor within SETTLE_PASSES: it runs in the same
 *                        settlement only if that predecessor succeeds;
 *   dependency-blocked — claimable, but its predecessor cannot finish in this run (in
 *                        flight, unresolved, void, not claimable, or not among the ops);
 *   not-runnable       — its own state is not claimable.
 */
export type Readiness = "ready" | "after-predecessor" | "dependency-blocked" | "not-runnable";

/**
 * The pass of a settlement each op can first run in, with its readiness
 * (`pass` is null unless ready or after-predecessor). `readinessOf` is this
 * without the pass; the preview's execution simulation
 * (lib/settlement/execution.ts) also needs the order a run claims them in.
 */
export function scheduleOf(ops: readonly Op[], nowMs: number): Map<string, { readiness: Readiness; pass: number | null }> {
  const byId = new Map(ops.map((o) => [o.id, o]));
  const out = new Map<string, { readiness: Readiness; pass: number | null }>();
  for (const o of ops) {
    if (!claimableState(o, nowMs)) out.set(o.id, { readiness: "not-runnable", pass: null });
    else if (!o.after || byId.get(o.after)?.state === "done") out.set(o.id, { readiness: "ready", pass: 0 });
  }
  // Each pass promotes ops whose predecessor can run one pass earlier.
  for (let pass = 1; pass < SETTLE_PASSES; pass += 1) {
    for (const o of ops) {
      if (out.has(o.id) || !o.after) continue;
      if (out.get(o.after)?.pass === pass - 1) out.set(o.id, { readiness: "after-predecessor", pass });
    }
  }
  for (const o of ops) if (!out.has(o.id)) out.set(o.id, { readiness: "dependency-blocked", pass: null });
  return out;
}

export function readinessOf(ops: readonly Op[], nowMs: number): Map<string, Readiness> {
  return new Map(Array.from(scheduleOf(ops, nowMs), ([id, s]) => [id, s.readiness]));
}

/** Ops ready to run now, dependencies first: what one settle pass runs. */
export function readyNow<T extends Op>(ops: readonly T[], nowMs: number): T[] {
  const readiness = readinessOf(ops, nowMs);
  return ops.filter((o) => readiness.get(o.id) === "ready");
}
