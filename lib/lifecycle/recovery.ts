import "server-only";
// Lifecycle recovery (F4 plan R1, breakdown B5 + B7): the first phase of
// settlement-recovery.
//
// A submission's lifecycle is restarted when, and only when, the DATA says it is
// unfinished and nothing is moving it:
//   - unfinished: a planned effect is still undispatched/dispatched, or a SELF
//     shipment has no confirmed approval yet;
//   - not blocked: no effect waits for a human (unknown, rejected, or resolved
//     as rejected) — restarting those would only stop again (B7);
//   - nothing moving it: no run recorded for the current generation, or that run
//     has ended (completed, failed, cancelled).
// A recorded run that ended moves the generation n → n+1 (CAS) before the new
// run starts, so the old run — if it were somehow still alive — can no longer
// claim an effect. Never by run outcome alone: a run that "completed" because a
// human was needed is blocked by its effect rows, not by how it ended.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { lifecycleMayDispatch } from "@/lib/submissionStates";
import { advanceGeneration, lifecycleRunState, startLifecycle } from "./run";

/** Leave a fresh submission to the request that is starting it. */
const GRACE = "2 minutes";

export type LifecycleRecoveryReport = {
  started: Array<{ submission: string; generation: number }>;
  running: number;
  failedToStart: Array<{ submission: string; error: string }>;
  budgetExhausted: boolean;
};

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** Submissions whose lifecycle is unfinished and not waiting for a human. */
async function unfinishedLifecycles(limit: number) {
  return rowsOf(
    await readQuery(sql`
      SELECT s.id, s.order_id
        FROM return_submissions s
        JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
       WHERE ${lifecycleMayDispatch(sql`s`)}
         AND s.processing_at < now() - ${GRACE}::interval
         AND (
           EXISTS (SELECT 1 FROM shipment_effects e
                    WHERE e.shipment_id = sh.id AND e.seq IS NOT NULL
                      AND e.state IN ('undispatched', 'dispatched'))
           OR (sh.method = 'SELF' AND NOT EXISTS (
                 SELECT 1 FROM shipment_effects e
                  WHERE e.shipment_id = sh.id AND e.kind = 'amphora_approve'
                    AND (e.state = 'confirmed' OR (e.state = 'resolved' AND e.resolution = 'confirmed'))))
         )
         AND NOT EXISTS (
           SELECT 1 FROM shipment_effects e
            WHERE e.shipment_id = sh.id
              AND (e.state IN ('unknown', 'rejected') OR (e.state = 'resolved' AND e.resolution = 'rejected')))
       ORDER BY s.processing_at
       LIMIT ${limit}`)
  ).map((r) => ({ submissionId: String(r.id), orderId: String(r.order_id) }));
}

/**
 * `mint` is the caller's (the cron route's) credential for one order: identity
 * is minted only at the allowed entry points (F1 boundary), never in lib/.
 */
export async function recoverLifecycles(
  mint: (orderId: string) => VerifiedOrderId,
  options: { deadline: number; limit?: number }
): Promise<LifecycleRecoveryReport> {
  const report: LifecycleRecoveryReport = { started: [], running: 0, failedToStart: [], budgetExhausted: false };

  for (const { submissionId, orderId } of await unfinishedLifecycles(options.limit ?? 50)) {
    if (Date.now() >= options.deadline) {
      report.budgetExhausted = true;
      break;
    }
    const job = mint(orderId);
    try {
      const { generation, state } = await lifecycleRunState(submissionId, orderId);
      if (state === "pending" || state === "running") {
        report.running++;
        continue;
      }
      // No run recorded: the start never happened or was never recorded, so
      // this generation's token is still the one to use (idempotent).
      // A recorded run that ended: the next generation.
      const next = state === "none" ? generation : await advanceGeneration(job, submissionId, generation);
      if (next === null) continue; // someone else moved it first
      await startLifecycle(job, submissionId, next);
      report.started.push({ submission: submissionId, generation: next });
    } catch (error) {
      report.failedToStart.push({ submission: submissionId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  if (report.failedToStart.length > 0) {
    await enqueueOpsAlert({
      dedupeKey: `lifecycle-recovery-failed:${new Date().toISOString().slice(0, 13)}`,
      subject: `[returns] RETURN LIFECYCLE COULD NOT BE RESTARTED — ${report.failedToStart.length} submission(s)`,
      body: [
        `Recovery found returns whose lifecycle is unfinished and could not start it.`,
        `It retries every 15 minutes; this alert repeats at most hourly.`,
        ``,
        ...report.failedToStart.map((f) => `  ${f.submission}: ${f.error}`),
      ].join("\n"),
    });
  }
  return report;
}
