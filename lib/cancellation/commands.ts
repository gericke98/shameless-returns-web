import "server-only";
// Codex code review 283822e K1: a cancellation OWNS its refunds. Both paths —
// the registration cancel (`amphora_cancel`, lib/parcels/ops.ts) and the
// customer's own (`customer-cancel`, lib/server/handlers/customer/
// cancelReturn.ts) — run on ONE durable command (`registration_commands`):
//
//   claim      the command row, the holds it owns, its FROZEN payment set,
//              one refund obligation per payment `conditional` on it, and (N1
//              REV 3 R3-a) a member's method change still bound to the parcel
//              failed `cancelled` — ONE transaction (the path's claim). A held
//              member (lib/cancellation/held.ts) refuses the claim;
//   dispatch   undispatched → dispatched with a claim token, BEFORE Amphora;
//   outcome    recorded by the transitions below, each ONE statement under the
//              command's lock prefix:
//                confirmed  → its obligations `undispatched` (owed: the ledger
//                             and settlement-recovery send them);
//                rejected / refused → its obligations `void`, its holds released;
//                unknown    → nothing else changes, ops alerted; a human resolves
//                             it (resolve-cancel) with the same transitions;
//   finish     `confirmed → finished` with finishCancellation (submissionScope.ts).
// settlement-recovery resumes every unfinished command (lib/cancellation/
// recovery.ts). There is no window in which Amphora has cancelled and the
// refunds are not recorded (B1 divergence 5, revoked).
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import { activateConditionalRefunds, voidConditionalRefunds } from "@/lib/payments/refundLedger";
import { noteQueued, opsAlertStatement } from "@/lib/server/opsAlertOutbox";

