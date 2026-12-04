import "server-only";
// Change-method R3-3 + R3-8 item 6: the ONE writer of a confirmed collection
// date. The operator (or the shameless-agent reading Amphora's reply) runs it
// with the ticket and the message where Amphora confirmed the date; the B3
// API will call this same function.
//
//   1. Replay: every attempt is its own row (`method_change_confirmations`),
//      keyed by the caller's id. The same id with the same request answers the
//      stored row; with another request it is `idempotency-conflict`.
//   2. READ Amphora (`tickets/get` on the change's FROZEN Amphora ORDER id,
//      R3-5): the ticket must be bound to exactly that order, and the message
//      must be on it, written by Amphora. A message carries no id of its own,
//      and its stamp `date` is not guaranteed unique (Codex 283822e K5): what
//      was read is kept as an immutable, locally identified OBSERVATION
//      (method_change_observations: our id, the ticket, its Amphora-side
//      messages with full bodies, the read time), written in the same
//      transaction as the attempt, which names it. The stamp must match
//      exactly ONE Amphora message in it; two or more refuse
//      `message-ambiguous` — never a pick. The evidence is the matched body.
//      A failed read writes nothing (`unavailable`).
//   3. ONE transaction, under the lifecycle locks then the change row: the
//      refusal expression decides — K4: the change's frozen parcel must still
//      be the return's live parcel (`target-not-current` otherwise); the attempt row is written with the
//      answer; a confirmation also writes the change (`confirmed`, the date,
//      who, the evidence) and inserts the "booked for <date>" email — the
//      only place that email is ever inserted.
//   4. After the commit: the email's executor is started (recovery covers a
//      crash in between).
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import { describeError } from "@/lib/describeError";
import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";
import { startEffectDispatch } from "@/lib/lifecycle/run";
import { getAmphoraTickets, type AmphoraTicket, type AmphoraTicketMessage } from "@/lib/server/amphora";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { madridToday } from "./eligibility";
import { bookedKey } from "./keys";
import type { MethodChangeConfirmRefusal } from "./refusals";
import { changeTicketSent } from "./states";
import { changeTargetCurrent } from "./target";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type ConfirmRequest = {
  /** Europe/Madrid calendar date Amphora confirmed, YYYY-MM-DD. */
  date: string;
  /** The Amphora ticket id (`gap`), as the change keeps it. */
  ticketId: string;
  /** The message's identity on that ticket: Amphora's `date` stamp, exactly as tickets/get returns it. */
  ticketMessageId: string;
  by: string;
};

export type ConfirmOutcome =
  | { kind: "answered"; confirmationId: string; changeId: string; state: "confirmed" | "refused"; refusal: MethodChangeConfirmRefusal | null; replayed: boolean }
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
  for (const k of ["ticketId", "ticketMessageId", "by"] as const) {
    if (typeof r[k] !== "string" || r[k].trim() === "") return `${k} is required`;
  }
  return null;
}

const canonical = (changeId: string, r: ConfirmRequest) => ({ changeId, date: r.date, ticketId: r.ticketId, ticketMessageId: r.ticketMessageId, by: r.by });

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
export function ticketEvidence(tickets: readonly AmphoraTicket[], orderId: string, ticketId: string, messageId: string) {
  const onOrder = tickets.filter((t) => (t.gap === ticketId || t.legacy_gap === ticketId) && t.entity_id === orderId);
  const ticket = onOrder.length === 1 ? onOrder[0] : null;
  const observed = (ticket?.messages ?? []).filter((m) => m.side === "amphora").map(body);
  const matches = observed.filter((m) => m.date === messageId);
  return {
    ticketOnOrder: ticket !== null,
    matches: matches.length,
    observation: {
      ticket: ticket ? { id: ticketId, entity_id: ticket.entity_id ?? null, subcategory: ticket.subcategory ?? null, is_closed: ticket.is_closed ?? null } : null,
      messages: observed,
    },
    evidence: {
      ticket: ticket ? { id: ticketId, entity_id: ticket.entity_id ?? null, subcategory: ticket.subcategory ?? null, is_closed: ticket.is_closed ?? null } : null,
      message: matches.length === 1 ? matches[0] : null,
    },
  };
}

