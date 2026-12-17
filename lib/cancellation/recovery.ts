import "server-only";
// K1: settlement-recovery resumes every cancel command nobody is moving
// (lib/cancellation/commands.ts), whichever path opened it:
//
//   dispatched past its send fence  → `unknown`, alerted; never sent again.
//   confirmed                       → its follow-up, by kind: the customer's
//                                     (lib/cancellation/customer.ts) or the
//                                     registration cancel's (lib/parcels/ops.ts).
//                                     The refunds are owed already (the
//                                     confirmation made them so); the ledger
//                                     sends them.
//   customer-cancel undispatched    → `refused` (obligations void, hold
//     past its send fence             released): the customer's request died
//                                     between its claim and its send, and
//                                     nothing was sent to Amphora. The
//                                     customer may ask again. An operator's
//                                     undispatched `amphora_cancel` is the
//                                     operator's to re-run (`cancel`), and is
//                                     left as it is.
//   unknown                         → a human's (resolve-cancel); untouched.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { SystemTarget, VerifiedOrderId } from "@/lib/server/identity";
import { SEND_FENCE_SECONDS } from "@/lib/lifecycle/effects";
import { describeError } from "@/lib/describeError";
import { followUpRegistrationCancel, type CancelProviders } from "@/lib/parcels/ops";
import { recordCancelEnded, recordCancelUnknown, type CancelCommand } from "./commands";
import { followUpCustomerCancel, type CustomerFollowUps } from "./customer";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type CancelRecoveryDeps = {
  /** The order a command names, minted by the cron route (rule 4). */
  mintOrder(orderId: string): VerifiedOrderId;
  registration: CancelProviders;
  customer: CustomerFollowUps;
};

export type CancelRecoveryRun = { command: string; kind: string; from: string; result: string };

/**
 * Every cancel command not finished, with its fences — the ONE selection
 * `recoverCancelCommands` runs on and the pre-arm report reads (R2-9). Read-only.
 */
export async function openCancelCommands(): Promise<any[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT c.*,
             COALESCE(c.dispatched_at + make_interval(secs => ${SEND_FENCE_SECONDS}) <= now(), false) AS sent_past_fence,
             c.created_at + make_interval(secs => ${SEND_FENCE_SECONDS}) <= now() AS created_past_fence
        FROM registration_commands c
       WHERE c.state IN ('undispatched', 'dispatched', 'confirmed')
       ORDER BY c.created_at, c.id`)
  );
}

export async function recoverCancelCommands(
  job: SystemTarget,
  deps: CancelRecoveryDeps,
  options: { deadline: number }
): Promise<{ runs: CancelRecoveryRun[]; budgetExhausted: boolean }> {
  const rows = await openCancelCommands();
  const runs: CancelRecoveryRun[] = [];
  for (const row of rows) {
    if (Date.now() >= options.deadline) return { runs, budgetExhausted: true };
    const command: CancelCommand & Record<string, any> = {
      ...row,
      id: String(row.id),
      order_id: String(row.order_id),
      registration_id: String(row.registration_id),
      members: (row.members ?? []).map(String),
      payments: row.payments ? row.payments.map(String) : null,
    };
    const run = (result: string) => runs.push({ command: command.id, kind: command.kind, from: command.state, result });
    try {
      if (command.state === "dispatched") {
        if (row.sent_past_fence !== true) continue;
        const moved = await recordCancelUnknown(job, command, sql`state = 'dispatched' AND claim_token = ${row.claim_token}::uuid`,
          "no outcome recorded before the send fence (found by settlement-recovery)");
        run(moved ? "unknown" : "changed");
      } else if (command.state === "undispatched") {
        if (command.kind !== "customer-cancel" || row.created_past_fence !== true) continue;
        const why = "the customer's cancel was never sent to Amphora (its request stopped after the claim)";
        const moved = await recordCancelEnded(job, command, "refused", sql`state = 'undispatched'`, { recovery: { refused: why } }, why);
        run(moved ? "refused" : "changed");
      } else if (command.kind === "customer-cancel") {
        const done = await followUpCustomerCancel(deps.mintOrder(command.order_id), command.id, deps.customer);
        run(`finished; refunds: ${done.refunds.map((r) => `${r.paymentId} ${r.state}`).join(", ") || "none"}`);
      } else {
        const [reg] = rowsOf(await readQuery(sql`SELECT * FROM parcel_registrations WHERE id = ${command.registration_id}`));
        run(await followUpRegistrationCancel(job, reg, row, deps.registration));
      }
    } catch (error) {
      // Left as it was: the next run tries again; the stuck-cancellation alert names it after an hour.
      run(`error: ${describeError(error)}`);
    }
  }
  return { runs, budgetExhausted: false };
}
