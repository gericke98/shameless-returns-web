import "server-only";
// The `amphora_pickup` effect (change-method C4, R2-8, R3-5): ask Amphora, on
// the return ticket of the FROZEN Amphora ORDER, to collect on the requested
// date. Ported from scripts/amphora-request-pickup.ts without its selection
// by order name (Codex r1 #8): the ticket is found or created by the order id
// the change froze (`amphora_order_id`, the return's own `order_id`, R3-5),
// and the return it is about is the frozen return id.
//
//   1. read `tickets/get` on that order: an OPEN `order` ticket bound to that
//      exact entity → `add_message` on it; none → `tickets/create`;
//   2. the ticket id Amphora's own listing gives (`gap`) is the effect's
//      `external_id` and is kept on the change (`ticket_id`) by `onConfirmed`,
//      which also moves the change to `ticket_sent` and releases its hold
//      (lib/methodChange/outcomes.ts).
//
// A ticket write is one-way and Amphora keys nothing by our id (no reconcile):
// a lost answer is `unknown`, for a human (resolve-effect --confirmed <ticket id>).
// A read that fails before any write is `not-sent`.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import { addAmphoraTicketMessage, createAmphoraTicket, getAmphoraTickets, type AmphoraTicket } from "@/lib/server/amphora";
import { pickupKey } from "@/lib/methodChange/keys";
import { changeApproveConfirmed, pickupConfirmedStatements } from "@/lib/methodChange/outcomes";
import { classifyAmphoraError } from "./amphoraCreate";
import { changeTargetHolds } from "./amphoraApprove";
import { providerConfig } from "./config";
import { PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

/** The subcategory of a return ticket (company-api.yaml TicketCreateInput). */
export const RETURN_TICKET_SUBCATEGORY = "order chn_ret";

export type AmphoraPickupRequest = {
  methodChangeId: string;
  /** The ticket's entity: the frozen Amphora ORDER id (R3-5). */
  ticketOrderId: string;
  /** The return it is about: the frozen Amphora return id (R2-8). */
  returnId: string;
  registrationId: string;
  /** Europe/Madrid calendar date, YYYY-MM-DD. */
  requestedDate: string;
  message: string;
};

const SPANISH_DATE = new Intl.DateTimeFormat("es-ES", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" });

/** The message Amphora's team reads. Pure: the same change, the same words. */
export function pickupMessage(r: { returnId: string; ticketOrderId: string; requestedDate: string }): string {
  const day = SPANISH_DATE.format(new Date(`${r.requestedDate}T00:00:00Z`));
  return (
    `Buenos días,\n\n` +
    `Hemos aprobado por API la devolución ${r.returnId} (pedido ${r.ticketOrderId}) sin datos de transportista: ` +
    `la recogida en la dirección del cliente la organizáis vosotros.\n\n` +
    `El cliente pide la recogida para el **${day} (${r.requestedDate})**.\n\n` +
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

const PREREQUISITE_REASON = "the change's collection approve is not confirmed yet";

export function amphoraPickupEffect(scope: LifecycleScope, shipmentId: string, commandKey: string): ProviderEffect<AmphoraPickupRequest> {
  const { submissionId, orderId } = scope;
  const timeout = { timeout: PROVIDER_TIMEOUT_MS };

  return {
    // The approve first: the ticket asks Amphora to collect an APPROVED return.
    prerequisite: {
      async ready() {
        const rows = rowsOf(
          await readQuery(sql`
            SELECT 1 FROM shipment_effects e JOIN return_shipments sh ON sh.id = e.shipment_id
             WHERE e.shipment_id = ${shipmentId} AND e.kind = 'amphora_pickup' AND e.command_key = ${commandKey}
               AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}
               AND ${changeApproveConfirmed(sql`e`)}`)
        );
        return rows.length === 1;
      },
      holds: changeApproveConfirmed(sql`e`),
      reason: PREREQUISITE_REASON,
    },

    claimGuard: (request) => ({
      holds: commandKey === pickupKey(request?.methodChangeId ?? "") ? changeTargetHolds(request, "approved") : sql`false`,
      reason: "the method change is not approved any more, or its frozen parcel or Amphora return changed",
    }),

    async prepare() {
      providerConfig("amphora_pickup"); // D3: refuses before anything is claimed
      const [row] = rowsOf(
        await readQuery(sql`
          SELECT mc.id, mc.state, mc.shipment_id, mc.registration_id, mc.amphora_return_id, mc.amphora_order_id,
                 to_char(mc.requested_date, 'YYYY-MM-DD') AS requested_date
            FROM shipment_effects e
            JOIN return_shipments sh ON sh.id = e.shipment_id
            JOIN method_changes mc ON mc.id = e.method_change_id AND mc.submission_id = sh.submission_id
           WHERE e.shipment_id = ${shipmentId} AND e.kind = 'amphora_pickup' AND e.command_key = ${commandKey}
             AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`)
      );
      if (!row) throw new FatalError(`${commandKey} on shipment ${shipmentId} is no method change's pickup`);
      const changeId = String(row.id);
      if (commandKey !== pickupKey(changeId)) throw new FatalError(`${commandKey} is not change ${changeId}'s pickup`);
      if (String(row.shipment_id) !== shipmentId) throw new FatalError(`method change ${changeId} froze another shipment`);
      if (row.state !== "approved") throw new FatalError(`method change ${changeId} is ${row.state}, not approved`);
      const target = { returnId: String(row.amphora_return_id), ticketOrderId: String(row.amphora_order_id), requestedDate: String(row.requested_date) };
      return { methodChangeId: changeId, registrationId: String(row.registration_id), ...target, message: pickupMessage(target) };
    },

    onConfirmed: (outcome, guard, request) => pickupConfirmedStatements(request.methodChangeId, outcome.externalId, guard),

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
      // The id add_message takes is the listing's (`gap`): read it back.
      try {
        const now = openOrderTickets(await getAmphoraTickets(request.ticketOrderId, timeout), request.ticketOrderId);
        const ticketId = now.length === 1 ? ticketIdOf(now[0]) : null;
        if (ticketId) return { kind: "confirmed", externalId: ticketId, evidence: { via: "create", ticket: ticketId, created } };
        return { kind: "ambiguous", reason: `ticket created, and ${now.length} open order tickets read back on ${request.ticketOrderId}`, evidence: { created } };
      } catch (error) {
        return { kind: "ambiguous", reason: `ticket created; its id could not be read back: ${String((error as any)?.message ?? error)}`, evidence: { created } };
      }
    },
  };
}
