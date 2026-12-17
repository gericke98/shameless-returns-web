import "server-only";
// An operator's decision on ONE provider identity conflict (F4 cutover B6;
// drizzle/0032 provider_identity_conflicts, drizzle/0033 its decision).
// scripts/resolve-identity-conflict.ts. Dry run unless `write`.
//
// A conflict is evidence about one owner's Amphora binding (a stock hold's
// `amphora_order_id`, a parcel's `amphora_return_id`) that contradicted it:
// `mismatch` (bound A, Amphora's one record under our key is B), `ambiguous`
// (several records under our key) or `taken` (the one record is bound to
// another owner). While UNDECIDED it blocks its owner (lib/server/
// amphoraIdentity.ts holdUncontested / registrationUncontested). Decisions,
// by the conflict's stable id only, never by content:
//
//   binding-stands  the owner's binding as it was when the evidence was seen
//                   (the row's bound_id, or unbound) is right: the other ids
//                   are not this owner's. Guard: the owner's binding is STILL
//                   exactly that (a binding that moved since is a different
//                   question — read the conflict again).
//   bind <id>       stock holds only: the hold was and still is unbound, and
//                   `<id>` is one of the conflict's observed ids that no
//                   other hold owns; the same statement binds it
//                   (amphora_order_id, write-once) and records the decision.
//                   The same evidence seen again with the hold now bound to
//                   `<id>` is recorded as decided by the same decision, so it
//                   does not block again. A parcel's Amphora id is bound only
//                   by its amphora_create effect (scripts/resolve-effect.ts
//                   --confirmed adopts it under the same identity rule).
//
// Every write takes the owner's lifecycle locks (submission → shipment →
// registration), the ones its release, observation and claims take, and is
// ONE guarded statement: the decision lands with its consequence or nothing
// does (`assert_true`, RG001).
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget, VerifiedOrderId } from "@/lib/server/identity";
import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";
import { wakeIdentityOwner } from "@/lib/lifecycle/dispatch";
import { registrationLocks, registrationMembers, withFrozenMembers } from "@/lib/parcels/locks";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ConflictDecision =
  | { verb: "binding-stands"; by: string; evidence: string }
  | { verb: "bind"; providerId: string; by: string; evidence: string };

export type ConflictResolution = { ok: true; written: boolean; summary: string } | { ok: false; reason: string };

type ConflictRow = {
  id: string;
  stockHoldId: string | null;
  registrationId: string | null;
  resource: string;
  correlationKey: string;
  kind: "mismatch" | "ambiguous" | "taken";
  boundId: string | null;
  observedIds: string[];
  source: string;
  resolvedAt: string | null;
  resolution: string | null;
  resolvedBy: string | null;
  /** The owner's binding NOW. */
  currentBound: string | null;
  /** The owner's lock coordinates. */
  submissionId: string | null;
  orderId: string | null;
  shipmentId: string | null;
  holdState: string | null;
};

async function readConflict(conflictId: string): Promise<ConflictRow | null> {
  const [r] = rowsOf(
    await readQuery(sql`
      SELECT c.id, c.stock_hold_id, c.registration_id, c.resource, c.correlation_key, c.kind, c.bound_id, c.observed_ids,
             c.source, c.resolved_at, c.resolution, c.resolved_by,
             COALESCE(h.amphora_order_id, r.amphora_return_id) AS current_bound,
             h.submission_id, COALESCE(h.order_id, r.order_id) AS order_id, sh.id AS shipment_id, h.state AS hold_state
        FROM provider_identity_conflicts c
        LEFT JOIN amphora_stock_holds h ON h.id = c.stock_hold_id
        LEFT JOIN return_shipments sh ON sh.submission_id = h.submission_id AND sh.order_id = h.order_id
        LEFT JOIN parcel_registrations r ON r.id = c.registration_id
       WHERE c.id = ${conflictId}::uuid`)
  );
  if (!r) return null;
  const ids = Array.isArray(r.observed_ids) ? r.observed_ids.map(String) : String(r.observed_ids).replace(/^\{|\}$/g, "").split(",").filter(Boolean);
  return {
    id: String(r.id),
    stockHoldId: r.stock_hold_id ? String(r.stock_hold_id) : null,
    registrationId: r.registration_id ? String(r.registration_id) : null,
    resource: String(r.resource),
    correlationKey: String(r.correlation_key),
    kind: r.kind,
    boundId: r.bound_id == null ? null : String(r.bound_id),
    observedIds: ids,
    source: String(r.source),
    resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
    resolution: r.resolution ?? null,
    resolvedBy: r.resolved_by ?? null,
    currentBound: r.current_bound == null ? null : String(r.current_bound),
    submissionId: r.submission_id ? String(r.submission_id) : null,
    orderId: r.order_id ? String(r.order_id) : null,
    shipmentId: r.shipment_id ? String(r.shipment_id) : null,
    holdState: r.hold_state ?? null,
  };
}

