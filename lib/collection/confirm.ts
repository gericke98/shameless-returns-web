import "server-only";
// cm-plan N1 REV 2 R2-5 + REV 3 R3-a/R3-b: the ONE writer of a confirmed
// collection date — for every collection request, whoever owns it (a normal
// AMPHORA-lane parcel or a method change). The operator
// (scripts/collection.ts confirm) or the shameless-agent (POST
// /api/returns/collection-requests/{id}/confirm) runs it with the ticket and
// the stamp of the message where Amphora confirmed the date. It replaces
// confirmMethodChange (removed).
//
// The single-call read-and-persist contract:
//   1. Replay: every attempt is its own row (`collection_confirmations`),
//      keyed by the caller's id. The same id with the same request answers
//      the stored row; with another request (or another collection request)
//      it is `idempotency-conflict`.
//   2. READ Amphora (`tickets/get` on the request's FROZEN Amphora ORDER id):
//      the ticket must be listed on exactly that order (`ticket-not-on-order`
//      otherwise) — the binding of ticket to order is Amphora's own listing.
//      What was read is kept as an immutable, locally identified OBSERVATION
//      (`collection_observations`: our id, the ticket, its Amphora-side
//      messages with full bodies, the read time), written in the same
//      transaction as the attempt, which names it. The stamp selects within
//      that observation: it must match exactly ONE Amphora-side message; two
//      or more refuse `message-ambiguous` (K5) — never a pick. The evidence is
//      the matched body. A failed read writes nothing (`unavailable`).
//   3. ONE transaction, under the parcel's frozen-member locks then the
//      request (and its change): the refusal expression decides — the
//      request must be `asked`, its target current (R3-a
//      `collectionTargetCurrent`), the ticket the one its ask wrote on; the
//      attempt row is written with the answer; a confirmation also moves the
//      request to `confirmed` (one per request: the partial unique index and
//      the `asked` guard), writes the confirmation onto the parcel's ONE
//      `milestone:collection` notice (R3-b — the same row, never a new key),
//      and moves a change owner `ticket_sent → confirmed` — or straight to
//      `done (already-notified)` when that notice was already sent before
//      (R2-6: the effect's own state is the truth).
//   4. After the commit: the notice's executor is started (recovery covers a
//      crash in between).
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import { describeError } from "@/lib/describeError";
import { registrationLocks, registrationMembers, withFrozenMembers } from "@/lib/parcels/locks";
import { startEffectDispatch } from "@/lib/lifecycle/run";
import { getAmphoraTickets, type AmphoraTicket, type AmphoraTicketMessage } from "@/lib/server/amphora";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { madridToday } from "@/lib/methodChange/eligibility";
import { changeTicketSent } from "@/lib/methodChange/states";
import { collectionTargetCurrent } from "./predicates";
import type { CollectionConfirmRefusal } from "./refusals";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type ConfirmRequest = {
  /** Europe/Madrid calendar date Amphora confirmed, YYYY-MM-DD. */
  date: string;
  /** The Amphora ticket id (`gap`) the request's ask wrote on. */
  ticketId: string;
  /** The stamp of Amphora's message on that ticket: its `date`, exactly as tickets/get returns it. Selects within the observation. */
  messageStamp: string;
  by: string;
};

export type ConfirmOutcome =
  | {
      kind: "answered";
      confirmationId: string;
      requestId: string;
      state: "confirmed" | "refused";
      refusal: CollectionConfirmRefusal | null;
      replayed: boolean;
    }
  | { kind: "idempotency-conflict"; confirmationId: string }
  | { kind: "invalid"; detail: string }
  | { kind: "not-found" }
  | { kind: "unavailable"; detail: string };

export type TicketReader = (orderId: string) => Promise<AmphoraTicket[]>;
const productionReader: TicketReader = (orderId) => getAmphoraTickets(orderId, { timeout: 8_000 });

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function invalidConfirm(r: any): string | null {
  if (!r || typeof r !== "object") return "the request is not an object";
  if (!isCalendarDate(r.date)) return "date must be a YYYY-MM-DD calendar date";
  for (const k of ["ticketId", "messageStamp", "by"] as const) {
    if (typeof r[k] !== "string" || r[k].trim() === "") return `${k} is required`;
  }
  return null;
}

const canonical = (requestId: string, r: ConfirmRequest) => ({
  requestId,
  date: r.date,
  ticketId: r.ticketId,
  messageStamp: r.messageStamp,
  by: r.by,
});

/** jsonb returns keys in its own order; compare by value. */
const sameRequest = (a: any, b: any) =>
  JSON.stringify(Object.keys(a ?? {}).sort().map((k) => [k, a[k]])) === JSON.stringify(Object.keys(b ?? {}).sort().map((k) => [k, b[k]]));