/**
 * `mint`: the entry point's credential for the change's order (the CLI, the
 * B3 route), never minted here.
 */
export async function confirmMethodChange(
  mint: (orderId: string) => VerifiedOrderId,
  input: { confirmationId: string; changeId: string; request: ConfirmRequest },
  deps: { readTickets?: TicketReader; start?: (job: VerifiedOrderId, effectId: string) => Promise<unknown> } = {}
): Promise<ConfirmOutcome> {
  if (!UUID.test(input.confirmationId)) return { kind: "invalid", detail: "the confirmation id must be a uuid" };
  if (!UUID.test(input.changeId)) return { kind: "invalid", detail: "the change id must be a uuid" };
  const shape = invalidConfirm(input.request);
  if (shape) return { kind: "invalid", detail: shape };
  const request = canonical(input.changeId, input.request);

  const answer = async (replayed: boolean): Promise<ConfirmOutcome | null> => {
    const [row] = rowsOf(await readQuery(sql`SELECT * FROM method_change_confirmations WHERE id = ${input.confirmationId}::uuid`));
    if (!row) return null;
    if (String(row.method_change_id) !== input.changeId || !sameRequest(row.request, request)) {
      return { kind: "idempotency-conflict", confirmationId: input.confirmationId };
    }
    return {
      kind: "answered",
      confirmationId: input.confirmationId,
      changeId: input.changeId,
      state: row.state,
      refusal: row.refusal ?? null,
      replayed,
    };
  };
  const [change] = rowsOf(await readQuery(sql`SELECT * FROM method_changes WHERE id = ${input.changeId}::uuid`));
  const stored = await answer(true);
  if (stored) {
    if (stored.kind === "answered" && stored.state === "confirmed" && change) await startBooked(mint(String(change.order_id)));
    return stored;
  }
  if (!change) return { kind: "not-found" };
  // A change refused at request froze no target: the decision below refuses it (not-awaiting-confirmation).
  const job = mint(String(change.order_id));

  let tickets: AmphoraTicket[] = [];
  if (change.amphora_order_id) {
    try {
      tickets = await (deps.readTickets ?? productionReader)(String(change.amphora_order_id));
    } catch (error) {
      return { kind: "unavailable", detail: `Amphora tickets of ${change.amphora_order_id} could not be read: ${describeError(error)}` };
    }
  }
  const seen = ticketEvidence(tickets, String(change.amphora_order_id ?? ""), input.request.ticketId, input.request.ticketMessageId);
  const evidence = { ...seen.evidence, readAt: new Date().toISOString() };
  // Nothing is observed when nothing was read (a change refused at request froze no order).
  const observed = change.amphora_order_id !== null && change.amphora_order_id !== undefined;
  const scope = { submissionId: String(change.submission_id), orderId: String(change.order_id) };
  const locks = change.shipment_id
    ? lifecycleLockPrefix(scope, String(change.shipment_id))
    : [sql`SELECT s.id FROM return_submissions s WHERE s.id = ${scope.submissionId} AND s.order_id = ${scope.orderId} FOR UPDATE`];

  await writeDb(job).transact([
    ...locks,
    sql`SELECT mc.id FROM method_changes mc WHERE mc.id = ${input.changeId}::uuid FOR UPDATE`,
    sql`
      WITH obs AS (
        INSERT INTO method_change_observations (method_change_id, amphora_order_id, ticket_id, ticket, messages)
        SELECT ${input.changeId}::uuid, ${String(change.amphora_order_id ?? "")}, ${input.request.ticketId},
               ${JSON.stringify(seen.observation.ticket)}::jsonb, ${JSON.stringify(seen.observation.messages)}::jsonb
         WHERE ${observed}::boolean
        RETURNING id
      ),
      d AS (
        SELECT CASE
          WHEN NOT ${changeTicketSent(sql`mc`)} THEN 'not-awaiting-confirmation'
          WHEN NOT ${changeTargetCurrent(sql`mc`)} THEN 'target-not-current'
          WHEN mc.ticket_id IS DISTINCT FROM ${input.request.ticketId} THEN 'ticket-mismatch'
          WHEN NOT ${seen.ticketOnOrder}::boolean THEN 'ticket-not-on-order'
          WHEN ${seen.matches}::int > 1 THEN 'message-ambiguous'
          WHEN ${seen.matches}::int = 0 THEN 'message-not-found'
          WHEN ${input.request.date}::date < ${madridToday} THEN 'date-past'
        END AS refusal
          FROM method_changes mc WHERE mc.id = ${input.changeId}::uuid
      ),
      ins AS (
        INSERT INTO method_change_confirmations (id, method_change_id, request, state, refusal, evidence, observation_id)
        SELECT ${input.confirmationId}::uuid, ${input.changeId}::uuid, ${JSON.stringify(request)}::jsonb,
               CASE WHEN d.refusal IS NULL THEN 'confirmed' ELSE 'refused' END, d.refusal, ${JSON.stringify(evidence)}::jsonb,
               (SELECT id FROM obs)
          FROM d
        ON CONFLICT (id) DO NOTHING
        RETURNING id, state
      ),
      up AS (
        UPDATE method_changes mc
           SET state = 'confirmed', confirmed_date = ${input.request.date}::date, confirmed_by = ${input.request.by},
               confirmation_evidence = ${JSON.stringify({ confirmation: input.confirmationId, ...evidence })}::jsonb
                                       || jsonb_build_object('observation', (SELECT id FROM obs)),
               ticket_message_id = ${input.request.ticketMessageId}, confirmed_at = now(), updated_at = now()
          FROM ins
         WHERE mc.id = ${input.changeId}::uuid AND ins.state = 'confirmed' AND ${changeTicketSent(sql`mc`)}
           AND ${changeTargetCurrent(sql`mc`)}
        RETURNING mc.id, mc.shipment_id, mc.registration_id
      ),
      -- K3: the booking is a PARCEL fact, recorded here (the only writer for a
      -- change-owned parcel) with what proves it; written once.
      fact AS (
        UPDATE parcel_registrations r
           SET collection_confirmed_at = now(), collection_confirmed_by = ${input.request.by},
               collection_evidence = jsonb_build_object(
                 'source', 'method-change', 'methodChange', up.id, 'confirmation', ${input.confirmationId}::text,
                 'observation', (SELECT id FROM obs), 'ticketId', ${input.request.ticketId}::text,
                 'ticketMessageId', ${input.request.ticketMessageId}::text, 'date', ${input.request.date}::text)
          FROM up
         WHERE r.id = up.registration_id AND r.collection_confirmed_at IS NULL
        RETURNING r.id
      ),
      booked AS (
        INSERT INTO shipment_effects (shipment_id, kind, command_key, method_change_id)
        SELECT up.shipment_id, 'notify', ${bookedKey(input.changeId)}, up.id FROM up
        RETURNING id
      )
      SELECT assert_true((SELECT count(*) FROM ins) = 0
                         OR (SELECT state FROM ins) = 'refused'
                         OR ((SELECT count(*) FROM up) = 1 AND (SELECT count(*) FROM booked) = 1),
                         ${`method-change-confirm-refused:${input.changeId}`}) AS ok`,
  ]);

  const decided = await answer(false);
  if (!decided) return { kind: "not-found" };
  if (decided.kind === "answered" && decided.state === "confirmed") await startBooked(job);
  return decided;

  /** The booked email's executor, after the commit. A failed start is recovery's. */
  async function startBooked(cap: VerifiedOrderId) {
    const changeId = input.changeId;
    const [email] = rowsOf(
      await readQuery(sql`
        SELECT e.id FROM shipment_effects e
         WHERE e.method_change_id = ${changeId}::uuid AND e.kind = 'notify' AND e.command_key = ${bookedKey(changeId)}
           AND e.state = 'undispatched'`)
    );
    if (!email) return;
    try {
      await (deps.start ?? startEffectDispatch)(cap, String(email.id));
    } catch (error) {
      console.error(`[method-change] ${changeId}: booked email not started (recovery will):`, describeError(error));
    }
  }
}
