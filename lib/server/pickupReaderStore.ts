import "server-only";
// Everything the pickup reader (Santi's Mac) may write, and nothing else
// (plan 2026-12-20-pickup-point-mac-reader.md §2–3, Codex round 2 #8, Codex
// code review B1/B3/B4/B6/M3).
//
// Every write is bound to ONE run item the server assigned to THIS reader: the
// run (whose reader is the grant's), the order, the carrier link the server
// issued, still `pending`. Both writers lock that item row first, so an
// observation and a failure for one item are serialized and the item is
// consumed exactly once; every derived write is conditional on the same
// predicate, which cannot change under the lock. An observation then locks the
// order row, the lock dispatch takes (lib/server/pickupStore.ts
// `dispatchProposal`), so a send and an observation are serialized too.
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { pickupReaderWriter, readQuery } from "@/db/drizzle";
import type { ReaderGrant } from "./identity";
import { evidenceHash, newestEventAt, readGls, type GlsObservation } from "@/lib/pickup/glsObservation";
import type { ReadFailure } from "@/lib/pickup/readerProtocol";
import { supersedeUnlessOpen } from "./pickupSql";
import { supersedable } from "@/lib/pickup/proposalStates";
import { latestRunOnOrBefore, pendingItem } from "@/lib/pickup/selections";

export type WorkItem = { orderId: string; carrier: string; url: string };
export type Work = { runId: string; madridDate: string; items: WorkItem[] } | null;

/**
 * The latest run on or before `madridDate` and its items still pending: a Mac
 * that slept catches up (D-a = B). The run is started (and bound to this
 * reader) BEFORE its items are read, so the items it returns are the frozen
 * set; a run already bound to another reader gives nothing.
 */
export async function readerWork(grant: ReaderGrant, madridDate: string): Promise<Work> {
  const [started] = await pickupReaderWriter.transact([
    sql`UPDATE reader_runs SET started_at = COALESCE(started_at, now()), reader_id = COALESCE(reader_id, ${grant.reader})
         WHERE madrid_date = ${latestRunOnOrBefore(sql`${madridDate}::date`)}
           AND (reader_id IS NULL OR reader_id = ${grant.reader})
        RETURNING id, to_char(madrid_date, 'YYYY-MM-DD') AS madrid_date`,
  ]);
  const run = started[0];
  if (!run) return null;
  const { rows } = await readQuery(sql`
    SELECT amphora_order_id, carrier, carrier_url FROM reader_run_items
     WHERE run_id = ${run.id} AND ${pendingItem()} ORDER BY amphora_order_id`);
  return {
    runId: run.id,
    madridDate: run.madrid_date,
    items: rows.map((r) => ({ orderId: r.amphora_order_id, carrier: r.carrier, url: r.carrier_url })),
  };
}

/** True when `nonce` was never seen; records it in the same statement. */
export async function claimNonce(nonce: string): Promise<boolean> {
  const [rows] = await pickupReaderWriter.transact([
    sql`INSERT INTO reader_nonces (nonce) VALUES (${nonce}) ON CONFLICT (nonce) DO NOTHING RETURNING nonce`,
  ]);
  return rows.length === 1;
}

export type Submission = { runId: string; orderId: string; url: string };

/** The item, assigned to this reader, still pending. */
const assigned = (grant: ReaderGrant, s: Submission): SQL => sql`EXISTS (
  SELECT 1 FROM reader_run_items i JOIN reader_runs r ON r.id = i.run_id
   WHERE i.run_id = ${s.runId} AND i.amphora_order_id = ${s.orderId}
     AND i.carrier_url = ${s.url} AND i.outcome = 'pending' AND r.reader_id = ${grant.reader})`;

const lockItem = (grant: ReaderGrant, s: Submission): SQL => sql`
  SELECT i.amphora_order_id FROM reader_run_items i JOIN reader_runs r ON r.id = i.run_id
   WHERE i.run_id = ${s.runId} AND i.amphora_order_id = ${s.orderId}
     AND i.carrier_url = ${s.url} AND i.outcome = 'pending' AND r.reader_id = ${grant.reader}
     FOR UPDATE OF i`;

/**
 * Record one GLS answer for an assigned item. `reference` is the carrier number
 * the reader asked GLS about; it must be the order's Amphora carrier number and
 * the number in the assigned link, or nothing is written (B3). Returns false,
 * having written nothing, when the item is not assigned to this reader, not
 * pending, already recorded, or the answer is not for this parcel.
 */