const body = (m: AmphoraTicketMessage) => ({ date: m.date ?? null, side: m.side ?? null, user: m.user ?? null, message: m.message ?? null });

/**
 * What Amphora's own listing says: the ticket bound to the frozen order, its
 * Amphora-side messages (the observation), and those carrying the stamp. The
 * ticket is found by Amphora's own ids for it (`gap`, `legacy_gap`) on the
 * frozen order; a ticket listed twice there is itself ambiguous (not on order).
 */
export function ticketEvidence(tickets: readonly AmphoraTicket[], orderId: string, ticketId: string, stamp: string) {
  const onOrder = tickets.filter((t) => (t.gap === ticketId || t.legacy_gap === ticketId) && t.entity_id === orderId);
  const ticket = onOrder.length === 1 ? onOrder[0] : null;
  const observed = (ticket?.messages ?? []).filter((m) => m.side === "amphora").map(body);
  const matches = observed.filter((m) => m.date === stamp);
  const described = ticket
    ? { id: ticketId, entity_id: ticket.entity_id ?? null, subcategory: ticket.subcategory ?? null, is_closed: ticket.is_closed ?? null }
    : null;
  return {
    ticketOnOrder: ticket !== null,
    matches: matches.length,
    observation: { ticket: described, messages: observed },
    evidence: { ticket: described, message: matches.length === 1 ? matches[0] : null },
  };
}

/**
 * `mint`: the entry point's credential for the request's order (the CLI, the
 * gateway route), never minted here.
 */
