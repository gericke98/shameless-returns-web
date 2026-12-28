import "server-only";
// cm-plan N1 REV 2 R2-4 + REV 3 R3-b/R3-c: the cutover of AMPHORA-lane parcels
// registered before collection requests existed. None of them gets an
// automatic "scheduled" email; each collectible one gets its ONE request (and
// its ask), so a date confirmed on Amphora's reply is what the customer is
// told.
//
//   1. census (read-only; scripts/collection.ts census): every live AMPHORA
//      parcel past Amphora's approve and not received, with no request yet.
//      EVERY such parcel's return is read back from Amphora by its exact id
//      (cm-plan Q4): the entry carries that observation — Amphora's status
//      and its explicit `order_id` (never derived, R2-1) — and the parcel's
//      `fact_version` read BEFORE the call. Each entry also carries the
//      frozen target it was censused with (return id, live members), its
//      existing `milestone:collection` notice and a disposition: `plan`, or
//      `skip` with the reason (no read-back = `unread`). Ops review and
//      approve the list.
//   2. apply (scripts/collection.ts apply --census <file> --approved-by):
//      per approved `plan` entry, first the census's observation is written
//      through THE registration-fact writer (lib/parcels/refresh.ts
//      writeObservedFacts: under the parcel's locks, its fact_version CAS —
//      a refresh that committed since wins — status, order id, the milestone
//      a movement first reaches). Then ONE transaction under the parcel's
//      frozen-member locks runs the ONE planner (lib/collection/plan.ts) —
//      only if the census target is still current (collectionTargetCurrent,
//      R3-a: live, same Amphora return, same members, no cancellation past
//      claim), the recorded order id is the census's, and the parcel is
//      `collectible` on the resulting facts (R3-c, inside the planner): a
//      RECEIVED / TRAVELLING read-back plans nothing. The planner's
//      `ON CONFLICT (registration_id)` makes a rerun idempotent.
//
// The parcel's existing notice keeps its identity (R3-b; the 0020 key is never
// reused): the planner binds it to the request.
//   - queued (undispatched): it now waits for the request's confirmation
//     (its prerequisite);
//   - dispatched / unknown: resolved through resolve-effect, as any send —
//     confirmed counts as told; a proven not-sent (redispatch) goes back to
//     undispatched and waits for the confirmation;
//   - sent (confirmed / historical / an operator's confirmation): kept; the
//     confirmation records the date and plans nothing;
//   - refused / rejected / superseded: kept, never sent again — the census
//     flags it (`noticeWarning`): the customer hears the date only from
//     /success unless ops write to them.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { registrationLocks, registrationMembers, withFrozenMembers } from "@/lib/parcels/locks";
import { STATUS_RANK } from "@/lib/registrationFacts";
import { writeObservedFacts } from "@/lib/parcels/refresh";
import type { ListedReturn } from "@/lib/server/amphoraListing";
import { collectible, collectionTargetCurrent, liveMembers } from "./predicates";
import { planCollectionStatement } from "./plan";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** Amphora's by-id answer for a return (lib/server/amphora.ts getAmphoraReturnsByIds), as far as the census reads it. */
export type AmphoraReturnRead = { id?: string | null; order_id?: string | null; internal_status?: string | null };
export type AmphoraReturnReader = (returnIds: readonly string[]) => Promise<AmphoraReturnRead[]>;

export type CensusNotice = { id: string; state: string; resolution: string | null };

export type CensusEntry = {
  registrationId: string;
  orderId: string;
  /** The frozen target the census saw: apply plans only while it is still current. */
  amphoraReturnId: string;
  amphoraOrderId: string | null;
  members: string[];
  /** Our recorded Amphora status, and what the census's read-back said (written by apply before planning). */
  recordedStatus: string | null;
  amphoraStatus: string | null;
  /** cm-plan Q4: the parcel's fact_version read BEFORE the census's Amphora call (the writer's CAS). */
  factVersion: number;
  notice: CensusNotice | null;
  disposition: "plan" | "skip";
  reason: string | null;
  /** A notice that will never be sent (refused / rejected / superseded): the confirmation emails nobody. */
  noticeWarning: string | null;
};