/**
 * The statement under the owner's locks: a hold's lifecycle prefix, or the
 * parcel's frozen-member registration locks. False: the parcel gained a
 * member meanwhile (nothing written).
 */
async function underOwnerLocks(job: SystemTarget, c: ConflictRow, statement: SQL): Promise<boolean> {
  if (c.stockHoldId) {
    await writeDb(job).transact([
      ...lifecycleLockPrefix({ submissionId: String(c.submissionId), orderId: String(c.orderId) }, String(c.shipmentId)),
      statement,
    ]);
    return true;
  }
  const registrationId = String(c.registrationId);
  const out = await withFrozenMembers(
    () => registrationMembers(registrationId),
    (members) => writeDb(job).transact([...registrationLocks(registrationId, members), statement])
  );
  return out.ok;
}

/** The owner's binding is still exactly what the conflict saw. */
const bindingAsSeen = (c: ConflictRow): SQL =>
  c.stockHoldId
    ? sql`EXISTS (SELECT 1 FROM amphora_stock_holds h WHERE h.id = ${c.stockHoldId}::uuid
                   AND h.amphora_order_id IS NOT DISTINCT FROM ${c.boundId}::text)`
    : sql`EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.id = ${c.registrationId}::uuid
                   AND r.amphora_return_id IS NOT DISTINCT FROM ${c.boundId}::text)`;

