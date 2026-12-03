import "server-only";
// Change-method R2-5 / C7: a change whose pickup ticket was sent but whose
// date nobody confirmed (`method-change confirm`, R3-3) for 3 days is an ops
// alert, once per change (`method-change-unconfirmed:<id>`). The clock is the
// pickup's OWN recorded outcome — when the ticket was confirmed sent (by its
// sender, or applied from an operator's resolve-effect) — never `updated_at`.
// Run by the lifecycle-recovery cron.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { changeTicketSent } from "./states";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export const UNCONFIRMED_AFTER_DAYS = 3;

export async function alertUnconfirmedChanges(limit = 50): Promise<string[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT mc.id, mc.order_id, mc.submission_id, mc.ticket_id, mc.amphora_order_id,
             to_char(mc.requested_date, 'YYYY-MM-DD') AS requested_date,
             COALESCE(p.applied_at, p.outcome_at) AS sent_at
        FROM method_changes mc
        JOIN shipment_effects p ON p.method_change_id = mc.id AND p.kind = 'amphora_pickup'
                               AND p.command_key = 'pickup:' || mc.id::text -- keys.ts pickupKey
                               AND (p.state = 'confirmed' OR (p.state = 'resolved' AND p.resolution = 'confirmed'))
       WHERE ${changeTicketSent(sql`mc`)}
         AND COALESCE(p.applied_at, p.outcome_at) < now() - make_interval(days => ${UNCONFIRMED_AFTER_DAYS})
         AND NOT EXISTS (SELECT 1 FROM ops_alerts a WHERE a.dedupe_key = 'method-change-unconfirmed:' || mc.id::text)
       ORDER BY sent_at, mc.id
       LIMIT ${limit}`)
  );
  const alerted: string[] = [];
  for (const r of rows) {
    const id = String(r.id);
    const inserted = await enqueueOpsAlert({
      dedupeKey: `method-change-unconfirmed:${id}`,
      subject: `[returns] COLLECTION DATE NOT CONFIRMED — order ${r.order_id}`,
      body: [
        `A self-shipped return was changed to an Amphora collection and the pickup ticket`,
        `was sent ${UNCONFIRMED_AFTER_DAYS}+ days ago, but nobody has confirmed the date from Amphora's reply.`,
        `The customer was told we are arranging it; they have NOT been told a date.`,
        ``,
        `Order:          ${r.order_id}`,
        `Submission:     ${r.submission_id}`,
        `Change:         ${id}`,
        `Amphora order:  ${r.amphora_order_id}`,
        `Ticket:         ${r.ticket_id}`,
        `Requested date: ${r.requested_date}`,
        ``,
        `Read the ticket (scripts/amphora-tickets.ts). When Amphora has confirmed a date:`,
        `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/method-change.ts confirm \\`,
        `    --change ${id} --date YYYY-MM-DD --ticket "${r.ticket_id}" --ticket-message "<reply date stamp>" --by <name> --write`,
        `Otherwise chase Amphora on the ticket.`,
      ].join("\n"),
    });
    if (inserted) alerted.push(id);
  }
  return alerted;
}