export type ApplyOutcome =
  | { registrationId: string; outcome: "planned"; requestId: string; askId: string; noticeId: string | null }
  | { registrationId: string; outcome: "already-requested" }
  | { registrationId: string; outcome: "refused"; reason: string }
  | { registrationId: string; outcome: "skipped"; reason: string };

/** "Past Amphora's approve, not received": the ranks from APROVED up to (not including) RECEIVED. */
const PAST_APPROVE = Object.entries(STATUS_RANK)
  .filter(([, rank]) => rank >= STATUS_RANK.APROVED && rank < STATUS_RANK.RECEIVED)
  .map(([status]) => status);

const SENT = new Set(["confirmed", "historical"]);
const NEVER_SENT = new Set(["refused", "rejected", "superseded"]);

function noticeWarning(notice: CensusNotice | null): string | null {
  if (!notice) return null;
  if (NEVER_SENT.has(notice.state) || (notice.state === "resolved" && notice.resolution === "rejected")) {
    return `its collection notice is ${notice.state}${notice.resolution ? ` (${notice.resolution})` : ""}: the confirmed date will not be emailed — tell the customer by hand`;
  }
  return null;
}

/** The notice's cutover disposition, for the operator reading the census. */
export function noticeDisposition(notice: CensusNotice | null): string {
  if (!notice) return "none: the request's notice is created with it and waits for the confirmation";
  if (notice.state === "undispatched") return "queued: re-bound to the request; it waits for the confirmation";
  if (notice.state === "dispatched" || notice.state === "unknown") return "in flight: resolve it with resolve-effect (sent counts as told; not sent waits for the confirmation)";
  if (SENT.has(notice.state) || (notice.state === "resolved" && notice.resolution === "confirmed")) return "already sent: kept; the confirmation records the date and plans nothing";
  return noticeWarning(notice) ?? notice.state;
}

/** The census: read-only. `readAmphora` reads returns back by their exact ids (≤ 50 per call). */
export async function collectionCensus(readAmphora: AmphoraReturnReader): Promise<CensusEntry[]> {
  const statuses = sql`${`{${PAST_APPROVE.join(",")}}`}::text[]`;
  const rows = rowsOf(
    await readQuery(sql`
      SELECT r.id, r.order_id, r.amphora_return_id, r.amphora_order_id, r.status, r.fact_version,
             ${liveMembers(sql`r.id`, sql`r.order_id`)} AS members,
             ${collectible(sql`r`)} AS collectible,
             (SELECT json_build_object('id', n.id, 'state', n.state, 'resolution', n.resolution)
                FROM shipment_effects n WHERE n.registration_id = r.id AND n.order_id = r.order_id
                 AND n.command_key = 'milestone:collection') AS notice
        FROM parcel_registrations r
       WHERE r.state = 'live' AND r.received_observed_at IS NULL AND r.amphora_return_id IS NOT NULL
         AND r.status = ANY (${statuses})
         AND EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.registration_id = r.id AND sh.order_id = r.order_id)
         AND NOT EXISTS (SELECT 1 FROM return_shipments sh
                          WHERE sh.registration_id = r.id AND sh.order_id = r.order_id AND sh.method <> 'AMPHORA')
         AND NOT EXISTS (SELECT 1 FROM collection_requests c WHERE c.registration_id = r.id)
       ORDER BY r.created_at, r.id`)
  );

  // cm-plan Q4: every return read back by its exact id — its status and its
  // explicit order id (R2-1) — AFTER the facts' version was read above.
  const returnIds = rows.map((r) => String(r.amphora_return_id));
  const read = new Map<string, AmphoraReturnRead>();
  for (let i = 0; i < returnIds.length; i += 50) {
    for (const record of await readAmphora(returnIds.slice(i, i + 50))) {
      if (record?.id) read.set(String(record.id), record);
    }
  }

  return rows.map((r): CensusEntry => {
    const returnId = String(r.amphora_return_id);
    const back = read.get(returnId) ?? null;
    // R1-A8 (D6-A): the order the collection targets is the one Amphora's own
    // read-back names for this return — observed, never replaced by a stored
    // value. A stored order id is a binding to check against it: when the
    // two disagree, nothing is planned.
    const stored = r.amphora_order_id ? String(r.amphora_order_id) : null;
    const observed = back?.order_id ? String(back.order_id).trim() || null : null;
    const orderOfReturn = observed;
    const notice = typeof r.notice === "string" ? JSON.parse(r.notice) : r.notice ?? null;
    const members = (Array.isArray(r.members) ? r.members : []).map(String);
    const reason = !back
      ? "unread: Amphora's read-back has no record of this return"
      : !(r.collectible === true || r.collectible === "t")
      ? `not-collectible: Amphora status ${r.status} or a movement fact`
      : !orderOfReturn
        ? "order-unknown: Amphora's read-back names no order for this return"
        : stored !== null && stored !== orderOfReturn
          ? `order-mismatch: stored Amphora order ${stored}, but Amphora's read-back of ${returnId} names ${orderOfReturn}`
        : members.length === 0
          ? "no-live-member"
          : null;
    return {
      registrationId: String(r.id),
      orderId: String(r.order_id),
      amphoraReturnId: returnId,
      amphoraOrderId: orderOfReturn,
      members,
      recordedStatus: r.status ?? null,
      amphoraStatus: back?.internal_status ?? null,
      factVersion: Number(r.fact_version),
      notice: notice ? { id: String(notice.id), state: String(notice.state), resolution: notice.resolution ?? null } : null,
      disposition: reason ? "skip" : "plan",
      reason,
      noticeWarning: reason ? null : noticeWarning(notice),
    };
  });
}

