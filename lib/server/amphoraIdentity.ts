import "server-only";
// ONE provider identity rule for Amphora (F4 cutover B4: plan 2026-12-16 R2-6,
// Rev 3 D6-A). Every place that learns, keeps or acts on Amphora's id for
// something of ours goes through here:
//
//   correlation  a read by OUR correlation key (a return's `external_id` = the
//                submission id; a reservation's name `#RSV-<hold id>`) yields
//                exactly one of
//                  none        a COMPLETE read, zero records carry the key;
//                  one(id)     a complete read, exactly one record carries it;
//                  ambiguous   a complete read, several records carry it;
//                  incomplete  the read failed (lib/server/amphoraListing.ts:
//                              unreadable or budget-exhausted) — never `none`.
//                No first match, ever: two records carrying our key are a fact
//                to record, not a choice to make.
//   binding      once an id is bound (a parcel's `amphora_return_id`, a hold's
//                `amphora_order_id`), every later observation must AGREE with
//                it. `one(B)` against a bound `A` is a `mismatch`; `one(B)`
//                where B is already bound to ANOTHER owner is `taken`
//                (exclusive ownership: drizzle/0018's UNIQUE, drizzle/0032's
//                unique hold index). Neither is merged (no COALESCE of ids),
//                neither moves a status or drives a release.
//   conflict     contradictory evidence is persisted, typed, in
//                `provider_identity_conflicts` (drizzle/0032), and its subject
//                is blocked until a human decides.
//
// Primitive: the one paged reader (amphoraListing.ts, its typed failures) and
// PostgreSQL guarded writes. Pure except `correlate`, which only reads.
import { sql, type SQL } from "drizzle-orm";
import { AmphoraReadFailed, describeListingFailure, type ListingFailure } from "./amphoraListing";

/** The result of one correlation read: exactly one of four. */
export type Correlation<R> =
  | { kind: "none" }
  | { kind: "one"; providerId: string; record: R }
  | { kind: "ambiguous"; providerIds: string[] }
  | { kind: "incomplete"; failure: ListingFailure };

/** The correlation of a COMPLETE read's records: every record carrying the key counts. */
export function correlateRecords<R>(records: readonly R[], carriesKey: (r: R) => boolean, idOf: (r: R) => string): Correlation<R> {
  const matching = records.filter(carriesKey);
  if (matching.length === 0) return { kind: "none" };
  const ids = Array.from(new Set(matching.map(idOf))).sort();
  // The reader already refuses two different records sharing one id; one id here is one record.
  if (ids.length === 1) return { kind: "one", providerId: ids[0], record: matching[0] };
  return { kind: "ambiguous", providerIds: ids };
}

/**
 * Read, then correlate. A typed read failure is `incomplete`; any other throw
 * (a programming error, a malformed query) propagates.
 */
export async function correlate<R>(
  read: () => Promise<R[]>,
  carriesKey: (r: R) => boolean,
  idOf: (r: R) => string
): Promise<Correlation<R>> {
  let records: R[];
  try {
    records = await read();
  } catch (error) {
    if (error instanceof AmphoraReadFailed) return { kind: "incomplete", failure: error.failure };
    throw error;
  }
  return correlateRecords(records, carriesKey, idOf);
}

/** Contradictory provider evidence about one owner's binding (drizzle/0032 `kind`). */
export type IdentityConflict =
  | { kind: "ambiguous"; boundId: string | null; observedIds: string[] }
  | { kind: "mismatch"; boundId: string; observedIds: [string] }
  | { kind: "taken"; boundId: string | null; observedIds: [string] };

/** What one correlation says about an owner whose binding is `boundId` (null: unbound). */
export type Observation<R> =
  | { kind: "none" }
  /** one(id) that agrees: the owner is unbound (and the id is no one else's) or bound to exactly this id. */
  | { kind: "agrees"; providerId: string; record: R }
  | { kind: "conflict"; conflict: IdentityConflict }
  | { kind: "incomplete"; failure: ListingFailure };

/**
 * The binding rule, pure. `takenBy`: the id is bound to another owner (read
 * by the caller from the database; the write that binds re-checks it).
 */
export function againstBinding<R>(boundId: string | null, c: Correlation<R>, takenByOther: (id: string) => boolean = () => false): Observation<R> {
  switch (c.kind) {
    case "none":
      return { kind: "none" };
    case "incomplete":
      return { kind: "incomplete", failure: c.failure };
    case "ambiguous":
      return { kind: "conflict", conflict: { kind: "ambiguous", boundId, observedIds: c.providerIds } };
    case "one":
      if (boundId !== null && boundId !== c.providerId) {
        return { kind: "conflict", conflict: { kind: "mismatch", boundId, observedIds: [c.providerId] } };
      }
      if (takenByOther(c.providerId)) return { kind: "conflict", conflict: { kind: "taken", boundId, observedIds: [c.providerId] } };
      return { kind: "agrees", providerId: c.providerId, record: c.record };
  }
}

