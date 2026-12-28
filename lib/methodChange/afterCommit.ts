import "server-only";
// Change-method C4 / R2-3: what runs AFTER a decision commits — never inside
// it (a provider call or a Workflow start cannot be rolled back).
//
//   awaiting_payment   → create and attach the pay link (payment.ts), then
//                        start its email;
//   committed or later → deliver the wake the commit owes the SELF lifecycle
//                        (R3-4, lifecycle_wakes: its run stops waiting for
//                        tracking), then start the executor of the change's
//                        approve (its pickup and arranging email wait on it,
//                        and are started by its confirmation,
//                        lib/lifecycle/dispatch.ts).
//
// Every step is safe to repeat (a replayed request runs it again), and a
// crash before or in it is recovery's: the unplanned-effect phase starts any
// effect nobody is running.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { startEffectDispatch, wakeLifecycleForChange } from "@/lib/lifecycle/run";
import { describeError } from "@/lib/describeError";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { collectionApproveKey } from "./keys";
import { isChangeAwaitingPayment, isChangeCommitted } from "./states";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** `job`: the caller's credential for the change's order, minted at its entry point (F1 rule 4), never here. */
export async function afterDecision(job: VerifiedOrderId, change: any): Promise<void> {
  if (!change) return;
  if (String(change.order_id) !== (job as string)) throw new Error(`change ${change.id} is not order ${job as string}'s`);
  if (isChangeAwaitingPayment(String(change.state))) {
    const { attachPayLink } = await import("./payment");
    await attachPayLink(job, change);
  }
  if (isChangeCommitted(String(change.state))) {
    try {
      await wakeLifecycleForChange(job, String(change.id));
    } catch (error) {
      // Still owed (delivered_at NULL): lifecycle recovery delivers it.
      console.error(`[method-change] ${change.id}: lifecycle wake not delivered (recovery will):`, describeError(error));
    }
    await startApprove(job, change);
  }
}

async function startApprove(job: VerifiedOrderId, change: any): Promise<void> {
  const [approve] = rowsOf(
    await readQuery(sql`
      SELECT e.id FROM shipment_effects e
       WHERE e.method_change_id = ${change.id}::uuid AND e.kind = 'amphora_approve'
         AND e.command_key = ${collectionApproveKey(String(change.id))} AND e.state = 'undispatched'`)
  );
  if (approve) await startEffectDispatch(job, String(approve.id));
}