export const CANCEL_COMMAND_KINDS = ["amphora_cancel", "customer-cancel"] as const;
export type CancelCommandKind = (typeof CANCEL_COMMAND_KINDS)[number];

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const uuidList = (ids: readonly string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

/** The command row as the transitions need it. */
export type CancelCommand = { id: string; order_id: string; registration_id: string; kind: string; members: string[]; payments: string[] | null };

/**
 * R3-5 for a write of a command's OUTCOME: its frozen members ORDER BY id,
 * their shipments in its parcel ORDER BY id, the parcel, then the command —
 * no membership assertion: an outcome Amphora already gave is never lost to a
 * parcel gaining a member.
 */
export function commandLocks(command: CancelCommand): SQL[] {
  const members = uuidList(command.members);
  return [
    sql`SELECT s.id FROM return_submissions s WHERE s.id = ANY (${members}) ORDER BY s.id FOR UPDATE`,
    sql`SELECT sh.id FROM return_shipments sh
         WHERE sh.registration_id = ${command.registration_id} AND sh.submission_id = ANY (${members})
         ORDER BY sh.id FOR UPDATE`,
    sql`SELECT r.id FROM parcel_registrations r WHERE r.id = ${command.registration_id} FOR UPDATE`,
    sql`SELECT c.id FROM registration_commands c WHERE c.id = ${command.id} FOR UPDATE`,
  ];
}

/**
 * Amphora cancelled (its sender's answer, or an operator's `resolve-cancel`):
 * `fence → confirmed`, and in the SAME statement the command's conditional
 * obligations become owed. (A member's method change already failed at the
 * claim — N1 REV 3 R3-a.) True if the transition matched.
 */
export async function recordCancelConfirmed(cap: WriteCapability, command: CancelCommand, fence: SQL, outcome: unknown): Promise<boolean> {
  const results = await writeDb(cap).transact([
    ...commandLocks(command),
    sql`
      WITH t AS (
        UPDATE registration_commands
           SET state = 'confirmed', outcome = COALESCE(outcome, '{}'::jsonb) || ${JSON.stringify(outcome)}::jsonb, outcome_at = now()
         WHERE id = ${command.id} AND ${fence}
        RETURNING id),
      owed AS (${activateConditionalRefunds(command.id, sql`EXISTS (SELECT 1 FROM t)`)})
      SELECT (SELECT count(*) FROM t)::int AS transitioned, (SELECT count(*) FROM owed)::int AS owed`,
  ]);
  return Number(rowsOf(results[results.length - 1])[0]?.transitioned ?? 0) === 1;
}

/**
 * Nothing was cancelled (Amphora refused, the plan was refused, an operator
 * rejected an unknown one, or recovery abandoned a command never sent):
 * `fence → to`, its conditional obligations `void` and the holds IT owns
 * released — ONE statement, all only if the transition matched.
 */
export async function recordCancelEnded(
  cap: WriteCapability,
  command: CancelCommand,
  to: "rejected" | "refused",
  fence: SQL,
  outcome: unknown,
  why: string
): Promise<boolean> {
  const results = await writeDb(cap).transact([
    ...commandLocks(command),
    sql`
      WITH t AS (
        UPDATE registration_commands
           SET state = ${to}, outcome = COALESCE(outcome, '{}'::jsonb) || ${JSON.stringify(outcome)}::jsonb, outcome_at = now()
         WHERE id = ${command.id} AND ${fence}
        RETURNING id),
      voided AS (${voidConditionalRefunds(command.id, why, sql`EXISTS (SELECT 1 FROM t)`)}),
      released AS (
        UPDATE return_submissions
           SET holder = NULL, holder_since = NULL, holder_command = NULL
         WHERE holder_command = ${command.id}::uuid AND EXISTS (SELECT 1 FROM t)
        RETURNING id)
      SELECT (SELECT count(*) FROM t)::int AS transitioned`,
  ]);
  return Number(rowsOf(results[results.length - 1])[0]?.transitioned ?? 0) === 1;
}

/** The alert an `unknown` cancel command raises, once. */
function unknownAlert(command: CancelCommand, why: string) {
  return {
    dedupeKey: `cancel-command-unknown:${command.id}`,
    subject: `[returns] CANCELLATION OUTCOME UNKNOWN — order ${command.order_id}`,
    body: [
      `We asked Amphora to cancel a return and cannot tell whether it happened. It will NOT be sent again.`,
      `The return stays held; its refunds stay conditional (nothing is refunded until a human decides).`,
      ``,
      `Order:       ${command.order_id}`,
      `Parcel:      ${command.registration_id}`,
      `Command:     ${command.id} (${command.kind})`,
      `Members:     ${command.members.join(", ")}`,
      `Why:         ${why}`,
      ``,
      `Look the return up in Amphora, then record what is true:`,
      `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/registration-ops.ts resolve-cancel --command ${command.id} --confirmed --by <you> --evidence "<what you saw>" --write`,
      `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/registration-ops.ts resolve-cancel --command ${command.id} --rejected --by <you> --evidence "<what you saw>" --write`,
    ].join("\n"),
  };
}

/** `fence → unknown` and its alert, ONE statement (the alert only if the transition matched). */
export async function recordCancelUnknown(cap: WriteCapability, command: CancelCommand, fence: SQL, why: string): Promise<boolean> {
  const alert = unknownAlert(command, why);
  const results = await writeDb(cap).transact([
    ...commandLocks(command),
    sql`
      WITH t AS (
        UPDATE registration_commands
           SET state = 'unknown', outcome = COALESCE(outcome, '{}'::jsonb) || ${JSON.stringify({ amphora: { kind: "unknown", detail: why } })}::jsonb,
               outcome_at = now()
         WHERE id = ${command.id} AND ${fence}
        RETURNING id),
      q AS (${opsAlertStatement(alert, sql`EXISTS (SELECT 1 FROM t)`)})
      SELECT (SELECT count(*) FROM t)::int AS transitioned, (SELECT count(*) FROM q)::int AS queued`,
  ]);
  const row = rowsOf(results[results.length - 1])[0];
  if (Number(row?.queued ?? 0) > 0) noteQueued(alert);
  return Number(row?.transitioned ?? 0) === 1;
}
