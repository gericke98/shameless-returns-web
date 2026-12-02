// The database half of short-receipt detection. Decisions live in
// lib/receiptShortfall.ts and actions/receiptShortfallSweep.ts; this file only
// records, resolves and advances rows.
//
// NOT a "use server" module, for the same reason as db/lookupAttempts.ts.
import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import db, { writeDb } from "./drizzle";
import { receiptShortfalls } from "./schema";
import type { SystemTarget } from "@/lib/server/identity";

export type ShortfallRow = typeof receiptShortfalls.$inferSelect;

/** The ops_alerts dedupe key for one stage of one opening of a case. Must
 *  match `STAGE_KEY_SQL` below character for character. */
export function shortfallAlertKey(
  row: Pick<ShortfallRow, "id" | "reopenCount">,
  stage: 1 | 2
): string {
  return `shortfall:${row.id}:open${row.reopenCount}:stage${stage}`;
}

const STAGE_KEY_SQL = (stage: 1 | 2) =>
  sql.raw(
    `'shortfall:' || receipt_shortfalls.id || ':open' || receipt_shortfalls.reopen_count || ':stage${stage}'`
  );

/**
 * Record a shortfall seen now, for ONE parcel (registration) and SKU — F4-4a
 * [F8]: the case is the parcel's, never the order's. One statement, so
 * concurrent runs cannot double-open: a new (registration, SKU) inserts; an
 * open one bumps `last_seen_at` and the counts; a RESOLVED one reopens —
 * stage 0, anchor cleared, `reopen_count` + 1 — so a fresh alert and a fresh
 * 7-day clock start.
 */
export async function recordShortfall(job: SystemTarget, shortfall: {
  registrationId: string;
  amphoraReturnId: string;
  orderId: string;
  sku: string;
  shopifyReturnIds: string[];
  declaredQty: number;
  receivedQty: number;
}): Promise<void> {
  await writeDb(job).execute(sql`
    INSERT INTO receipt_shortfalls (registration_id, amphora_return_id, order_id, sku, shopify_return_ids, declared_qty, received_qty)
    VALUES (${shortfall.registrationId}, ${shortfall.amphoraReturnId}, ${shortfall.orderId}, ${shortfall.sku},
            ${JSON.stringify(shortfall.shopifyReturnIds)}::jsonb, ${shortfall.declaredQty}, ${shortfall.receivedQty})
    ON CONFLICT (registration_id, sku) WHERE registration_id IS NOT NULL DO UPDATE SET
      shopify_return_ids = excluded.shopify_return_ids,
      declared_qty = excluded.declared_qty,
      received_qty = excluded.received_qty,
      last_seen_at = now(),
      reopen_count = CASE WHEN receipt_shortfalls.resolved_at IS NOT NULL THEN receipt_shortfalls.reopen_count + 1
                          ELSE receipt_shortfalls.reopen_count END,
      alert_stage = CASE WHEN receipt_shortfalls.resolved_at IS NOT NULL THEN 0 ELSE receipt_shortfalls.alert_stage END,
      first_alert_accepted_at = CASE WHEN receipt_shortfalls.resolved_at IS NOT NULL THEN NULL
                                     ELSE receipt_shortfalls.first_alert_accepted_at END,
      resolved_at = NULL`);
}

/**
 * Resolve a parcel's open cases on a POSITIVE observation: every SKU not in
 * `stillShortSkus` is covered now (or has no unreserved demand left — all its
 * lines settled). Scoped by registration; resolve-by-order no longer exists,
 * and a CLOSED/CANCELED Shopify return alone never resolves a case.
 */
export async function resolveShortfallsForRegistration(
  job: SystemTarget,
  registrationId: string,
  stillShortSkus: string[]
): Promise<number> {
  const t = receiptShortfalls;
  const rows = await writeDb(job)
    .update(t)
    .set({ resolvedAt: sql`now()` })
    .where(
      and(
        eq(t.registrationId, registrationId),
        isNull(t.resolvedAt),
        stillShortSkus.length ? notInArray(t.sku, stillShortSkus) : undefined
      )
    )
    .returning({ id: t.id });
  return rows.length;
}

export async function listOpenShortfalls(): Promise<ShortfallRow[]> {
  return db.select().from(receiptShortfalls).where(isNull(receiptShortfalls.resolvedAt));
}

/**
 * Advance open rows whose alert for the current stage Postmark has ACCEPTED,
 * reading the outbox row by its explicit dedupe key. The stage-1 anchor is the
 * outbox row's own `accepted_at`, written once (only while it is NULL), so a
 * failed or retried attempt can never move the 7-day clock.
 */
export async function advanceShortfallStages(job: SystemTarget): Promise<void> {
  await writeDb(job).execute(sql`
    UPDATE receipt_shortfalls
       SET alert_stage = 1, first_alert_accepted_at = ops_alerts.accepted_at
      FROM ops_alerts
     WHERE ops_alerts.dedupe_key = ${STAGE_KEY_SQL(1)}
       AND ops_alerts.accepted_at IS NOT NULL
       AND receipt_shortfalls.alert_stage = 0
       AND receipt_shortfalls.first_alert_accepted_at IS NULL
       AND receipt_shortfalls.resolved_at IS NULL
  `);
  await writeDb(job).execute(sql`
    UPDATE receipt_shortfalls
       SET alert_stage = 2
      FROM ops_alerts
     WHERE ops_alerts.dedupe_key = ${STAGE_KEY_SQL(2)}
       AND ops_alerts.accepted_at IS NOT NULL
       AND receipt_shortfalls.alert_stage = 1
       AND receipt_shortfalls.resolved_at IS NULL
  `);
}
