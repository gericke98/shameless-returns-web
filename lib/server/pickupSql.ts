import "server-only";
// SQL shared by the pickup store and the reader store (plan 2026-12-20-pickup-
// point-mac-reader.md). Fragments only: each caller runs them in its own
// transaction, under its own capability or writer.
import { sql, type SQL } from "drizzle-orm";
import { supersedable } from "@/lib/pickup/proposalStates";

/**
 * Undispatched versions of an order that is no longer open lose their approval
 * (Codex code review B6): review, closed or cancelled orders keep nothing a
 * later reopen could send.
 */
export const supersedeUnlessOpen = (orderId: string): SQL => sql`
  UPDATE pickup_proposals p SET state = 'superseded', updated_at = now()
    FROM pickup_entitlements e, outbound_orders o
   WHERE p.entitlement_id = e.id AND e.amphora_order_id = ${orderId} AND o.amphora_order_id = ${orderId}
     AND o.stage <> 'open' AND ${supersedable(sql`p`)} AND p.dispatched_at IS NULL`;
