/**
 * Change-method R3-3 / R3-8 item 6 — record the collection date Amphora
 * confirmed on the change's ticket (lib/methodChange/confirm.ts). It READS
 * Amphora first: the ticket must be bound to the change's frozen Amphora
 * order and the message must be Amphora's, on that ticket. Only then is the
 * date written and the customer's "collection booked for <date>" email sent.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/method-change.ts confirm \
 *     --change <change id> --date YYYY-MM-DD --ticket "<ticket id>" --ticket-message "<message date stamp>" \
 *     --by <name> [--key <uuid>] [--write]
 *
 * `--ticket` is the id the change kept (method_changes.ticket_id, Amphora's
 * `gap`); `--ticket-message` is the `date` of Amphora's reply exactly as
 * scripts/amphora-tickets.ts prints it from tickets/get (a message has no
 * other id). `--key` makes a retry the same attempt; without it a new one is
 * minted and printed. Without --write it only reads and says what it would do.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      change: { type: "string" },
      date: { type: "string" },
      ticket: { type: "string" },
      "ticket-message": { type: "string" },
      by: { type: "string" },
      key: { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  if (positionals[0] !== "confirm") throw new Error("usage: method-change.ts confirm --change <id> --date YYYY-MM-DD --ticket <id> --ticket-message <stamp> --by <name> [--write]");
  if (!values.change) throw new Error("--change <id> is required");
  const request = {
    date: values.date ?? "",
    ticketId: values.ticket ?? "",
    ticketMessageId: values["ticket-message"] ?? "",
    by: values.by ?? userInfo().username,
  };
  const { getAmphoraTickets } = await import("@/lib/server/amphora");
  const { readQuery } = await import("@/db/drizzle");
  const { sql } = await import("drizzle-orm");
  const { ticketEvidence, invalidConfirm, confirmMethodChange } = await import("@/lib/methodChange/confirm");
  const shape = invalidConfirm(request);
  if (shape) throw new Error(shape);

  if (!values.write) {
    const rows: any = await readQuery(sql`SELECT state, ticket_id, amphora_order_id FROM method_changes WHERE id = ${values.change}::uuid`);
    const [change] = rows?.rows ?? rows ?? [];
    if (!change) throw new Error(`no method change ${values.change}`);
    const seen = ticketEvidence(await getAmphoraTickets(String(change.amphora_order_id)), String(change.amphora_order_id), request.ticketId, request.ticketMessageId);
    console.log(JSON.stringify({ change: { id: values.change, ...change }, request, amphora: seen }, null, 2));
    console.log("DRY: nothing written. Pass --write.");
    return;
  }
  // Its write capability, minted here (F1 spec §11): the operator running it, for the change's order.
  const { systemTarget } = await import("@/lib/server/identity");
  const confirmationId = values.key ?? randomUUID();
  const out = await confirmMethodChange((orderId) => systemTarget(orderId, "method-change-confirm"), {
    confirmationId,
    changeId: values.change,
    request,
  });
  console.log(JSON.stringify({ key: confirmationId, ...out }, null, 2));
  if (out.kind !== "answered" || out.state !== "confirmed") process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