/**
 * Apply the APPROVED census. Each `plan` entry: one transaction under the
 * parcel's frozen-member locks (see the head). `mint`: the entry point's
 * credential per order.
 *
 * F4 cutover B6 (plan 2026-12-16 R2-5, Rev 3 D5-A): apply PLANS durable work
 * and starts NOTHING. It runs inside the cutover pause, before the activation
 * inventory: the request and its ask are written (the ask `undispatched`),
 * verified by `verifyCollectionApply`, named in the cutover record, and the
 * ask is dispatched only after resume, by F4's existing recovery machinery
 * (lifecycle-recovery's unplanned phase, lib/lifecycle/recovery.ts
 * unplannedEffectsToRecover) — never by Workflow `start()` from this script.
 */
export async function applyCollectionCutover(
  mint: (orderId: string) => VerifiedOrderId,
  approved: readonly CensusEntry[]
): Promise<ApplyOutcome[]> {
  const out: ApplyOutcome[] = [];
  for (const entry of approved) {
    if (entry.disposition !== "plan" || !entry.amphoraOrderId) {
      out.push({ registrationId: entry.registrationId, outcome: "skipped", reason: entry.reason ?? "not planned by the census" });
      continue;
    }
    const job = mint(entry.orderId);
    // cm-plan Q4: the census's observation is a fact before anything is
    // planned from it — through the one writer, its CAS deciding against any
    // newer refresh. A census without its observation is not applied.
    if (!entry.amphoraStatus || !Number.isInteger(entry.factVersion)) {
      out.push({ registrationId: entry.registrationId, outcome: "refused", reason: "no-observation: re-run the census" });
      continue;
    }
    const observed = await writeObservedFacts(job, entry.registrationId, {
      factVersion: entry.factVersion,
      record: { id: entry.amphoraReturnId, internal_status: entry.amphoraStatus, order_id: entry.amphoraOrderId } as ListedReturn,
    });
    if (observed.kind !== "refreshed" && observed.kind !== "stale-observation") {
      out.push({ registrationId: entry.registrationId, outcome: "refused", reason: `observation-not-written: ${observed.kind}` });
      continue;
    }
    const members = `{${entry.members.join(",")}}`;
    // R3-a, on the census's frozen target: the same predicate a request reads.
    const censused = sql`(SELECT ${entry.registrationId}::uuid AS registration_id, ${entry.orderId}::text AS order_id,
                                 ${entry.amphoraReturnId}::text AS amphora_return_id, ${members}::uuid[] AS members)`;
    const stillCurrent = sql`EXISTS (SELECT 1 FROM ${censused} t WHERE ${collectionTargetCurrent(sql`t`)})
                             AND r.amphora_order_id = ${entry.amphoraOrderId}`;
    const written = await withFrozenMembers(
      () => registrationMembers(entry.registrationId),
      (locked) =>
        writeDb(job).transact([
          ...registrationLocks(entry.registrationId, locked),
          planCollectionStatement({ owner: "normal", registration: sql`${entry.registrationId}::uuid`, orderId: entry.orderId }, stillCurrent),
          sql`SELECT r.state, ${collectible(sql`r`)} AS collectible,
                     EXISTS (SELECT 1 FROM ${censused} t WHERE ${collectionTargetCurrent(sql`t`)}) AS current,
                     r.amphora_order_id IS NOT DISTINCT FROM ${entry.amphoraOrderId} AS same_order,
                     EXISTS (SELECT 1 FROM collection_requests c WHERE c.registration_id = r.id) AS requested
                FROM parcel_registrations r WHERE r.id = ${entry.registrationId} AND r.order_id = ${entry.orderId}`,
        ])
    );
    if (!written.ok) {
      out.push({ registrationId: entry.registrationId, outcome: "refused", reason: "membership-changed" });
      continue;
    }
    const results = written.value;
    const [plan] = results[results.length - 2] ?? [];
    const [state] = results[results.length - 1] ?? [];
    if (plan?.request_id) {
      out.push({
        registrationId: entry.registrationId,
        outcome: "planned",
        requestId: String(plan.request_id),
        askId: String(plan.ask_id),
        noticeId: plan.notice_id ? String(plan.notice_id) : null,
      });
      continue;
    }
    const truthy = (v: unknown) => v === true || v === "t";
    if (!state) out.push({ registrationId: entry.registrationId, outcome: "refused", reason: "not-found" });
    else if (truthy(state.requested)) out.push({ registrationId: entry.registrationId, outcome: "already-requested" });
    else if (state.state !== "live") out.push({ registrationId: entry.registrationId, outcome: "refused", reason: `not-live: ${state.state}` });
    else if (!truthy(state.current)) out.push({ registrationId: entry.registrationId, outcome: "refused", reason: "target-not-current" });
    else if (!truthy(state.same_order)) out.push({ registrationId: entry.registrationId, outcome: "refused", reason: "order-id-differs" });
    else if (!truthy(state.collectible)) out.push({ registrationId: entry.registrationId, outcome: "refused", reason: "not-collectible" });
    else out.push({ registrationId: entry.registrationId, outcome: "refused", reason: "not-planned" });
  }
  return out;
}