export async function resolveIdentityConflict(
  job: SystemTarget,
  conflictId: string,
  d: ConflictDecision,
  /**
   * `mintOrder`: the caller's credential for the owner's order (F1 / rule 4:
   * minted at the entry point, never here) — to wake the owner's waiting
   * effects after the decision commits (R1-A4).
   */
  opts: { write: boolean; mintOrder: (orderId: string) => VerifiedOrderId }
): Promise<ConflictResolution> {
  if (!UUID.test(conflictId)) return { ok: false, reason: `not a conflict id: ${conflictId}` };
  if (!d.by.trim()) return { ok: false, reason: "--by is required: who decided" };
  if (!d.evidence.trim()) return { ok: false, reason: "--evidence is required: what you saw at Amphora" };
  const c = await readConflict(conflictId);
  if (!c) return { ok: false, reason: `no conflict ${conflictId}` };
  if (c.resolvedAt) return { ok: false, reason: `conflict ${conflictId} is already decided (${c.resolution} by ${c.resolvedBy}, ${c.resolvedAt})` };
  if (c.currentBound !== c.boundId) {
    return { ok: false, reason: `the owner's binding moved since the conflict was seen (${c.boundId ?? "unbound"} → ${c.currentBound ?? "unbound"}): read it again` };
  }
  if (d.verb === "bind") {
    if (!c.stockHoldId) return { ok: false, reason: "--bind is for a stock hold; a parcel's Amphora id is bound by its amphora_create effect (scripts/resolve-effect.ts --confirmed)" };
    if (c.boundId !== null) return { ok: false, reason: `hold ${c.stockHoldId} is bound to ${c.boundId}: an Amphora order id is bound once (--binding-stands if it is right)` };
    if (!c.observedIds.includes(d.providerId)) return { ok: false, reason: `${d.providerId} is not one of the conflict's observed ids (${c.observedIds.join(", ")})` };
    if (c.holdState === "released") return { ok: false, reason: `hold ${c.stockHoldId} is released: nothing to bind` };
  }
  const owner = c.stockHoldId ? `stock hold ${c.stockHoldId}` : `parcel ${c.registrationId}`;
  const summary = [
    `Conflict ${c.id}: ${c.kind} on ${owner} (${c.resource}, our key ${c.correlationKey}, seen by ${c.source})`,
    `  bound when seen: ${c.boundId ?? "nothing"}; Amphora's ids under our key: ${c.observedIds.join(", ")}`,
    `  decision: ${d.verb}${d.verb === "bind" ? ` ${d.providerId}` : ""} by ${d.by}`,
    `  evidence: ${d.evidence}`,
  ].join("\n");
  if (!opts.write) return { ok: true, written: false, summary };

  const decided = sql`
    decided AS (
      UPDATE provider_identity_conflicts
         SET resolution = ${d.verb === "bind" ? "bound" : "binding-stands"},
             resolution_bound_id = ${d.verb === "bind" ? d.providerId : null}::text,
             resolved_by = ${d.by}, resolution_evidence = ${d.evidence}, resolved_at = now()
       WHERE id = ${c.id}::uuid AND resolved_at IS NULL AND ${bindingAsSeen(c)}
      RETURNING id)`;
  const statement =
    d.verb === "binding-stands"
      ? sql`WITH ${decided} SELECT assert_true(EXISTS (SELECT 1 FROM decided), ${`conflict-changed:${c.id}`}) AS ok`
      : sql`
        WITH ${decided},
        bound AS (
          UPDATE amphora_stock_holds h SET amphora_order_id = ${d.providerId}
            FROM decided
           WHERE h.id = ${c.stockHoldId}::uuid AND h.amphora_order_id IS NULL AND h.state <> 'released'
             AND NOT EXISTS (SELECT 1 FROM amphora_stock_holds o WHERE o.amphora_order_id = ${d.providerId} AND o.id <> h.id)
          RETURNING h.id),
        -- The same evidence seen with the hold now bound to the chosen id is
        -- this decision too (drizzle/0033): it does not block again.
        follow AS (
          INSERT INTO provider_identity_conflicts
                 (stock_hold_id, resource, correlation_key, kind, bound_id, observed_ids, source,
                  resolution, resolution_bound_id, resolved_by, resolution_evidence, resolved_at)
          SELECT c.stock_hold_id, c.resource, c.correlation_key, c.kind, ${d.providerId}, c.observed_ids, c.source,
                 'binding-stands', NULL, ${d.by}, ${`${d.evidence} (bound by conflict ${c.id})`}, now()
            FROM provider_identity_conflicts c, bound
           WHERE c.id = ${c.id}::uuid AND c.kind = 'ambiguous'
          ON CONFLICT ((COALESCE(stock_hold_id, registration_id)), kind, (COALESCE(bound_id, '')), observed_ids) DO NOTHING
          RETURNING id)
        SELECT assert_true(EXISTS (SELECT 1 FROM decided), ${`conflict-changed:${c.id}`}) AS ok,
               assert_true(EXISTS (SELECT 1 FROM bound), ${`hold-not-bindable:${c.stockHoldId}`}) AS bound_ok`;
  try {
    if (!(await underOwnerLocks(job, c, statement))) return { ok: false, reason: `parcel ${c.registrationId} gained a member while deciding; run it again` };
  } catch (error: any) {
    const pg = error?.cause?.code ? error.cause : error;
    if (pg?.code === "RG001") return { ok: false, reason: `nothing written: ${pg.message} — read the conflict again` };
    throw error;
  }
  // R1-A4: the owner's Amphora effects waited on this decision; start the ones
  // no other undecided conflict still blocks (after the commit).
  // The decision is committed either way: a start that fails is recovery's.
  let woke = "";
  if (c.orderId) {
    try {
      const ids = await wakeIdentityOwner(
        opts.mintOrder(c.orderId),
        c.stockHoldId ? { stockHoldId: c.stockHoldId } : { registrationId: c.registrationId! }
      );
      if (ids.length) woke = `\n  woke: ${ids.join(", ")}`;
    } catch (error) {
      woke = `\n  could not start the owner's waiting effects (recovery will): ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return { ok: true, written: true, summary: summary + woke };
}

/** Every undecided conflict, oldest first: the activation inventory and the operator's list. */
export async function undecidedConflicts(limit: number): Promise<Array<{ id: string; owner: string; kind: string; observedIds: string[] }>> {
  return rowsOf(
    await readQuery(sql`
      SELECT id, COALESCE(stock_hold_id, registration_id) AS owner, kind, observed_ids FROM provider_identity_conflicts
       WHERE resolved_at IS NULL ORDER BY first_seen_at, id LIMIT ${limit}`)
  ).map((r) => ({
    id: String(r.id),
    owner: String(r.owner),
    kind: String(r.kind),
    observedIds: Array.isArray(r.observed_ids) ? r.observed_ids.map(String) : [],
  }));
}

/** The operator's command lines for one conflict (alerts print them). */
export function conflictCommands(conflictId: string): string[] {
  const run = `npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-identity-conflict.ts --conflict ${conflictId}`;
  return [
    `  the binding as seen is right:           ${run} --binding-stands --by <you> --evidence "<what you saw>" --write`,
    `  an unbound hold: this observed id is ours: ${run} --bind <Amphora id> --by <you> --evidence "<what you saw>" --write`,
  ];
}
