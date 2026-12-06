import "server-only";
// The `amphora_pickup` effect — a collection request's ASK (cm-plan N1 REV 2
// R2-1; change-method C4, R2-8, R3-5): ask Amphora, on the return ticket of the
// request's FROZEN Amphora ORDER, for the collection date. The PARCEL owns it
// and its request names it (`collection_request_id`, drizzle/0027) — one ask
// per parcel, ever, whoever planned it:
//   - normal         the AMPHORA lane's create was approved (auto_approve):
//                    Amphora arranges the collection; we ask for the date it booked;
//   - method_change  a change's approve confirmed: we ask for the customer's date.
// Ported from scripts/amphora-request-pickup.ts without its selection by order
// name (Codex r1 #8): the ticket is found or created by the frozen order id, and
// the return it is about is the frozen return id.
//
//   1. read `tickets/get` on that order: an OPEN `order` ticket bound to that
//      exact entity → `add_message` on it; none → `tickets/create`, whose
//      documented answer names the ticket (`ticket_id`), verified by reading
//      the ticket back on that order;
//   2. that ticket id is the effect's `external_id` and the request's
//      `ticket_id`, written by `onConfirmed` (lib/collection/outcomes.ts) with
//      the request `asked` (and a change owner `ticket_sent`, its hold released).
//
// While it is being sent (or its send is unknown) the parcel is HELD
// (lib/collection/predicates.ts collectionAskInFlight): reissue and both cancel
// claims refuse it. A ticket write is one-way and Amphora keys nothing by our
// id (no reconcile): a lost answer is `unknown`, for a human (resolve-effect).
// A read that fails before any write is `not-sent`.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import type { DispatchOutcome, RegistrationScope } from "@/lib/lifecycle/effects";
import { addAmphoraTicketMessage, createAmphoraTicket, getAmphoraTickets, type AmphoraTicket } from "@/lib/server/amphora";
import { askKey } from "@/lib/collection/keys";
import { askClaimGuard, askConfirmedStatements, askReady, ASK_PREREQUISITE_REASON } from "@/lib/collection/outcomes";
import { classifyAmphoraError } from "./amphoraCreate";
import { providerConfig } from "./config";
import { PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

/** The subcategory of a return ticket (company-api.yaml TicketCreateInput). */
export const RETURN_TICKET_SUBCATEGORY = "order chn_ret";

export type AmphoraPickupRequest = {
  /** The request that owns this ask (drizzle/0027). */
  collectionRequestId: string;
  /** Its owner's change, when a method change planned it. */
  methodChangeId: string | null;
  /** The ticket's entity: the request's frozen Amphora ORDER id (R3-5). */
  ticketOrderId: string;
  /** The return it is about: the request's frozen Amphora return id (R2-8). */
  returnId: string;
  registrationId: string;
  /** Europe/Madrid calendar date the customer asked for, YYYY-MM-DD; null: Amphora's own booking. */
  requestedDate: string | null;
  message: string;
};

const SPANISH_DATE = new Intl.DateTimeFormat("es-ES", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" });

/**
 * The message Amphora's team reads. Pure: the same request, the same words.
 * A normal ask (no requested date): the return was auto-approved, Amphora
 * books the collection — tell us the date. A change's: the customer's date.
 */
// Copy approved by Santi 2026-12-05 (both Spanish ask texts below; plain text, no markdown: Amphora's ticket view may not render it).
export function pickupMessage(r: { returnId: string; ticketOrderId: string; requestedDate: string | null }): string {
  if (r.requestedDate === null) {
    return (
      `Buenos días,\n\n` +
      `La devolución ${r.returnId} (pedido ${r.ticketOrderId}) está aprobada con recogida en la dirección del cliente, ` +
      `que organizáis vosotros.\n\n` +
      `¿Nos confirmáis por escrito en este ticket la fecha de recogida que habéis reservado, por favor? ` +
      `No avisamos al cliente hasta tenerla.\n\n` +
      `Gracias.`
    );
  }
  const day = SPANISH_DATE.format(new Date(`${r.requestedDate}T00:00:00Z`));
  return (
    `Buenos días,\n\n` +
    `Hemos aprobado por API la devolución ${r.returnId} (pedido ${r.ticketOrderId}) sin datos de transportista: ` +
    `la recogida en la dirección del cliente la organizáis vosotros.\n\n` +
    `El cliente pide la recogida para el ${day} (${r.requestedDate}).\n\n` +
    `Confirmadnos por escrito en este ticket la fecha de recogida, por favor, antes de que avisemos al cliente. ` +
    `Si ese día no fuera posible, decidnos la primera fecha que sí lo sea.\n\n` +
    `Gracias.`
  );
}

/** The open `order` tickets bound to exactly this entity (Amphora allows one per type and order). */
export function openOrderTickets(tickets: readonly AmphoraTicket[], entityId: string): AmphoraTicket[] {
  return tickets.filter((t) => t.is_closed !== true && t.scope === "order" && t.entity_id === entityId);
}

const ticketIdOf = (t: AmphoraTicket) => t.gap ?? t.legacy_gap ?? null;

export function amphoraPickupEffect(scope: RegistrationScope, registrationId: string, commandKey: string): ProviderEffect<AmphoraPickupRequest> {
  const { orderId } = scope;
  const timeout = { timeout: PROVIDER_TIMEOUT_MS };
  const own = sql`e.registration_id = ${registrationId}::uuid AND e.order_id = ${orderId} AND e.kind = 'amphora_pickup' AND e.command_key = ${commandKey}`;

  return {
    // A change's ask waits for the change's approve (Amphora collects an APPROVED return).
    prerequisite: {
      async ready() {
        const rows = rowsOf(await readQuery(sql`SELECT 1 FROM shipment_effects e WHERE ${own} AND ${askReady(sql`e`)}`));
        return rows.length === 1;
      },
      holds: askReady(sql`e`),
      reason: ASK_PREREQUISITE_REASON,
    },

    claimGuard: (request) => askClaimGuard(request),

    async prepare() {
      providerConfig("amphora_pickup"); // D3: refuses before anything is claimed
      const [row] = rowsOf(
        await readQuery(sql`
          SELECT c.id, c.state, c.owner, c.method_change_id, c.registration_id, c.amphora_return_id, c.amphora_order_id,
                 to_char(c.requested_date, 'YYYY-MM-DD') AS requested_date
            FROM shipment_effects e
            JOIN collection_requests c ON c.id = e.collection_request_id AND c.registration_id = e.registration_id AND c.order_id = e.order_id
           WHERE ${own}`)
      );
      if (!row) throw new FatalError(`${commandKey} on parcel ${registrationId} is no collection request's ask`);
      const requestId = String(row.id);
      if (commandKey !== askKey(requestId)) throw new FatalError(`${commandKey} is not request ${requestId}'s ask`);
      if (row.state !== "planned") throw new FatalError(`collection request ${requestId} is ${row.state}, not planned`);
      const target = {
        returnId: String(row.amphora_return_id),
        ticketOrderId: String(row.amphora_order_id),
        requestedDate: row.requested_date === null ? null : String(row.requested_date),
      };
      return {
        collectionRequestId: requestId,
        methodChangeId: row.method_change_id ? String(row.method_change_id) : null,
        registrationId: String(row.registration_id),
        ...target,
        message: pickupMessage(target),
      };
    },

    onConfirmed: (outcome, guard, request) =>
      askConfirmedStatements(request.collectionRequestId, request.methodChangeId, outcome.externalId, guard),

    async dispatch(request): Promise<DispatchOutcome> {
      // 1. Read first: nothing has been written while this can fail.
      let open: AmphoraTicket[];
      try {
        open = openOrderTickets(await getAmphoraTickets(request.ticketOrderId, timeout), request.ticketOrderId);
      } catch (error) {
        const answer = classifyAmphoraError(error);
        return { kind: "not-sent", reason: `tickets/get ${request.ticketOrderId} before writing: ${"reason" in answer ? answer.reason : "failed"}` };
      }
      if (open.length > 1) {
        return {
          kind: "rejected",
          reason: `${open.length} open order tickets on ${request.ticketOrderId}: which one to write on is a human's call`,
          evidence: { tickets: open.map(ticketIdOf) },
        };
      }

      // 2a. Reply on the one open ticket.
      if (open.length === 1) {
        const ticketId = ticketIdOf(open[0]);
        if (!ticketId) return { kind: "rejected", reason: `the open ticket on ${request.ticketOrderId} has no id`, evidence: { ticket: open[0] } };
        try {
          await addAmphoraTicketMessage(ticketId, request.message, timeout);
        } catch (error) {
          return classifyAmphoraError(error);
        }
        return { kind: "confirmed", externalId: ticketId, evidence: { via: "add_message", ticket: ticketId, order: request.ticketOrderId } };
      }

      // 2b. Open one.
      let created: { ticket_id?: string; order_id?: string };
      try {
        created = await createAmphoraTicket(
          { orderId: request.ticketOrderId, subcategory: RETURN_TICKET_SUBCATEGORY, message: request.message },
          timeout
        );
      } catch (error) {
        return classifyAmphoraError(error);
      }
      if (created?.order_id && created.order_id !== request.ticketOrderId) {
        return {
          kind: "ambiguous",
          reason: `Amphora bound the new ticket to order ${created.order_id}, not ${request.ticketOrderId}`,
          evidence: { created },
        };
      }
      // The documented answer names the ticket (`ticket_id`, TicketCreateResponse);
      // it is verified by reading it back, bound to exactly this order.
      const ticketId = created?.ticket_id ? String(created.ticket_id) : null;
      if (!ticketId) return { kind: "ambiguous", reason: `Amphora created a ticket on ${request.ticketOrderId} without naming it`, evidence: { created } };
      try {
        const listed = (await getAmphoraTickets(request.ticketOrderId, timeout)).filter(
          (t) => (t.gap === ticketId || t.legacy_gap === ticketId) && t.entity_id === request.ticketOrderId
        );
        if (listed.length === 1) return { kind: "confirmed", externalId: ticketId, evidence: { via: "create", ticket: ticketId, created } };
        return { kind: "ambiguous", reason: `ticket ${ticketId} created, and read back ${listed.length} times on ${request.ticketOrderId}`, evidence: { created } };
      } catch (error) {
        return { kind: "ambiguous", reason: `ticket ${ticketId} created; it could not be read back: ${String((error as any)?.message ?? error)}`, evidence: { created } };
      }
    },
  };
}