/** One planned entry, read back by its ids (D5-A): durable, and nothing dispatched. */
export type AppliedCheck = {
  registrationId: string;
  requestId: string;
  askId: string;
  noticeId: string | null;
  /** The request exists for this parcel; the ask is its, undispatched, never dispatched; the notice (if any) is the parcel's. */
  ok: boolean;
  problems: string[];
};

/** Read back every `planned` outcome by its request, ask and notice ids. Read-only. */
export async function verifyCollectionApply(outcomes: readonly ApplyOutcome[]): Promise<AppliedCheck[]> {
  const out: AppliedCheck[] = [];
  for (const o of outcomes) {
    if (o.outcome !== "planned") continue;
    const problems: string[] = [];
    const [request] = rowsOf(
      await readQuery(sql`SELECT id, registration_id FROM collection_requests WHERE id = ${o.requestId}::uuid`)
    );
    if (!request) problems.push(`no request ${o.requestId}`);
    else if (String(request.registration_id) !== o.registrationId) problems.push(`request ${o.requestId} is parcel ${request.registration_id}'s`);
    const [ask] = rowsOf(
      await readQuery(sql`SELECT id, state, dispatched_at, collection_request_id FROM shipment_effects WHERE id = ${o.askId}::uuid`)
    );
    if (!ask) problems.push(`no ask ${o.askId}`);
    else {
      if (String(ask.collection_request_id) !== o.requestId) problems.push(`ask ${o.askId} is not request ${o.requestId}'s`);
      if (ask.state !== "undispatched" || ask.dispatched_at !== null) problems.push(`ask ${o.askId} is ${ask.state}${ask.dispatched_at ? " (dispatched)" : ""}: it must wait for activation`);
    }
    if (o.noticeId) {
      const [notice] = rowsOf(await readQuery(sql`SELECT registration_id FROM shipment_effects WHERE id = ${o.noticeId}::uuid`));
      if (!notice || String(notice.registration_id) !== o.registrationId) problems.push(`notice ${o.noticeId} is not parcel ${o.registrationId}'s`);
    }
    out.push({ registrationId: o.registrationId, requestId: o.requestId, askId: o.askId, noticeId: o.noticeId, ok: problems.length === 0, problems });
  }
  return out;
}