export async function recordGlsObservation(
  grant: ReaderGrant,
  s: Submission,
  reference: string,
  observation: GlsObservation
): Promise<boolean> {
  const id = randomUUID();
  const reading = readGls(observation);
  const hash = evidenceHash(reading);
  const newest = newestEventAt(observation);
  const bound = sql`(${assigned(grant, s)} AND EXISTS (
    SELECT 1 FROM outbound_orders o
     WHERE o.amphora_order_id = ${s.orderId} AND o.carrier_number = ${reference}
       AND o.carrier_url = ${s.url} AND position(${`/e/${reference}/`} in ${s.url}) > 0))`;
  const runDate = sql`(SELECT madrid_date FROM reader_runs WHERE id = ${s.runId})`;
  const statements: SQL[] = [
    lockItem(grant, s),
    sql`SELECT o.amphora_order_id FROM outbound_orders o WHERE o.amphora_order_id = ${s.orderId} AND ${bound} FOR UPDATE`,
    sql`INSERT INTO parcel_observations (id, amphora_order_id, run_id, carrier, newest_event_at, payload, payload_hash)
        SELECT ${id}, ${s.orderId}, ${s.runId}, 'GLS', ${newest}::timestamptz, ${JSON.stringify(observation)}::jsonb,
               ${evidenceHash(observation)}
         WHERE ${bound}`,
    sql`INSERT INTO outbound_carrier_refs (amphora_order_id, kind, reference)
        SELECT ${s.orderId}, 'gls_expedition', ${String(observation.expeditionCode)}
         WHERE ${bound}
        ON CONFLICT DO NOTHING`,
    // Applied only if it is not older than what is known (M3): the newest event
    // time only moves forward, and an answer with no events never replaces one
    // that had them. A stale answer stays in parcel_observations, unapplied, and
    // does not count as today's read. The evidence version moves only when what
    // an email could say changed.
    sql`INSERT INTO parcel_state (amphora_order_id, reading, evidence_hash, evidence_version, newest_event_at,
                                  observed_on, observation_id)
        SELECT ${s.orderId}, ${JSON.stringify(reading)}::jsonb, ${hash}, 1, ${newest}::timestamptz, ${runDate}, ${id}
         WHERE ${bound}
        ON CONFLICT (amphora_order_id) DO UPDATE
           SET reading = EXCLUDED.reading, evidence_hash = EXCLUDED.evidence_hash,
               evidence_version = parcel_state.evidence_version
                 + CASE WHEN parcel_state.evidence_hash <> EXCLUDED.evidence_hash THEN 1 ELSE 0 END,
               newest_event_at = EXCLUDED.newest_event_at, observed_on = EXCLUDED.observed_on,
               observation_id = EXCLUDED.observation_id, updated_at = now()
         WHERE parcel_state.newest_event_at IS NULL
            OR (EXCLUDED.newest_event_at IS NOT NULL AND EXCLUDED.newest_event_at >= parcel_state.newest_event_at)`,
    // Evidence moved: every version not yet dispatched is superseded, approved ones included.
    sql`UPDATE pickup_proposals p SET state = 'superseded', updated_at = now()
          FROM pickup_entitlements e, parcel_state ps
         WHERE p.entitlement_id = e.id AND e.amphora_order_id = ${s.orderId}
           AND ps.amphora_order_id = ${s.orderId}
           AND ${supersedable(sql`p`)} AND p.dispatched_at IS NULL
           AND p.evidence_version <> ps.evidence_version
           AND ${bound}`,
    // A second GLS expedition for one order: a person decides, no email (decision A).
    sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        SELECT ${randomUUID()}, ${s.orderId}, 'carrier_reference_changed', 'more than one GLS expedition'
         WHERE ${bound}
           AND (SELECT count(*) FROM outbound_carrier_refs
                 WHERE amphora_order_id = ${s.orderId} AND kind = 'gls_expedition') > 1
        ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`,
    sql`UPDATE outbound_orders SET stage = 'review', updated_at = now()
         WHERE amphora_order_id = ${s.orderId} AND stage = 'open' AND ${bound}
           AND (SELECT count(*) FROM outbound_carrier_refs
                 WHERE amphora_order_id = ${s.orderId} AND kind = 'gls_expedition') > 1`,
    // A carrier report of delivery closes the order: no email after it.
    sql`UPDATE outbound_orders SET stage = 'closed', updated_at = now()
         WHERE amphora_order_id = ${s.orderId} AND stage = 'open' AND ${bound}
           AND (SELECT reading->>'kind' FROM parcel_state WHERE amphora_order_id = ${s.orderId})
               = 'carrier_reported_delivered'`,
  ];
  // Waiting at a point, but the order names no Shopify order (our own API
  // replacement orders, Amphora exchanges): no recipient source, so a person
  // tells the customer; it is never emailed.
  if (reading.kind === "at_point") {
    statements.push(
      sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
          SELECT ${randomUUID()}, ${s.orderId}, 'no_recipient_source', 'waiting at a pickup point; the order names no Shopify order'
           WHERE ${bound}
             AND (SELECT shopify_order_id FROM outbound_orders WHERE amphora_order_id = ${s.orderId}) IS NULL
          ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`,
      sql`UPDATE outbound_orders SET stage = 'review', updated_at = now()
           WHERE amphora_order_id = ${s.orderId} AND stage = 'open' AND shopify_order_id IS NULL AND ${bound}`
    );
  }
  if (reading.kind === "unknown") {
    statements.push(sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        SELECT ${randomUUID()}, ${s.orderId}, 'unknown_carrier_state', ${reading.reason}
         WHERE ${bound}
        ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`);
  }
  statements.push(
    sql`${supersedeUnlessOpen(s.orderId)} AND ${bound}`,
    sql`UPDATE reader_run_items SET outcome = 'observed', detail = NULL, updated_at = now()
         WHERE run_id = ${s.runId} AND amphora_order_id = ${s.orderId} AND ${bound}
        RETURNING amphora_order_id`
  );
  const results = await pickupReaderWriter.transact(statements);
  return results[results.length - 1].length === 1;
}

/** The reader could not read an assigned item: a fixed failure code, never page text. Counted against coverage. */
export async function recordReadFailure(grant: ReaderGrant, s: Submission, detail: ReadFailure): Promise<boolean> {
  const results = await pickupReaderWriter.transact([
    lockItem(grant, s),
    sql`UPDATE reader_run_items SET outcome = 'failed', detail = ${detail}, updated_at = now()
         WHERE run_id = ${s.runId} AND amphora_order_id = ${s.orderId} AND ${assigned(grant, s)}
        RETURNING amphora_order_id`,
  ]);
  return results[1].length === 1;
}
