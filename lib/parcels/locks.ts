import "server-only";
// F4-4a R3-5: the one lock order, everywhere —
//   submission → shipment(s) ORDER BY id → registration → effect / command → ops rows.
// The prefixes for writers that start from a REGISTRATION (the observer, an
// operator command) or from an ADMISSION (a submission and the parcels its
// rows travel in). The lifecycle's own prefix (one submission, its shipment,
// its parcel) is lib/lifecycle/effects.ts `lifecycleLockPrefix`; a
// cancellation's is lib/server/submissionScope.ts `claimForCancellation`.
import { sql, type SQL } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";

/** The message of the assertion a lock set raises when its frozen membership grew. */
export const MEMBERSHIP_CHANGED = "membership-changed";

/** Was this a lock set refusing because a member joined after the set was frozen? */
export function isMembershipChanged(error: any): boolean {
  const pg = error?.cause?.code ? error.cause : error;
  return pg?.code === "RG001" && String(pg?.message ?? "").includes(MEMBERSHIP_CHANGED);
}

/** A lock set's answer: the run's value, or the refusal that a member joined after the freeze. */
export type Frozen<T> = { ok: true; value: T } | { ok: false; refused: typeof MEMBERSHIP_CHANGED };

/**
 * Codex verify New 3: a lock set names its members ONCE. Re-reading them in
 * each lock statement let a member that joined in between be locked at the
 * shipment step before its submission (an R3-5 inversion). So the members are
 * read first (`read`), every lock statement takes exactly that list, and the
 * set ends with an assertion — under the registration lock, which a joining
 * member's shipment needs (its FK takes KEY SHARE on the parcel) — that no
 * member outside the list exists. A member that joined meanwhile rolls the
 * transaction back and the caller gets `{ ok: false, refused }`: it is never
 * retried here (HARD RULE 1). The caller persists or returns the refusal and
 * the NEXT invocation (the next run, tick or redelivery) freezes the new set.
 */
export async function withFrozenMembers<T>(
  read: () => Promise<string[]>,
  run: (members: string[]) => Promise<T>
): Promise<Frozen<T>> {
  const members = await read();
  try {
    return { ok: true, value: await run(members) };
  } catch (error) {
    if (isMembershipChanged(error)) return { ok: false, refused: MEMBERSHIP_CHANGED };
    throw error;
  }
}

