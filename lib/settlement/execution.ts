// Whether THIS settlement run would execute an existing operation (Codex P1,
// "readiness still overstates executable work"). Read-only and pure.
//
// Two inputs, kept apart:
//   * the shared dependency readiness (lib/settlement/readiness.ts, the
//     predicate settleSubmission uses to pick what to run), with the pass each
//     op first runs in;
//   * the ledger's own execution eligibility (lib/settlement/ledger.ts
//     `ExecutionEligibility`, read with the SQL `claim` uses): blocking holds,
//     the holder, and frozen shapes `claim` refuses.
//
// `admit` refuses a submission that is not accepted, has a blocking hold or
// is taken by hand, so none of its operations runs. Otherwise the run claims
// ready operations pass by pass, in ledger order (created_at, scope_key —
// `operationsOf`); the first claim of an operation in a legacy shape opens a
// `legacy-plan` hold, which blocks every later claim of the submission.
//
// NOT "use server".
import { scheduleOf, type Readiness } from "./readiness";
import type { ExecutionEligibility } from "./ledger";
import type { Operation } from "./types";

type Op = Pick<Operation, "id" | "state" | "after" | "dispatchedAt" | "leaseUntil"> & { eligibility: ExecutionEligibility };

export type ExecutionRefusal =
  | { kind: "not-accepted"; submissionState: string }
  | { kind: "blocking-hold"; holdIds: string[] }
  | { kind: "taken-by-hand" }
  | { kind: "legacy-shape" }
  | { kind: "legacy-plan-hold"; openedBy: string };

/**
 *   runs-now               — this run claims and sends it in its first pass;
 *   runs-after-predecessor — this run claims it once its predecessor succeeds in the same run;
 *   waits-on-predecessor   — its predecessor cannot finish in this run;
 *   not-claimable          — its own state is not claimable (done, unresolved, in flight, void);
 *   refused                — claimable, but admission or the ledger refuses it (see `refusal`).
 */
export type Execution = "runs-now" | "runs-after-predecessor" | "waits-on-predecessor" | "not-claimable" | "refused";

export type ExecutionVerdict = { readiness: Readiness; execution: Execution; refusal: ExecutionRefusal | null };

/** The operations of ONE submission, in ledger order. */
export function executionOf(ops: readonly Op[], submissionState: string, nowMs: number): Map<string, ExecutionVerdict> {
  const schedule = scheduleOf(ops, nowMs);
  const out = new Map<string, ExecutionVerdict>();
  // Submission-level refusals: `admit` refuses before any operation runs.
  const eligibility = ops[0]?.eligibility;
  const submissionRefusal: ExecutionRefusal | null =
    submissionState !== "accepted"
      ? { kind: "not-accepted", submissionState }
      : eligibility && eligibility.blockingHolds.length > 0
        ? { kind: "blocking-hold", holdIds: eligibility.blockingHolds.map((h) => h.id) }
        : eligibility?.holder === "manual"
          ? { kind: "taken-by-hand" }
          : null;

  const runnable: Array<{ op: Op; pass: number; index: number }> = [];
  ops.forEach((op, index) => {
    const { readiness, pass } = schedule.get(op.id)!;
    if (readiness === "not-runnable") out.set(op.id, { readiness, execution: "not-claimable", refusal: null });
    else if (submissionRefusal) out.set(op.id, { readiness, execution: "refused", refusal: submissionRefusal });
    else if (readiness === "dependency-blocked") out.set(op.id, { readiness, execution: "waits-on-predecessor", refusal: null });
    else runnable.push({ op, pass: pass!, index });
  });

  // The run's claim order: pass by pass, ledger order within a pass.
  runnable.sort((a, b) => a.pass - b.pass || a.index - b.index);
  const sent = new Set<string>();
  let holdOpenedBy: string | null = null;
  for (const { op, pass } of runnable) {
    const readiness = schedule.get(op.id)!.readiness;
    if (pass > 0 && !sent.has(op.after!)) {
      out.set(op.id, { readiness, execution: "waits-on-predecessor", refusal: null });
    } else if (holdOpenedBy) {
      out.set(op.id, { readiness, execution: "refused", refusal: { kind: "legacy-plan-hold", openedBy: holdOpenedBy } });
    } else if (op.eligibility.legacyShape) {
      holdOpenedBy = op.id;
      out.set(op.id, { readiness, execution: "refused", refusal: { kind: "legacy-shape" } });
    } else {
      sent.add(op.id);
      out.set(op.id, { readiness, execution: pass === 0 ? "runs-now" : "runs-after-predecessor", refusal: null });
    }
  }
  return out;
}
