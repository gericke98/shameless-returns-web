import "server-only";
// Everything the pickup reader (Santi's Mac) may write, and nothing else
// (plan 2026-12-20-pickup-point-mac-reader.md §2–3, Codex round 2 #8).
//
// Every statement is bound to a run item the server assigned: the run, the
// order and the carrier link the server issued, still `pending`. A signed
// request for anything else writes nothing. The first statement locks the
// order row, the same lock dispatch takes (lib/server/pickupStore.ts
// `dispatchProposal`), so an observation and a send are serialized: a send
// authorized first is not undone, and a send authorized second sees the
// observation (READ COMMITTED takes a fresh snapshot per statement).
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { pickupReaderWriter, readQuery } from "@/db/drizzle";
import type { ReaderGrant } from "./identity";
import { evidenceHash, newestEventAt, readGls, type GlsObservation } from "@/lib/pickup/glsObservation";

export type WorkItem = { orderId: string; carrier: string; url: string };
export type Work = { runId: string; madridDate: string; items: WorkItem[] } | null;

/** The latest run on or before `madridDate` and its items still pending: a Mac that slept catches up (D-a = B). */
export async function readerWork(grant: ReaderGrant, madridDate: string): Promise<Work> {
  const { rows } = await readQuery(sql`
    SELECT r.id AS run_id, to_char(r.madrid_date, 'YYYY-MM-DD') AS madrid_date,
           i.amphora_order_id, i.carrier, i.carrier_url
      FROM reader_runs r
      LEFT JOIN reader_run_items i ON i.run_id = r.id AND i.outcome = 'pending'
     WHERE r.madrid_date = (SELECT max(madrid_date) FROM reader_runs WHERE madrid_date <= ${madridDate}::date)
     ORDER BY i.amphora_order_id`);
  if (!rows[0]) return null;
  if (rows[0].run_id) {
    await pickupReaderWriter.transact([
      sql`UPDATE reader_runs SET started_at = COALESCE(started_at, now()), reader_id = ${grant.reader}
           WHERE id = ${rows[0].run_id}`,
    ]);
  }
  return {
    runId: rows[0].run_id,
    madridDate: rows[0].madrid_date,
    items: rows
      .filter((r) => r.amphora_order_id)
      .map((r) => ({ orderId: r.amphora_order_id, carrier: r.carrier, url: r.carrier_url })),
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

const assigned = (s: Submission): SQL => sql`EXISTS (
  SELECT 1 FROM reader_run_items i
   WHERE i.run_id = ${s.runId} AND i.amphora_order_id = ${s.orderId}
     AND i.carrier_url = ${s.url} AND i.outcome = 'pending')`;

/**
 * Record one GLS answer for an assigned item. Returns false, having written
 * nothing, when the item is not assigned, not pending, or already recorded.
 */
export async function recordGlsObservation(
  grant: ReaderGrant,
  s: Submission,
  observation: GlsObservation
): Promise<boolean> {
  void grant;
  const id = randomUUID();
  const reading = readGls(observation);
  const hash = evidenceHash(reading);
  const newest = newestEventAt(observation);
  const isAssigned = assigned(s);
  const statements: SQL[] = [
    sql`SELECT o.amphora_order_id FROM outbound_orders o
         WHERE o.amphora_order_id = ${s.orderId} AND ${isAssigned} FOR UPDATE`,
    sql`INSERT INTO parcel_observations (id, amphora_order_id, run_id, carrier, newest_event_at, payload, payload_hash)
        SELECT ${id}, ${s.orderId}, ${s.runId}, 'GLS', ${newest}::timestamptz, ${JSON.stringify(observation)}::jsonb,
               ${evidenceHash(observation)}
         WHERE ${isAssigned}`,
    sql`INSERT INTO outbound_carrier_refs (amphora_order_id, kind, reference)
        SELECT ${s.orderId}, 'gls_expedition', ${String(observation.expeditionCode)}
         WHERE ${isAssigned}
        ON CONFLICT DO NOTHING`,
    // The state moves only on changed evidence, and never back to an older carrier event.
    sql`INSERT INTO parcel_state (amphora_order_id, reading, evidence_hash, evidence_version, newest_event_at, observation_id)
        SELECT ${s.orderId}, ${JSON.stringify(reading)}::jsonb, ${hash}, 1, ${newest}::timestamptz, ${id}
         WHERE ${isAssigned}
        ON CONFLICT (amphora_order_id) DO UPDATE
           SET reading = EXCLUDED.reading, evidence_hash = EXCLUDED.evidence_hash,
               evidence_version = parcel_state.evidence_version + 1,
               newest_event_at = EXCLUDED.newest_event_at, observation_id = EXCLUDED.observation_id, updated_at = now()
         WHERE parcel_state.evidence_hash <> EXCLUDED.evidence_hash
           AND (parcel_state.newest_event_at IS NULL OR EXCLUDED.newest_event_at IS NULL
                OR EXCLUDED.newest_event_at >= parcel_state.newest_event_at)`,
    // Evidence moved: every version not yet dispatched is superseded, approved ones included.
    sql`UPDATE pickup_proposals p SET state = 'superseded', updated_at = now()
          FROM pickup_entitlements e, parcel_state ps
         WHERE p.entitlement_id = e.id AND e.amphora_order_id = ${s.orderId}
           AND ps.amphora_order_id = ${s.orderId}
           AND p.state IN ('proposed', 'approved', 'claimed')
           AND p.evidence_version <> ps.evidence_version
           AND ${isAssigned}`,
    // A second GLS expedition for one order: a person decides, no email (decision A).
    sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        SELECT ${randomUUID()}, ${s.orderId}, 'carrier_reference_changed', 'more than one GLS expedition'
         WHERE ${isAssigned}
           AND (SELECT count(*) FROM outbound_carrier_refs
                 WHERE amphora_order_id = ${s.orderId} AND kind = 'gls_expedition') > 1
        ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`,
    sql`UPDATE outbound_orders SET stage = 'review', updated_at = now()
         WHERE amphora_order_id = ${s.orderId} AND stage = 'open' AND ${isAssigned}
           AND (SELECT count(*) FROM outbound_carrier_refs
                 WHERE amphora_order_id = ${s.orderId} AND kind = 'gls_expedition') > 1`,
    // A carrier report of delivery closes the order: no email after it.
    sql`UPDATE outbound_orders SET stage = 'closed', updated_at = now()
         WHERE amphora_order_id = ${s.orderId} AND stage = 'open' AND ${isAssigned}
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
           WHERE ${isAssigned}
             AND (SELECT shopify_order_id FROM outbound_orders WHERE amphora_order_id = ${s.orderId}) IS NULL
          ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`,
      sql`UPDATE outbound_orders SET stage = 'review', updated_at = now()
           WHERE amphora_order_id = ${s.orderId} AND stage = 'open' AND shopify_order_id IS NULL AND ${isAssigned}`
    );
  }
  if (reading.kind === "unknown") {
    statements.push(sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        SELECT ${randomUUID()}, ${s.orderId}, 'unknown_carrier_state', ${reading.reason}
         WHERE ${isAssigned}
        ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`);
  }
  statements.push(sql`UPDATE reader_run_items SET outcome = 'observed', detail = NULL, updated_at = now()
       WHERE run_id = ${s.runId} AND amphora_order_id = ${s.orderId}
         AND carrier_url = ${s.url} AND outcome = 'pending'
      RETURNING amphora_order_id`);
  const results = await pickupReaderWriter.transact(statements);
  return results[results.length - 1].length === 1;
}

/** The reader could not read an assigned item (timeout, challenge page, shape). Counted against coverage. */
export async function recordReadFailure(grant: ReaderGrant, s: Submission, detail: string): Promise<boolean> {
  void grant;
  const [rows] = await pickupReaderWriter.transact([
    sql`UPDATE reader_run_items SET outcome = 'failed', detail = ${detail.slice(0, 500)}, updated_at = now()
         WHERE run_id = ${s.runId} AND amphora_order_id = ${s.orderId}
           AND carrier_url = ${s.url} AND outcome = 'pending'
        RETURNING amphora_order_id`,
  ]);
  return rows.length === 1;
}