const uuidList = (ids: readonly string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

/** Every submission with a shipment in this registration, ORDER BY id. */
export async function registrationMembers(registrationId: string): Promise<string[]> {
  const result: any = await readQuery(sql`
    SELECT DISTINCT sh.submission_id FROM return_shipments sh
     WHERE sh.registration_id = ${registrationId} ORDER BY sh.submission_id`);
  return (result?.rows ?? result ?? []).map((r: any) => String(r.submission_id));
}

/**
 * An observer or operator acting on one registration: its FROZEN member
 * submissions ORDER BY id, their shipments in it ORDER BY id, the
 * registration, then the membership assertion (`withFrozenMembers`).
 */
export function registrationLocks(registrationId: string, members: readonly string[]): SQL[] {
  const list = uuidList(members);
  return [
    sql`SELECT s.id FROM return_submissions s WHERE s.id = ANY (${list}) ORDER BY s.id FOR UPDATE`,
    sql`SELECT sh.id FROM return_shipments sh
         WHERE sh.registration_id = ${registrationId} AND sh.submission_id = ANY (${list})
         ORDER BY sh.id FOR UPDATE`,
    sql`SELECT r.id FROM parcel_registrations r WHERE r.id = ${registrationId} FOR UPDATE`,
    sql`SELECT assert_true(NOT EXISTS (SELECT 1 FROM return_shipments sh
                                        WHERE sh.registration_id = ${registrationId}
                                          AND NOT (sh.submission_id = ANY (${list}))),
                           ${MEMBERSHIP_CHANGED})`,
  ];
}

/**
 * An admission: the submission (whose CAS row it updates), its shipment(s),
 * then the LIVE parcels its admitted rows travel in, ORDER BY id — before the
 * reservations those rows take (the capacity trigger re-takes the same
 * registration lock, already held).
 */
export function admissionLocks(submissionId: string, pos: readonly number[]): SQL[] {
  const ids = sql`${`{${pos.map((p) => Number(p)).join(",")}}`}::int[]`;
  return [
    sql`SELECT s.id FROM return_submissions s WHERE s.id = ${submissionId} FOR UPDATE`,
    sql`SELECT sh.id FROM return_shipments sh WHERE sh.submission_id = ${submissionId} ORDER BY sh.id FOR UPDATE`,
    sql`SELECT r.id FROM parcel_registrations r
         WHERE r.id IN (SELECT l.registration_id FROM parcel_lines l
                         WHERE l.productsorder_id = ANY (${ids}) AND l.registration_state = 'live')
         ORDER BY r.id FOR UPDATE`,
  ];
}

/** Every submission that ever held one of these rows, ORDER BY id. */
export async function rowHolders(pos: number | readonly number[]): Promise<string[]> {
  const list = (Array.isArray(pos) ? pos : [pos]) as number[];
  const result: any = await readQuery(sql`
    SELECT DISTINCT sl.submission_id FROM submission_lines sl
     WHERE sl.productsorder_id = ANY (${`{${list.map((p) => Number(p)).join(",")}}`}::int[])
     ORDER BY sl.submission_id`);
  return (result?.rows ?? result ?? []).map((r: any) => String(r.submission_id));
}

/**
 * A writer that starts from productsorder ROWS (a disposition, the legacy
 * writer): the FROZEN holders (`rowHolders`) ORDER BY id, their shipments
 * ORDER BY id, the rows' live parcels (and `extraRegistrations`, e.g. the one
 * a decision creates) ORDER BY id, then the rows themselves — the ops level,
 * last — and the assertion that no holder joined outside the frozen list.
 */
export function rowLocks(
  pos: number | readonly number[],
  holders: readonly string[],
  extraRegistrations: readonly string[] = []
): SQL[] {
  const list = (Array.isArray(pos) ? pos : [pos]) as number[];
  const ids = sql`${`{${list.map((p) => Number(p)).join(",")}}`}::int[]`;
  const extra = uuidList(extraRegistrations);
  const held = uuidList(holders);
  return [
    sql`SELECT s.id FROM return_submissions s WHERE s.id = ANY (${held}) ORDER BY s.id FOR UPDATE`,
    sql`SELECT sh.id FROM return_shipments sh WHERE sh.submission_id = ANY (${held}) ORDER BY sh.id FOR UPDATE`,
    sql`SELECT r.id FROM parcel_registrations r
         WHERE r.id IN (SELECT l.registration_id FROM parcel_lines l
                         WHERE l.productsorder_id = ANY (${ids}) AND l.registration_state = 'live')
            OR r.id IN (SELECT sh.registration_id FROM return_shipments sh WHERE sh.submission_id = ANY (${held}))
            OR r.id = ANY (${extra})
         ORDER BY r.id FOR UPDATE`,
    sql`SELECT p.id FROM productsorder p WHERE p.id = ANY (${ids}) ORDER BY p.id FOR UPDATE`,
    sql`SELECT assert_true(NOT EXISTS (SELECT 1 FROM submission_lines sl
                                        WHERE sl.productsorder_id = ANY (${ids})
                                          AND NOT (sl.submission_id = ANY (${held}))),
                           ${MEMBERSHIP_CHANGED})`,
  ];
}

/**
 * F4 merge Rev 7.1 change 4: the ORDER row lock — the common FIRST lock of
 * every writer of a subject decision (a disposition, a parcel decision, its
 * record writers, `link`) and of capture and submit, so the checks each makes
 * under it serialize against the others' writes.
 */
export const orderLock = (orderId: string): SQL => sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;

/**
 * F-R4-2 (plan 2026-12-24 M4): one carrier number, one live registration,
 * across orders. Every writer that claims a number during the cutover (the
 * order's decide write, the registration writer) takes this transaction-level
 * advisory lock right after its order row lock, so two orders' claims of one
 * number serialize; each re-checks the claim under it.
 */
export const CUTOVER_NUMBER_LOCK_KEY = 4242024122401;
export const cutoverNumberLock = (): SQL => sql`SELECT pg_advisory_xact_lock(${CUTOVER_NUMBER_LOCK_KEY}::bigint)`;

/**
 * Rev 7 B4: what a writer that decides on the published census holds until it
 * commits. SHARE conflicts with the publication's SHARE ROW EXCLUSIVE, so a
 * run is never published (nor the published one superseded) between a
 * writer's census check and its commit — and the publication's coverage reads
 * the population those writers committed. Taken after the writer's row locks.
 */
export const censusReadLock = () => sql`LOCK TABLE residual_census_runs IN SHARE MODE`;
