import "server-only";
// K1: the customer's cancel as a command (`customer-cancel`,
// lib/cancellation/commands.ts) — its dispatch and its follow-up, shared by
// the customer's request (lib/server/handlers/customer/cancelReturn.ts) and
// settlement-recovery (lib/cancellation/recovery.ts), which resumes a command
// the request did not finish.
//
// NOT "use server".
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { cancelAmphoraReturn } from "@/lib/server/amphora";
import { classifyAmphoraError } from "@/lib/lifecycle/providers/amphoraCreate";
import { describeError } from "@/lib/describeError";
import { finishCancellation, submissionOf } from "@/lib/server/submissionScope";
import { dispatchPaymentRefunds, stripeRefundSender, type RefundReport, type RefundSender } from "@/lib/payments/refundLedger";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";
import { recordCancelConfirmed, recordCancelEnded, recordCancelUnknown, type CancelCommand } from "./commands";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/**
 * Amphora's answer to a cancel, classified: a 2xx is the cancel; `rejected`
 * only on evidence that nothing was cancelled; `unknown` when it may have been.
 */
export type AmphoraCancelOutcome = { kind: "confirmed"; detail?: string } | { kind: "rejected"; detail: string } | { kind: "unknown"; detail: string };

/**
 * THE classification of `cancelAmphoraReturn` (both paths; lib/parcels/
 * providers.ts uses it too). cm-plan Q1: the engine's own semantics
 * (classifyAmphoraError, every other Amphora effect's), mapped onto the
 * command's outcomes:
 *   engine `rejected` (a definitive 4xx)               → rejected
 *   engine `not-sent` (429, never left, unconfigured)  → rejected: nothing happened
 *   engine `ambiguous` (5xx, timeout, reset, unreadable answer after the send)
 *                                                      → unknown: holds and
 *     conditional refunds stay until a human resolves it (resolve-cancel).
 */
export async function amphoraCancelClassified(returnId: string): Promise<AmphoraCancelOutcome> {
  try {
    await cancelAmphoraReturn(returnId);
    return { kind: "confirmed" };
  } catch (error) {
    const outcome = classifyAmphoraError(error);
    if (outcome.kind === "rejected") return { kind: "rejected", detail: outcome.reason };
    if (outcome.kind === "not-sent") return { kind: "rejected", detail: `not sent: ${outcome.reason}` };
    if (outcome.kind === "ambiguous") return { kind: "unknown", detail: outcome.reason };
    // classifyAmphoraError never answers `confirmed` for a throw.
    return { kind: "unknown", detail: describeError(error) };
  }
}

export async function loadCommand(commandId: string): Promise<(CancelCommand & Record<string, any>) | null> {
  const [row] = rowsOf(await readQuery(sql`SELECT * FROM registration_commands WHERE id = ${commandId}::uuid`));
  if (!row) return null;
  return { ...row, id: String(row.id), order_id: String(row.order_id), registration_id: String(row.registration_id), members: (row.members ?? []).map(String), payments: row.payments ? row.payments.map(String) : null };
}

/** What the customer's cancel decided, for the caller to answer. */
export type CustomerCancelDispatch =
  | { kind: "confirmed" }
  | { kind: "rejected"; detail: string }
  | { kind: "unknown"; detail: string }
  | { kind: "refused"; detail: string }
  | { kind: "lost"; detail: string };

/**
 * Send the customer's cancel ONCE: `undispatched → dispatched` with a claim
 * token and the plan (its Shopify return), then Amphora — `returnId` the
 * stored id, or null when the return never reached Amphora (a SELF create
 * that never happened) — and the outcome recorded by its transition.
 */
export async function dispatchCustomerCancel(
  order: VerifiedOrderId,
  command: CancelCommand,
  plan: { shopifyReturnId: string },
  amphora: { returnId: string | null },
  cancel: (returnId: string) => Promise<AmphoraCancelOutcome> = amphoraCancelClassified
): Promise<CustomerCancelDispatch> {
  const token = randomUUID();
  const [claimed] = rowsOf(
    await writeDb(order).execute(sql`
      UPDATE registration_commands
         SET state = 'dispatched', claim_token = ${token}, dispatched_at = now(),
             outcome = ${JSON.stringify({ plan: { members: command.members, returns: [plan.shopifyReturnId], payments: command.payments ?? [] } })}::jsonb
       WHERE id = ${command.id} AND kind = 'customer-cancel' AND state = 'undispatched'
      RETURNING id`)
  );
  if (!claimed) return { kind: "lost", detail: `cancel command ${command.id} was taken by another run` };
  const outcome: AmphoraCancelOutcome = amphora.returnId ? await cancel(amphora.returnId) : { kind: "confirmed", detail: "no Amphora record" };
  const sent = sql`state = 'dispatched' AND claim_token = ${token}::uuid`;
  if (outcome.kind === "rejected") {
    return (await recordCancelEnded(order, command, "rejected", sent, { amphora: outcome }, `Amphora refused: ${outcome.detail}`))
      ? outcome
      : { kind: "lost", detail: `cancel command ${command.id} changed while its outcome was written` };
  }
  if (outcome.kind === "unknown") {
    return (await recordCancelUnknown(order, command, sent, outcome.detail))
      ? outcome
      : { kind: "lost", detail: `cancel command ${command.id} changed while its outcome was written` };
  }
  return (await recordCancelConfirmed(order, command, sent, { amphora: outcome }))
    ? { kind: "confirmed" }
    : { kind: "lost", detail: `cancel command ${command.id} changed while its outcome was written` };
}

