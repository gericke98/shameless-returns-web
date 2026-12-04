/**
 * cm-plan N1 R2-5 — record the collection date Amphora confirmed on a
 * collection request's ticket (lib/collection/confirm.ts confirmCollection),
 * for a normal AMPHORA-lane parcel and a method change alike. It READS Amphora
 * first: the ticket must be listed on the request's frozen Amphora order and
 * the message must be Amphora's, on that ticket. Only then is the date written
 * and the parcel's one "your collection is booked for <date>" email sent.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/collection.ts confirm \
 *     --request <collection request id> --date YYYY-MM-DD --ticket "<ticket id>" --ticket-message "<message date stamp>" \
 *     --by <name> [--key <uuid>] [--write]
 *
 * `--ticket` is the id the request kept (collection_requests.ticket_id,
 * Amphora's `gap`); `--ticket-message` is the `date` stamp of Amphora's reply
 * exactly as scripts/amphora-tickets.ts prints it from tickets/get — it selects
 * the message within what confirm reads (a message has no other id). `--key`
 * makes a retry the same attempt; without it a new one is minted and printed.
 * Without --write it only reads and says what it would do.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      request: { type: "string" },
      date: { type: "string" },
      ticket: { type: "string" },
      "ticket-message": { type: "string" },
      by: { type: "string" },
      key: { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  if (positionals[0] !== "confirm") {
    throw new Error("usage: collection.ts confirm --request <id> --date YYYY-MM-DD --ticket <id> --ticket-message <stamp> --by <name> [--write]");
  }
  if (!values.request) throw new Error("--request <collection request id> is required");
  const request = {
    date: values.date ?? "",
    ticketId: values.ticket ?? "",
    messageStamp: values["ticket-message"] ?? "",
    by: values.by ?? userInfo().username,
  };
  const { getAmphoraTickets } = await import("@/lib/server/amphora");
  const { readQuery } = await import("@/db/drizzle");
  const { sql } = await import("drizzle-orm");
  const { ticketEvidence, invalidConfirm, confirmCollection } = await import("@/lib/collection/confirm");
  const shape = invalidConfirm(request);
  if (shape) throw new Error(shape);

  if (!values.write) {
    const rows: any = await readQuery(
      sql`SELECT id, owner, method_change_id, state, ticket_id, amphora_order_id, amphora_return_id FROM collection_requests WHERE id = ${values.request}::uuid`
    );
    const [target] = rows?.rows ?? rows ?? [];
    if (!target) throw new Error(`no collection request ${values.request}`);
    const seen = ticketEvidence(await getAmphoraTickets(String(target.amphora_order_id)), String(target.amphora_order_id), request.ticketId, request.messageStamp);
    console.log(JSON.stringify({ request: target, attempt: request, amphora: seen }, null, 2));
    console.log("DRY: nothing written. Pass --write.");
    return;
  }
  // Its write capability, minted here (F1 spec §11): the operator running it, for the request's order.
  const { systemTarget } = await import("@/lib/server/identity");
  const confirmationId = values.key ?? randomUUID();
  const out = await confirmCollection((orderId) => systemTarget(orderId, "collection-confirm"), {
    confirmationId,
    requestId: values.request,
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
