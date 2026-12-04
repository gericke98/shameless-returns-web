import "server-only";
// The durable ops-alert outbox. NOT a server action, for the same reason as
// actions/opsAlert.ts: an exported action taking `subject`/`body` is an
// unauthenticated endpoint that emails ops.
//
// Producers enqueue with an explicit dedupe key; `/api/cron/ops-alerts`
// dispatches, on its own schedule and budget, so delivery never waits on a
// producer's own work succeeding. A row is
// delivered only when Postmark accepts it, so an outage or a crash delays an
// alert and never loses it. A producer that re-detects the same condition on
// every run re-enqueues the same key, which is a no-op.
import {
  claimPendingOpsAlerts,
  insertOpsAlert,
  markOpsAlertAccepted,
  markOpsAlertFailed,
} from "@/db/opsAlerts";
import { opsAlertInsert, type OpsAlert } from "@/db/opsAlertInsert";
import type { SQL } from "drizzle-orm";
import { alertOps, sendOpsAlert } from "./opsAlert";
import { describeError } from "@/lib/describeError";

/** Rows sent per dispatch. Bounds a Postmark outage to ~5 × 5 s of a cron's
 *  budget; the rest wait for the next run. */
export const OPS_ALERT_DISPATCH_LIMIT = 5;

/** Record an alert for delivery. True if it is new, false if the key exists. */
export async function enqueueOpsAlert(alert: OpsAlert): Promise<boolean> {
  const inserted = await insertOpsAlert(alert);
  if (inserted) noteQueued(alert);
  return inserted;
}

/**
 * The SAME enqueue as one statement, for a producer whose alert must commit
 * with the change it reports — in its own transaction, or in one statement
 * with `onlyIf` over a data-modifying CTE — so a crash between the two can
 * never leave the change without its alert (F4-1 T7 review, Codex #1). Rows
 * `[{ id }]` when queued; call `noteQueued` then.
 */
export function opsAlertStatement(alert: OpsAlert, onlyIf?: SQL): SQL {
  return opsAlertInsert(alert, onlyIf);
}

/** The log line every queued alert gets. */
export function noteQueued(alert: Pick<OpsAlert, "dedupeKey" | "subject">): void {
  console.error(`[ops] queued ${alert.dedupeKey}: ${alert.subject}`);
}

/**
 * Enqueue several, never throwing, so one failed insert cannot stop a cron.
 *
 * A failed insert is not durable, so it is not silent either: the same alert
 * goes out best effort through `alertOps` right away, and the count is
 * returned for the caller's report. A producer that still sees the condition
 * on its next run queues it again.
 */
export async function enqueueOpsAlerts(
  alerts: Array<{ dedupeKey: string; subject: string; body: string }>
): Promise<{ failed: number }> {
  let failed = 0;
  for (const alert of alerts) {
    try {
      await enqueueOpsAlert(alert);
    } catch (error: any) {
      failed += 1;
      const detail = describeError(error);
      console.error(`[ops-outbox] could not queue ${alert.dedupeKey}:`, detail);
      await alertOps(
        alert.subject,
        `${alert.body}\n\n(Sent directly: queuing this alert failed with "${detail}", so it will not be retried.)`
      );
    }
  }
  return { failed };
}

/** Try to deliver what is pending. Failures stay pending for the next run. */
export async function dispatchOpsAlerts(
  limit: number = OPS_ALERT_DISPATCH_LIMIT
): Promise<{ sent: number; failed: number }> {
  const claimed = await claimPendingOpsAlerts(limit);
  let sent = 0;
  let failed = 0;

  for (const alert of claimed) {
    const result = await sendOpsAlert(alert.subject, alert.body);
    if (result.ok) {
      await markOpsAlertAccepted(alert.id);
      sent += 1;
    } else {
      // Not configured or rejected, the row stays pending: an environment
      // without Postmark delays alerts, it never drops them.
      console.error(`[ops-outbox] ${alert.dedupeKey} not accepted (${result.reason}): ${result.error}`);
      await markOpsAlertFailed(alert.id, result.error);
      failed += 1;
    }
  }

  return { sent, failed };
}