export async function confirmCollection(
  mint: (orderId: string) => VerifiedOrderId,
  input: { confirmationId: string; requestId: string; request: ConfirmRequest },
  deps: { readTickets?: TicketReader; start?: (job: VerifiedOrderId, effectId: string) => Promise<unknown> } = {}
): Promise<ConfirmOutcome> {
  if (!UUID.test(input.confirmationId)) return { kind: "invalid", detail: "the confirmation id must be a uuid" };
  if (!UUID.test(input.requestId)) return { kind: "invalid", detail: "the collection request id must be a uuid" };
  const shape = invalidConfirm(input.request);
  if (shape) return { kind: "invalid", detail: shape };
  const requestId = input.requestId.toLowerCase();
  const request = canonical(requestId, input.request);

  const answer = async (replayed: boolean): Promise<ConfirmOutcome | null> => {
    const [row] = rowsOf(await readQuery(sql`SELECT * FROM collection_confirmations WHERE id = ${input.confirmationId}::uuid`));
    if (!row) return null;
    if (String(row.collection_request_id) !== requestId || !sameRequest(row.request, request)) {
      return { kind: "idempotency-conflict", confirmationId: input.confirmationId };
    }
    return { kind: "answered", confirmationId: input.confirmationId, requestId, state: row.state, refusal: row.refusal ?? null, replayed };
  };

  const [target] = rowsOf(await readQuery(sql`SELECT * FROM collection_requests WHERE id = ${requestId}::uuid`));
  const stored = await answer(true);
  if (stored) {
    if (stored.kind === "answered" && stored.state === "confirmed" && target) await startNotice(mint(String(target.order_id)));
    return stored;
  }
  if (!target) return { kind: "not-found" };
  const job = mint(String(target.order_id));
  const orderOfTicket = String(target.amphora_order_id);
  const registrationId = String(target.registration_id);

  let tickets: AmphoraTicket[];
  try {
    tickets = await (deps.readTickets ?? productionReader)(orderOfTicket);
  } catch (error) {
    return { kind: "unavailable", detail: `Amphora tickets of ${orderOfTicket} could not be read: ${describeError(error)}` };
  }
  const seen = ticketEvidence(tickets, orderOfTicket, input.request.ticketId, input.request.messageStamp);
  const evidence = { ...seen.evidence, readAt: new Date().toISOString() };

  const written = await withFrozenMembers(
    () => registrationMembers(registrationId),
    (members) =>
      writeDb(job).transact([
        ...registrationLocks(registrationId, members),
        sql`SELECT c.id FROM collection_requests c WHERE c.id = ${requestId}::uuid FOR UPDATE`,
        sql`SELECT mc.id FROM method_changes mc
             WHERE mc.id = (SELECT c.method_change_id FROM collection_requests c WHERE c.id = ${requestId}::uuid) FOR UPDATE`,
        sql`
          WITH obs AS (
            INSERT INTO collection_observations (collection_request_id, amphora_order_id, ticket_id, ticket, messages)
            VALUES (${requestId}::uuid, ${orderOfTicket}, ${input.request.ticketId},
                    ${JSON.stringify(seen.observation.ticket)}::jsonb, ${JSON.stringify(seen.observation.messages)}::jsonb)
            RETURNING id
          ),
          d AS (
            SELECT CASE
              WHEN c.state <> 'asked'
                   OR (c.owner = 'method_change'
                       AND NOT EXISTS (SELECT 1 FROM method_changes dmc WHERE dmc.id = c.method_change_id AND ${changeTicketSent(sql`dmc`)}))
                THEN 'not-awaiting-confirmation'
              WHEN NOT ${collectionTargetCurrent(sql`c`)} THEN 'target-not-current'
              WHEN c.ticket_id IS DISTINCT FROM ${input.request.ticketId} THEN 'ticket-mismatch'
              WHEN NOT ${seen.ticketOnOrder}::boolean THEN 'ticket-not-on-order'
              WHEN ${seen.matches}::int > 1 THEN 'message-ambiguous'
              WHEN ${seen.matches}::int = 0 THEN 'message-not-found'
              WHEN ${input.request.date}::date < ${madridToday} THEN 'date-past'
            END AS refusal
              FROM collection_requests c WHERE c.id = ${requestId}::uuid
          ),
          ins AS (
            INSERT INTO collection_confirmations (id, collection_request_id, request, state, refusal, evidence, observation_id)
            SELECT ${input.confirmationId}::uuid, ${requestId}::uuid, ${JSON.stringify(request)}::jsonb,
                   CASE WHEN d.refusal IS NULL THEN 'confirmed' ELSE 'refused' END, d.refusal,
                   ${JSON.stringify(evidence)}::jsonb, (SELECT id FROM obs)
              FROM d
            ON CONFLICT (id) DO NOTHING
            RETURNING id, state
          ),
          up AS (
            UPDATE collection_requests c
               SET state = 'confirmed', confirmed_date = ${input.request.date}::date,
                   confirmation_id = ${input.confirmationId}::uuid, confirmed_at = now(), updated_at = now()
              FROM ins
             WHERE c.id = ${requestId}::uuid AND ins.state = 'confirmed' AND c.state = 'asked'
               AND ${collectionTargetCurrent(sql`c`)}
            RETURNING c.id, c.method_change_id
          ),
          -- R3-b: the parcel's ONE notice, the same row the planner inserted
          -- (or the cutover re-bound) — it now names what it tells.
          notice AS (
            UPDATE shipment_effects n SET collection_confirmation_id = ${input.confirmationId}::uuid
              FROM up
             WHERE n.collection_request_id = up.id AND n.kind = 'notify'
            RETURNING n.id, n.state, n.resolution
          ),
          told AS (
            SELECT 1 FROM notice
             WHERE notice.state IN ('confirmed', 'historical') OR (notice.state = 'resolved' AND notice.resolution = 'confirmed')
          ),
          chg AS (
            UPDATE method_changes mc
               SET state = CASE WHEN EXISTS (SELECT 1 FROM told) THEN 'done' ELSE 'confirmed' END,
                   completion = CASE WHEN EXISTS (SELECT 1 FROM told) THEN 'already-notified' END,
                   updated_at = now()
              FROM up
             WHERE mc.id = up.method_change_id AND ${changeTicketSent(sql`mc`)}
            RETURNING mc.id
          )
          SELECT assert_true((SELECT count(*) FROM ins) = 0
                             OR (SELECT state FROM ins) = 'refused'
                             OR ((SELECT count(*) FROM up) = 1 AND (SELECT count(*) FROM notice) = 1
                                 AND ((SELECT method_change_id FROM up) IS NULL OR (SELECT count(*) FROM chg) = 1)),
                             ${`collection-confirm-refused:${requestId}`}) AS ok`,
      ])
  );
  if (!written.ok) return { kind: "unavailable", detail: `parcel ${registrationId} gained a member while confirming; try again` };

  const decided = await answer(false);
  if (!decided) return { kind: "not-found" };
  if (decided.kind === "answered" && decided.state === "confirmed") await startNotice(job);
  return decided;

  /** The notice's executor, after the commit. A failed start is recovery's. */
  async function startNotice(cap: VerifiedOrderId) {
    const [notice] = rowsOf(
      await readQuery(sql`
        SELECT e.id FROM shipment_effects e
         WHERE e.collection_request_id = ${requestId}::uuid AND e.kind = 'notify' AND e.state = 'undispatched'
           AND e.collection_confirmation_id IS NOT NULL`)
    );
    if (!notice) return;
    try {
      await (deps.start ?? startEffectDispatch)(cap, String(notice.id));
    } catch (error) {
      console.error(`[collection] request ${requestId}: booked notice not started (recovery will):`, describeError(error));
    }
  }
}
