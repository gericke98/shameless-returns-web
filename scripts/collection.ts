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
 * A key the gateway fenced (POST …/confirmations/{id}/fence, cm-plan G2) is
 * refused here too (`fenced`): the same claim, in the same transaction.
 * Without --write it only reads and says what it would do.
 *
 * The cutover (cm-plan N1 R2-4 / R3-b, lib/collection/cutover.ts): AMPHORA
 * parcels registered before collection requests get their one request (and
 * its ask); none is emailed "scheduled".
 *
 *   … scripts/collection.ts census --out <file.json>
 *       read-only: lists every live AMPHORA parcel past approve and not
 *       received with no request, its order id read back from Amphora, its
 *       existing collection notice and a disposition (plan | skip + reason).
 *       Review it; delete any entry ops do not approve.
 *   … scripts/collection.ts apply --census <file.json> --approved-by <name> [--write] [--record <applied.json>]
 *       plans each approved `plan` entry under the parcel's locks, re-checking
 *       its target and that it is still collectible; a rerun changes nothing.
 *       F4 cutover B6 (D5-A): it starts NOTHING. Each planned request, ask
 *       (undispatched) and notice is read back by id and written to --record
 *       for the cutover record; the asks are dispatched after resume by
 *       lifecycle recovery, never by this script.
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
      out: { type: "string" },
      census: { type: "string" },
      record: { type: "string" },
      "approved-by": { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  if (positionals[0] === "census" || positionals[0] === "apply") return cutover(positionals[0], values);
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

async function cutover(verb: "census" | "apply", values: Record<string, string | boolean | undefined>) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { collectionCensus, applyCollectionCutover, noticeDisposition } = await import("@/lib/collection/cutover");
  if (verb === "census") {
    if (typeof values.out !== "string") throw new Error("census --out <file.json> is required");
    const { getAmphoraReturnsByIds } = await import("@/lib/server/amphora");
    const { Budget } = await import("@/lib/budget");
    const { LISTING_BUDGET_MS } = await import("@/lib/server/amphoraListing");
    // Each batch is one complete read (every page) within the CLI listing
    // budget; a failed read throws its typed failure and no census is written.
    const census = await collectionCensus((ids) =>
      getAmphoraReturnsByIds(ids, { caller: "collection-census", budget: Budget.of(LISTING_BUDGET_MS) })
    );
    writeFileSync(values.out, JSON.stringify(census, null, 2));
    for (const e of census) {
      console.log(`${e.disposition.padEnd(4)} order ${e.orderId} parcel ${e.registrationId} ${e.amphoraReturnId} / ${e.amphoraOrderId ?? "?"} (Amphora: ${e.amphoraStatus ?? "no read-back"})` +
        `${e.reason ? ` — ${e.reason}` : ""}\n      notice: ${noticeDisposition(e.notice)}${e.noticeWarning ? `\n      WARNING: ${e.noticeWarning}` : ""}`);
    }
    console.log(`${census.length} parcel(s); ${census.filter((e) => e.disposition === "plan").length} to plan. Written to ${values.out}. Review it, then apply.`);
    return;
  }
  if (typeof values.census !== "string") throw new Error("apply --census <file.json> is required");
  if (typeof values["approved-by"] !== "string" || !values["approved-by"].trim()) throw new Error("apply --approved-by <name> is required: who approved the census");
  const approved = JSON.parse(readFileSync(values.census, "utf8"));
  if (!Array.isArray(approved)) throw new Error(`${values.census} is not a census (an array of entries)`);
  if (!values.write) {
    for (const e of approved) console.log(`${e.disposition === "plan" ? "would plan" : "would skip"} parcel ${e.registrationId} (order ${e.orderId})`);
    console.log("DRY: nothing written. Pass --write.");
    return;
  }
  // Its write capability, minted here (F1 spec §11): the operator applying the approved census, per order.
  // D5-A: apply PLANS durable work and starts nothing; the asks run after resume, by lifecycle recovery.
  const { systemTarget } = await import("@/lib/server/identity");
  const { verifyCollectionApply } = await import("@/lib/collection/cutover");
  const actor = `collection-cutover:${values["approved-by"]}`;
  const out = await applyCollectionCutover((orderId) => systemTarget(orderId, actor), approved);
  const checks = await verifyCollectionApply(out);
  console.log(JSON.stringify({ outcomes: out, checks }, null, 2));
  if (typeof values.record === "string") writeFileSync(values.record, JSON.stringify({ outcomes: out, checks }, null, 2));
  if (out.some((o) => o.outcome === "refused") || checks.some((c) => !c.ok)) process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
