import "server-only";
// P1-2: a replacement order whose claim an unreleased Amphora stock hold has
// blocked for more than 6 hours (the hold's release was decided — its
// `release_requested_at` — and it is still not `released`). A release reads
// CANCELLED within minutes (live check L2), so this is a human's: one alert
// per operation, ever (dedupe key = the op id). Run by settlement recovery.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";
import { stockHoldCommands } from "./commands";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export const BLOCKED_AFTER_HOURS = 6;

export async function alertExchangesBlockedByHolds(): Promise<string[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT o.id AS op_id, o.submission_id, s.order_id,
             json_agg(json_build_object('id', h.id, 'state', h.state, 'amphora', h.amphora_order_id,
                                        'release', (SELECT r.state FROM shipment_effects r
                                                     WHERE r.stock_hold_id = h.id AND r.kind = 'amphora_reserve_release'))
                      ORDER BY h.id) AS holds
        FROM settlement_operations o
        JOIN return_submissions s ON s.id = o.submission_id
        JOIN amphora_stock_holds h ON h.submission_id = o.submission_id
       WHERE o.kind = 'exchange_order' AND o.state IN ('pending', 'rejected')
         AND h.state <> 'released'
         AND h.release_requested_at < now() - make_interval(hours => ${BLOCKED_AFTER_HOURS})
       GROUP BY o.id, o.submission_id, s.order_id`)
  );
  const alerts = rows.map((r) => {
    const holds: Array<{ id: string; state: string; amphora: string | null; release: string | null }> =
      typeof r.holds === "string" ? JSON.parse(r.holds) : r.holds;
    return {
      dedupeKey: `exchange-blocked-by-stock-hold:${r.op_id}`,
      subject: `[returns] REPLACEMENT ORDER BLOCKED BY AN AMPHORA HOLD — order ${r.order_id}`,
      body: [
        `The replacement order (settlement operation ${r.op_id}, submission ${r.submission_id}) has waited over`,
        `${BLOCKED_AFTER_HOURS} hours for its Amphora stock hold(s) to be released; it is created only once each reads CANCELLED.`,
        ``,
        ...holds.flatMap((h) => [
          `Hold ${h.id}: ${h.state}, Amphora order ${h.amphora ?? "unknown"}, release effect ${h.release ?? "none"}`,
          ...stockHoldCommands(h.id),
        ]),
        ``,
        `A release effect that is unknown or rejected is decided with scripts/resolve-effect.ts; a settlement hold`,
        `(stock-hold-release-refused) with scripts/resolve-hold.ts --release once the hold is resolved.`,
      ].join("\n"),
    };
  });
  await enqueueOpsAlerts(alerts);
  return rows.map((r) => String(r.op_id));
}
