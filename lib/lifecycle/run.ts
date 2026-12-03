import "server-only";
// Run identity (F4 plan rev 4 R1).
//
// A submission's lifecycle is owned by ONE Workflow run per generation. The
// start token `submission:<id>:g<n>` makes a duplicate start for the same
// generation return the existing run (HookConflictError) — but Workflow
// releases a token when its run ends (proven in F4-0, run B), so the token alone
// cannot stop a second run after the first ended. That is what the generation
// is for: recovery moves it n → n+1 with a compare-and-set, and the effect
// engine only lets the CURRENT generation claim an effect. Two generations can
// never dispatch one effect.
import { sql } from "drizzle-orm";
import { getRun, resumeHook, start } from "workflow/api";
import { HookConflictError, HookNotFoundError } from "workflow/errors";
import { readQuery, writeDb } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { returnLifecycle } from "@/workflows/returnLifecycle";
import { effectDispatch } from "@/workflows/effectDispatch";
import { effectToken, lifecycleToken } from "./lanes";

export { lifecycleToken };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/**
 * Start (or find) the run for this generation and record it — only while the
 * submission still names this generation. Safe to call any number of times.
 */
export async function startLifecycle(
  job: VerifiedOrderId,
  submissionId: string,
  generation: number
): Promise<{ runId: string; recorded: boolean }> {
  let runId: string;
  try {
    const run = await start(returnLifecycle, [{ submissionId, orderId: job as string, generation }], {
      experimental_hook: { token: lifecycleToken(submissionId, generation) },
    });
    runId = run.runId;
  } catch (error) {
    if (!HookConflictError.is(error) || !error.conflictingRunId) throw error;
    runId = error.conflictingRunId;
  }
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE return_submissions
         SET workflow_run_id = ${runId}
       WHERE id = ${submissionId} AND order_id = ${job}
         AND lifecycle_generation = ${generation}
         AND (workflow_run_id IS NULL OR workflow_run_id = ${runId})
      RETURNING id`)
  );
  return { runId, recorded: rows.length === 1 };
}

/** n → n+1, only from n. Null when another caller moved it first. */
export async function advanceGeneration(job: VerifiedOrderId, submissionId: string, from: number): Promise<number | null> {
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE return_submissions
         SET lifecycle_generation = ${from + 1}, workflow_run_id = NULL
       WHERE id = ${submissionId} AND order_id = ${job} AND lifecycle_generation = ${from}
      RETURNING lifecycle_generation`)
  );
  return rows.length === 1 ? Number(rows[0].lifecycle_generation) : null;
}

export type RunState = "none" | "pending" | "running" | "completed" | "failed" | "cancelled";

/** The recorded run's status, read from Workflow. */
export async function lifecycleRunState(submissionId: string, orderId: string): Promise<{ generation: number; state: RunState }> {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT lifecycle_generation, workflow_run_id FROM return_submissions
       WHERE id = ${submissionId} AND order_id = ${orderId}`)
  );
  if (!row) throw new Error(`no submission ${submissionId} for order ${orderId}`);
  if (!row.workflow_run_id) return { generation: Number(row.lifecycle_generation), state: "none" };
  const status = await getRun(String(row.workflow_run_id)).status;
  return { generation: Number(row.lifecycle_generation), state: status as RunState };
}

/**
 * T7 §4 producer contract: wake the lifecycle of a SELF submission whose
 * tracking attempt the caller has ALREADY committed `verified`. Reads the
 * current generation after that commit, then resumes its run's start Hook
 * (which is the run's tracking hook) with the attempt id:
 *   - the generation's run is admitted: the start Hook keeps the payload, even
 *     before the run opens it;
 *   - it is not admitted yet, or has ended: `HookNotFoundError` — success, no
 *     run is alive, and any run admitted later reads Postgres after the commit.
 * Used by the F4-2 tracking writer, and by lifecycle recovery to re-wake a
 * running SELF run from the data if a producer died between commit and resume.
 */
export async function wakeLifecycle(
  job: VerifiedOrderId,
  submissionId: string,
  attemptId: string
): Promise<{ woken: boolean; generation: number }> {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT lifecycle_generation FROM return_submissions WHERE id = ${submissionId} AND order_id = ${job}`)
  );
  if (!row) throw new Error(`no submission ${submissionId} for order ${job as string}`);
  const generation = Number(row.lifecycle_generation);
  try {
    await resumeHook(lifecycleToken(submissionId, generation), { attemptId });
    return { woken: true, generation };
  } catch (error) {
    if (HookNotFoundError.is(error)) return { woken: false, generation };
    throw error;
  }
}

/**
 * F4-2 §1: start (or find) the executor of ONE unplanned effect — after the
 * commit that inserted it or made it runnable. The effect id is the start
 * token: a duplicate start while the run lives returns that run
 * (HookConflictError); once it has ended, a new run only reads the outcome the
 * row already holds (lib/lifecycle/dispatch.ts). Safe to call any number of times.
 */
export async function startEffectDispatch(job: VerifiedOrderId, effectId: string): Promise<{ runId: string }> {
  try {
    const run = await start(effectDispatch, [{ effectId, orderId: job as string }], {
      experimental_hook: { token: effectToken(effectId) },
    });
    return { runId: run.runId };
  } catch (error) {
    if (!HookConflictError.is(error) || !error.conflictingRunId) throw error;
    return { runId: error.conflictingRunId };
  }
}