/** One line for logs, alerts and refusals. */
export function describeConflict(c: IdentityConflict, correlationKey: string): string {
  switch (c.kind) {
    case "ambiguous":
      return `Amphora holds ${c.observedIds.length} records under our key ${correlationKey} (${c.observedIds.join(", ")})${c.boundId ? `; bound to ${c.boundId}` : ""}`;
    case "mismatch":
      return `bound to Amphora ${c.boundId}, but Amphora's record under our key ${correlationKey} is ${c.observedIds[0]}`;
    case "taken":
      return `Amphora's record under our key ${correlationKey} is ${c.observedIds[0]}, already bound to another owner`;
  }
}

export const describeIncomplete = (f: ListingFailure) => `Amphora read incomplete: ${describeListingFailure(f)}`;

/** Who persisted a conflict (drizzle/0032 `source`). */
export type ConflictSource = "amphora-create" | "amphora-reserve" | "amphora-reserve-release" | "stock-hold-observe" | "stock-hold-attach";

/** The owner whose binding the evidence contradicts. */
export type ConflictSubject = { stockHoldId: string } | { registrationId: SQL | string };

/** The SQL for the owner's id, and its bound provider id read in the same statement. */
function ownerSql(subject: ConflictSubject): { hold: SQL; reg: SQL; owner: SQL; bound: SQL } {
  if ("stockHoldId" in subject) {
    const hold = sql`${subject.stockHoldId}::uuid`;
    return { hold, reg: sql`NULL::uuid`, owner: hold, bound: sql`(SELECT b.amphora_order_id FROM amphora_stock_holds b WHERE b.id = ${hold})` };
  }
  const reg = typeof subject.registrationId === "string" ? sql`${subject.registrationId}::uuid` : sql`(${subject.registrationId})`;
  return { hold: sql`NULL::uuid`, reg, owner: reg, bound: sql`(SELECT b.amphora_return_id FROM parcel_registrations b WHERE b.id = ${reg})` };
}

function insertConflict(args: {
  subject: ConflictSubject;
  resource: "orders" | "returns";
  correlationKey: string;
  kind: SQL;
  fallbackBound: string | null;
  observedIds: readonly string[];
  source: ConflictSource;
  effectId?: string | null;
  when: SQL;
}): SQL {
  const { hold, reg, owner, bound } = ownerSql(args.subject);
  const observed = [...args.observedIds].sort();
  return sql`
    INSERT INTO provider_identity_conflicts
           (stock_hold_id, registration_id, resource, correlation_key, kind, bound_id, observed_ids, source, effect_id)
    SELECT ${hold}, ${reg}, ${args.resource}, ${args.correlationKey}, ${args.kind},
           COALESCE(${bound}, ${args.fallbackBound}::text),
           ARRAY[${sql.join(observed.map((o) => sql`${o}::text`), sql`, `)}]::text[],
           ${args.source}, ${args.effectId ?? null}::uuid
     WHERE ${args.when} AND ${owner} IS NOT NULL
    ON CONFLICT ((COALESCE(stock_hold_id, registration_id)), kind, (COALESCE(bound_id, '')), observed_ids)
    DO UPDATE SET last_seen_at = now()
    RETURNING id`;
}

/**
 * A known conflict's durable row (a correlation read found it), written only
 * `when` holds (a guard, or a CTE's condition): one row per (owner, kind,
 * bound id, observed ids) — a repeat sighting moves `last_seen_at`. The bound
 * id is read from the owner's row in the SAME statement.
 */
export function conflictInsert(args: {
  subject: ConflictSubject;
  resource: "orders" | "returns";
  correlationKey: string;
  conflict: IdentityConflict;
  source: ConflictSource;
  effectId?: string | null;
  when: SQL;
}): SQL {
  return insertConflict({
    ...args,
    kind: sql`${args.conflict.kind}`,
    fallbackBound: args.conflict.boundId,
    observedIds: args.conflict.observedIds,
  });
}

/**
 * THE identity predicate at a confirmation, adoption or release that binds or
 * relies on `externalId` for one owner (R1-A4, D6-A). One definition for holds
 * and parcels, used by every effect that touches a provider id
 * (lib/lifecycle/effects.ts `BindingCheck`):
 *
 *   agrees    the id is present (when the contract requires one), the owner is
 *             unbound or bound to exactly this id (no mismatch), no OTHER owner
 *             holds it (exclusive ownership), AND no undecided conflict is
 *             recorded against the owner (uncontested). Self-contained SQL
 *             (over no alias), evaluated after the locks in the same
 *             statement as the write it guards.
 *   conflict  the durable row written when the BINDING itself disagrees:
 *             `mismatch` when the owner is bound to another id, else `taken`.
 *             An owner that disagrees only because it is contested already
 *             has its undecided row: that row is the disposition, and nothing
 *             new is written (the effect still becomes `unknown`).
 */
