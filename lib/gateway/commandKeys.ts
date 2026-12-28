import "server-only";
// cm-plan G2-2: the command key's CLAIM — the deciding transaction's half of
// the key fence (drizzle/0028 command_keys; the fence itself is fence.ts).
//
// Each deciding transaction (lib/methodChange/request.ts requestMethodChange,
// lib/collection/confirm.ts confirmCollection) starts with `claimStatements`,
// BEFORE its locks:
//   1. INSERT the key's claim, ON CONFLICT DO NOTHING — the primary key makes
//      it wait for a concurrent fence (or claim) to commit or roll back;
//   2. a SEPARATE statement (a fresh READ COMMITTED snapshot) asserting that
//      no fence exists under the key — RG001 with exactly `fencedMessage`.
// A fenced key therefore rolls the whole decision back: nothing is decided,
// charged or sent. `isFencedRefusal` maps exactly that RG001 (code AND the
// locally built message) to the caller's `fenced` outcome; every other RG001
// propagates.
//
// `keyFenced` is the pre-check: an optimisation that answers a stored fence
// before any provider read. It is not the authority (the claim is).
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";

export const COMMAND_KEY_KINDS = ["method-change", "collection-confirmation"] as const;
export type CommandKeyKind = (typeof COMMAND_KEY_KINDS)[number];

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** The one RG001 message a fenced key's claim raises: `fenced:<kind>:<id>` (id lower-case, as uuid prints it). */
export function fencedMessage(kind: CommandKeyKind, id: string): string {
  return `fenced:${kind}:${id.toLowerCase()}`;
}

/** The claim: the deciding transaction's first two statements, before its locks. */
export function claimStatements(kind: CommandKeyKind, id: string): SQL[] {
  return [
    sql`INSERT INTO command_keys (kind, id) VALUES (${kind}, ${id}::uuid) ON CONFLICT (kind, id) DO NOTHING`,
    sql`SELECT assert_true(NOT EXISTS (SELECT 1 FROM command_keys k WHERE k.kind = ${kind} AND k.id = ${id}::uuid AND k.fenced_at IS NOT NULL),
                           ${fencedMessage(kind, id)}) AS ok`,
  ];
}

/** Is this error exactly the claim of THIS key refusing because the key is fenced? */
export function isFencedRefusal(error: any, kind: CommandKeyKind, id: string): boolean {
  const pg = error?.cause?.code ? error.cause : error;
  return pg?.code === "RG001" && String(pg?.message ?? "") === fencedMessage(kind, id);
}

/** Pre-check (not the authority): is a fence stored under this key? */
export async function keyFenced(kind: CommandKeyKind, id: string): Promise<boolean> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT 1 AS fenced FROM command_keys WHERE kind = ${kind} AND id = ${id}::uuid AND fenced_at IS NOT NULL`)
  );
  return Boolean(row);
}
