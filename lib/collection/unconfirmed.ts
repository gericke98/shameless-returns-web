import "server-only";
// cm-plan N1 (chase, replacing the change-only `method-change-unconfirmed`): a
// parcel whose collection was ASKED on Amphora's ticket but whose date nobody
// confirmed (`confirmCollection`) for 3 days is an ops alert, once per parcel
// (`collection-unconfirmed:<registration id>`). The clock is the ask's OWN
// recorded outcome (`asked_at`, written with the request's `asked` by the
// ask's confirmation or an operator's applied resolve-effect) — never
// `updated_at`. Only a request whose target is still current is chased.
// Run by the lifecycle-recovery cron.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { collectionTargetCurrent } from "./predicates";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export const UNCONFIRMED_AFTER_DAYS = 3;

export async function alertUnconfirmedCollections(limit = 50): Promise<string[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT c.id, c.registration_id, c.order_id, c.owner, c.method_change_id, c.ticket_id, c.amphora_order_id,
             c.amphora_return_id, to_char(c.requested_date, 'YYYY-MM-DD') AS requested_date, c.asked_at
        FROM collection_requests c
       WHERE c.state = 'asked'
         AND c.asked_at < now() - make_interval(days => ${UNCONFIRMED_AFTER_DAYS})
         AND ${collectionTargetCurrent(sql`c`)}
         AND NOT EXISTS (SELECT 1 FROM ops_alerts a WHERE a.dedupe_key = 'collection-unconfirmed:' || c.registration_id::text)
       ORDER BY c.asked_at, c.id
       LIMIT ${limit}`)
  );
  const alerted: string[] = [];
  for (const r of rows) {
    const registrationId = String(r.registration_id);
    const inserted = await enqueueOpsAlert({
      dedupeKey: `collection-unconfirmed:${registrationId}`,
      subject: `[returns] COLLECTION DATE NOT CONFIRMED — order ${r.order_id}`,
      body: [
        `Amphora was asked for a return's collection date on its ticket ${UNCONFIRMED_AFTER_DAYS}+ days ago,`,
        `but nobody has confirmed the date from Amphora's reply. The customer has NOT been told a date.`,
        ``,
        `Order:          ${r.order_id}`,
        `Parcel:         ${registrationId} (registration)`,
        `Request:        ${r.id} (${r.owner}${r.method_change_id ? `, method change ${r.method_change_id}` : ""})`,
        `Amphora order:  ${r.amphora_order_id}`,
        `Amphora return: ${r.amphora_return_id}`,
        `Ticket:         ${r.ticket_id}`,
        ...(r.requested_date ? [`Requested date: ${r.requested_date}`] : []),
        ``,
        `Read the ticket (scripts/amphora-tickets.ts). When Amphora has confirmed a date:`,
        `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/collection.ts confirm \\`,
        `    --request ${r.id} --date YYYY-MM-DD --ticket "${r.ticket_id}" --ticket-message "<reply date stamp>" --by <name> --write`,
        `Otherwise chase Amphora on the ticket.`,
      ].join("\n"),
    });
    if (inserted) alerted.push(registrationId);
  }
  return alerted;
}
