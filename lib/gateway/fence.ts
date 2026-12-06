import "server-only";
// cm-plan G2-2 + G2 REV 2: the key fence — a caller that lost the answer to a
// POST turns "no decision under this key" into a stored FACT
// (drizzle/0028 command_keys), so the command can never happen afterwards.
//
// `fenceKey` runs ONE fixed statement (R2-2), as its own transaction:
//
//   INSERT the key's fence … WHERE NO decision row has that id (R2-1c: a fence
//   never succeeds over a stored decision, even one written without a claim)
//   ON CONFLICT (kind, id) DO NOTHING RETURNING fenced_at
//
// The primary key serialises it against the decision's own claim
// (commandKeys.ts): a claim in flight makes the fence wait for that
// transaction, and a committed claim makes it insert nothing. After the
// commit the answer is read, never inferred:
//   inserted                  → `{fenced: true, fencedAt}`: did not happen, a fact;
//   a fence already stored    → the same (idempotent);
//   a decision under the id   → `{fenced: false, command | attempt}`, exactly as
//                               its GET answers it (the shared projections);
//   anything else (a claim with no decision — impossible: claim and decision
//   commit in one transaction) → `inconsistent`, with an ops alert; never a fence.
//
// `target`: the gateway route's SystemTarget, minted after its credential
// check (F1 rule 4); `by` is attribution only.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget } from "@/lib/server/identity";
import { readCommand } from "@/lib/methodChange/command";
import { readConfirmation, type ConfirmationView } from "@/lib/collection/confirm";
import { commandBody, type CommandBody } from "@/lib/server/gatewayReturns";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import type { CommandKeyKind } from "./commandKeys";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type FenceAnswer =
  | { fenced: true; fencedAt: string }
  | { fenced: false; command: CommandBody }
  | { fenced: false; attempt: ConfirmationView };

export type FenceOutcome = { kind: "answered"; answer: FenceAnswer } | { kind: "inconsistent" };

/** The decision row under this key, by kind (the table is fixed per kind, never interpolated). */
function decisionExists(kind: CommandKeyKind, id: string): SQL {
  return kind === "method-change"
    ? sql`EXISTS (SELECT 1 FROM method_changes d WHERE d.id = ${id}::uuid)`
    : sql`EXISTS (SELECT 1 FROM collection_confirmations d WHERE d.id = ${id}::uuid)`;
}

/** The decision as its GET answers it, or null when none is stored. */
async function decided(kind: CommandKeyKind, id: string): Promise<FenceAnswer | null> {
  if (kind === "method-change") {
    const command = await readCommand(id);
    return command ? { fenced: false, command: commandBody(command) } : null;
  }
  const attempt = await readConfirmation(id);
  return attempt ? { fenced: false, attempt: attempt.view } : null;
}

export async function fenceKey(target: SystemTarget, kind: CommandKeyKind, id: string, by: string): Promise<FenceOutcome> {
  const [inserted] = (
    await writeDb(target).transact([
      sql`INSERT INTO command_keys (kind, id, fenced_at, fenced_by)
          SELECT ${kind}, ${id}::uuid, now(), ${by} WHERE NOT ${decisionExists(kind, id)}
          ON CONFLICT (kind, id) DO NOTHING
          RETURNING fenced_at`,
    ])
  )[0] ?? [];
  if (inserted) return { kind: "answered", answer: { fenced: true, fencedAt: new Date(inserted.fenced_at).toISOString() } };

  const [key] = rowsOf(await readQuery(sql`SELECT fenced_at FROM command_keys WHERE kind = ${kind} AND id = ${id}::uuid`));
  const decision = await decided(kind, id);
  if (key?.fenced_at && !decision) return { kind: "answered", answer: { fenced: true, fencedAt: new Date(key.fenced_at).toISOString() } };
  if (decision && !key?.fenced_at) return { kind: "answered", answer: decision };

  // A claim with no decision, a fence over a decision, or neither row after a
  // refused insert: the key's records contradict each other. Never a fence.
  const state = `key ${key ? (key.fenced_at ? "fenced" : "claimed") : "absent"}, decision ${decision ? "stored" : "absent"}`;
  await enqueueOpsAlert({
    dedupeKey: `gateway-key-inconsistent:${kind}:${id.toLowerCase()}`,
    subject: `[returns] GATEWAY KEY INCONSISTENT — ${kind} ${id}`,
    body:
      `POST …/fence for ${kind} ${id} (by ${by}) found the key's records contradicting each other: ${state}. ` +
      `A claim and its decision commit in one transaction, and a fence is never written over a decision, so this ` +
      `should not exist. Nothing was fenced; the caller got 500. Inspect command_keys and the decision table for this id.`,
  });
  console.error(`[gateway] fence ${kind} ${id}: inconsistent (${state})`);
  return { kind: "inconsistent" };
}