export function ownerBinding(args: {
  subject: ConflictSubject;
  resource: "orders" | "returns";
  correlationKey: string;
  externalId: string | null;
  /** A return's creation must name its Amphora id; a reservation's 201 may not (drizzle/0029). */
  idRequired: boolean;
  source: ConflictSource;
}): { agrees: SQL; conflict: (when: SQL, effectId: string) => SQL } {
  const { owner } = ownerSql(args.subject);
  const id = args.externalId;
  const [table, column] = "stockHoldId" in args.subject
    ? [sql.raw("amphora_stock_holds"), sql.raw("amphora_order_id")]
    : [sql.raw("parcel_registrations"), sql.raw("amphora_return_id")];
  const mismatch = sql`EXISTS (SELECT 1 FROM ${table} b
                                WHERE b.id = ${owner} AND b.${column} IS NOT NULL
                                  AND b.${column} IS DISTINCT FROM ${id}::text)`;
  const taken = sql`EXISTS (SELECT 1 FROM ${table} b WHERE b.${column} = ${id}::text AND b.id <> ${owner})`;
  const present = args.idRequired ? sql`${id}::text IS NOT NULL` : sql`true`;
  const bindingAgrees = sql`(${present} AND NOT ${mismatch} AND NOT ${taken})`;
  const uncontested = "stockHoldId" in args.subject
    ? sql`NOT EXISTS (SELECT 1 FROM provider_identity_conflicts pic WHERE pic.stock_hold_id = ${owner} AND pic.resolved_at IS NULL)`
    : sql`NOT EXISTS (SELECT 1 FROM provider_identity_conflicts pic WHERE pic.registration_id = ${owner} AND pic.resolved_at IS NULL)`;
  return {
    agrees: sql`(${bindingAgrees} AND ${uncontested})`,
    conflict: (when, effectId) =>
      insertConflict({
        subject: args.subject,
        resource: args.resource,
        correlationKey: args.correlationKey,
        kind: sql`(CASE WHEN ${mismatch} THEN 'mismatch' ELSE 'taken' END)`,
        fallbackBound: null,
        observedIds: [id ?? "(none)"],
        source: args.source,
        effectId,
        when: sql`((${when}) AND NOT ${bindingAgrees})`,
      }),
  };
}

/**
 * No UNDECIDED conflict is recorded against this hold (over a hold alias).
 * Release and status changes require it. A conflict an operator decided
 * (drizzle/0033, lib/server/identityConflicts.ts) no longer blocks; a new
 * sighting of DIFFERENT evidence is a new, undecided row.
 */
export const holdUncontested = (h: SQL) =>
  sql`NOT EXISTS (SELECT 1 FROM provider_identity_conflicts pic WHERE pic.stock_hold_id = ${h}.id AND pic.resolved_at IS NULL)`;

/** No undecided conflict is recorded against this parcel (over a registration alias). */
export const registrationUncontested = (r: SQL) =>
  sql`NOT EXISTS (SELECT 1 FROM provider_identity_conflicts pic WHERE pic.registration_id = ${r}.id AND pic.resolved_at IS NULL)`;

/**
 * R1-A4 (D6-A) at the CLAIM: the effect acts on a provider identity whose
 * owner has no undecided conflict — its stock hold (`stock_hold_id`), or, for
 * a parcel's Amphora effects (create, approve, pickup), its registration
 * (the effect's own, or its shipment's). Over an effect alias. A contested
 * owner's effect WAITS (never refused): the operator's decision wakes it
 * (lib/server/identityConflicts.ts).
 */
export const IDENTITY_EFFECT_KINDS = ["amphora_create", "amphora_approve", "amphora_pickup", "amphora_reserve", "amphora_reserve_release"] as const;
export const effectOwnerUncontested = (e: SQL) => sql`NOT EXISTS (
  SELECT 1 FROM provider_identity_conflicts pic
   WHERE pic.resolved_at IS NULL
     AND ((${e}.stock_hold_id IS NOT NULL AND pic.stock_hold_id = ${e}.stock_hold_id)
          OR (${e}.kind IN ('amphora_create', 'amphora_approve', 'amphora_pickup')
              AND pic.registration_id = COALESCE(${e}.registration_id,
                    (SELECT xsh.registration_id FROM return_shipments xsh WHERE xsh.id = ${e}.shipment_id)))))`;

/**
 * R1-A4 (Phase B §3): the database's exclusive-ownership invariant refused a
 * binding — another owner COMMITTED this provider id while the write waited
 * on the unique index (drizzle/0032 for holds, drizzle/0018 for parcels).
 * Proof that the id is taken: the caller persists it as a `taken` conflict at
 * once (a fresh statement, its guard re-evaluated against the winner's
 * commit) — never left for another invocation to rediscover.
 */
export function bindingIndexRefused(error: any): boolean {
  const code = error?.code ?? error?.cause?.code;
  const constraint = error?.constraint ?? error?.cause?.constraint;
  return code === "23505" && (constraint === "amphora_stock_holds_amphora_order_uq" || constraint === "parcel_registrations_amphora_return_id_key");
}
