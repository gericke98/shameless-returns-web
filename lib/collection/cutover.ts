import "server-only";
// cm-plan N1 REV 2 R2-4 + REV 3 R3-b/R3-c: the cutover of AMPHORA-lane parcels
// registered before collection requests existed. None of them gets an
// automatic "scheduled" email; each collectible one gets its ONE request (and
// its ask), so a date confirmed on Amphora's reply is what the customer is
// told.
//
//   1. census (read-only; scripts/collection.ts census): every live AMPHORA
//      parcel past Amphora's approve and not received, with no request yet.
//      The Amphora ORDER id of a parcel that has none recorded is read back
//      from Amphora (its explicit `order_id`, by the exact return id — never
//      derived, R2-1). Each entry carries the frozen target it was censused
//      with (return id, order id, live members), its existing
//      `milestone:collection` notice and a disposition: `plan`, or `skip`
//      with the reason. Ops review and approve the list.
//   2. apply (scripts/collection.ts apply --census <file> --approved-by):
//      per approved `plan` entry, ONE transaction under the parcel's
//      frozen-member locks: record the read-back order id (only where none
//      is recorded), then the ONE planner (lib/collection/plan.ts) — only if
//      the census target is still current (collectionTargetCurrent, R3-a:
//      live, same Amphora return, same members, no cancellation past claim)
//      and the parcel is still `collectible` (R3-c, inside the planner). The
//      planner's `ON CONFLICT (registration_id)` makes a rerun idempotent.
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
  /** Our recorded Amphora status (what `collectible` reads), and what the census's read-back said. */
  recordedStatus: string | null;
  amphoraStatus: string | null;
  notice: CensusNotice | null;
  disposition: "plan" | "skip";
  reason: string | null;
  /** A notice that will never be sent (refused / rejected / superseded): the confirmation emails nobody. */
  noticeWarning: string | null;
};

export type ApplyOutcome =
  | { registrationId: string; outcome: "planned"; requestId: string; askId: string }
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
      SELECT r.id, r.order_id, r.amphora_return_id, r.amphora_order_id, r.status,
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

  // The explicit order id of each return, read back by its exact id (R2-1).
  const unknownOrder = rows.filter((r) => !r.amphora_order_id).map((r) => String(r.amphora_return_id));
  const read = new Map<string, AmphoraReturnRead>();
  for (let i = 0; i < unknownOrder.length; i += 50) {
    for (const record of await readAmphora(unknownOrder.slice(i, i + 50))) {
      if (record?.id) read.set(String(record.id), record);
    }
  }

  return rows.map((r): CensusEntry => {
    const returnId = String(r.amphora_return_id);
    const back = read.get(returnId) ?? null;
    const orderOfReturn = r.amphora_order_id ? String(r.amphora_order_id) : back?.order_id ? String(back.order_id).trim() || null : null;
    const notice = typeof r.notice === "string" ? JSON.parse(r.notice) : r.notice ?? null;
    const members = (Array.isArray(r.members) ? r.members : []).map(String);
    const reason = !(r.collectible === true || r.collectible === "t")
      ? `not-collectible: Amphora status ${r.status} or a movement fact`
      : !orderOfReturn
        ? "order-unknown: Amphora's read-back names no order for this return"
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
 * credential per order. `start`: the ask's executor after the commit (a
 * failed start is recovery's).
 */
export async function applyCollectionCutover(
  mint: (orderId: string) => VerifiedOrderId,
  approved: readonly CensusEntry[],
  start: (job: VerifiedOrderId, effectId: string) => Promise<unknown>
): Promise<ApplyOutcome[]> {
  const out: ApplyOutcome[] = [];
  for (const entry of approved) {
    if (entry.disposition !== "plan" || !entry.amphoraOrderId) {
      out.push({ registrationId: entry.registrationId, outcome: "skipped", reason: entry.reason ?? "not planned by the census" });
      continue;
    }
    const job = mint(entry.orderId);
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
          sql`UPDATE parcel_registrations r SET amphora_order_id = ${entry.amphoraOrderId}
               WHERE r.id = ${entry.registrationId} AND r.order_id = ${entry.orderId}
                 AND r.amphora_order_id IS NULL AND r.amphora_return_id = ${entry.amphoraReturnId}`,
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
      out.push({ registrationId: entry.registrationId, outcome: "planned", requestId: String(plan.request_id), askId: String(plan.ask_id) });
      try {
        await start(job, String(plan.ask_id));
      } catch (error) {
        console.error(`[collection-cutover] ask ${plan.ask_id} not started (recovery will):`, error);
      }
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