/** Nothing can be sent (no Amphora return is known from our data): the command is refused before any send. */
export async function refuseCustomerCancel(order: VerifiedOrderId, command: CancelCommand, why: string): Promise<boolean> {
  return recordCancelEnded(order, command, "refused", sql`state = 'undispatched'`, { operator: { refused: why } }, why);
}

export type CustomerFollowUps = {
  shopifyCancel(returnGid: string): Promise<{ ok: boolean; detail?: string }>;
  refundSender?: RefundSender;
  /** Start a cancellation notice's executor after the finishing commit (recovery owns a failed start). */
  startNotice(order: VerifiedOrderId, effectId: string): Promise<unknown>;
};

/**
 * A `confirmed` customer cancel, to the end (the customer's policy: Amphora
 * has cancelled, so the submission is finished whatever Shopify says — an open
 * Shopify return is alerted, never a reason to strand the customer):
 *   1. its Shopify return, persisted on the command as it lands;
 *   2. finishCancellation — `confirmed → finished` in the same transaction;
 *   3. the refunds (owed since the confirmation), sent by the ledger;
 *   4. the cancellation notice started.
 * Safe to run again: a finished command only re-reports its refunds.
 */
export async function followUpCustomerCancel(
  order: VerifiedOrderId,
  commandId: string,
  deps: CustomerFollowUps
): Promise<{ finished: boolean; refunds: RefundReport[]; problems: string[] }> {
  const command = await loadCommand(commandId);
  if (!command) throw new Error(`no cancel command ${commandId}`);
  const payments = command.payments ?? [];
  const problems: string[] = [];
  if (command.state === "confirmed") {
    const gid = command.outcome?.plan?.returns?.[0] as string | undefined;
    if (gid && command.outcome?.shopify?.[gid]?.ok !== true) {
      const r = await deps.shopifyCancel(gid);
      await writeDb(order).execute(sql`
        UPDATE registration_commands
           SET outcome = jsonb_set(jsonb_set(outcome, '{shopify}', COALESCE(outcome -> 'shopify', '{}'::jsonb)),
                                   ${`{shopify,${gid}}`}::text[], ${JSON.stringify({ ok: r.ok, detail: r.detail ?? null })}::jsonb)
         WHERE id = ${command.id} AND state = 'confirmed'`);
      if (!r.ok) {
        problems.push(`Shopify ${gid}: ${r.detail ?? "refused"}`);
        await enqueueOpsAlerts([
          {
            dedupeKey: `cancel-shopify-open:${command.id}`,
            subject: `[returns] Shopify return still open after cancellation — order ${command.order_id}`,
            body: [
              `Order ${command.order_id} (submission ${command.members.join(", ")}) was cancelled at the customer's request`,
              `(Amphora cancelled; its refunds are owed and recorded), but returnCancel failed on ${gid}:`,
              `${r.detail ?? "refused"}`,
              ``,
              `Close it by hand, or an admin validating it later will refund the garment too.`,
            ].join("\n"),
          },
        ]);
      }
    }
    const subs = [];
    for (const id of command.members) {
      const sub = await submissionOf(order, id);
      if (!sub) throw new Error(`submission ${id} is not order ${command.order_id}'s`);
      subs.push(sub);
    }
    const notices = await finishCancellation(order, subs, { id: command.id });
    for (const effectId of notices) {
      try {
        await deps.startNotice(order, effectId);
      } catch (error) {
        console.error(`Cancellation notice ${effectId} for ${command.order_id} not started (recovery owns it):`, describeError(error));
      }
    }
  } else if (command.state !== "finished") {
    throw new Error(`cancel command ${command.id} is ${command.state}, not confirmed`);
  }
  const refunds = await dispatchPaymentRefunds(order, payments, deps.refundSender ?? stripeRefundSender);
  return { finished: true, refunds, problems };
}
