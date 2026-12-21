import "server-only";
// The server's side of pickup-point notices (plan 2026-12-20-pickup-point-
// mac-reader.md, rev 2 + Codex round-2 fixes, decision A): discovery, the
// daily run and its assigned items, proposals, approval, and the fenced
// dispatch of one email per entitlement.
//
// Identity (decision A): one Amphora order = one parcel = one `first` and one
// `reminder` entitlement, held forever. A second carrier reference sends the
// order to review, never to a second email.
//
// Dispatch reuses the settlement ledger's shape (lib/settlement/ledger.ts
// `claim` / `dispatch` / fenced records, drizzle/0008): a claim with an owner,
// a lease generation and a lease; ONE transaction that locks the order row
// (the lock the reader's observation takes first) and re-checks everything
// the email depends on before it sets `dispatched_at`; only a returned row
// authorizes the Postmark call; results are recorded under the same fence.
// Postmark has no idempotency key, so a dispatched attempt whose outcome is
// unknown becomes `uncertain`, goes to a person, and is never resent.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "./identity";

// ── Policy ──────────────────────────────────────────────────────────────────

export type PickupPolicy = { autoApprove: boolean; setBy: string; openFrom: Date } | null;

export async function readPolicy(): Promise<PickupPolicy> {
  const { rows } = await readQuery(sql`SELECT auto_approve, set_by, open_from FROM pickup_policy WHERE id = 1`);
  return rows[0]
    ? { autoApprove: rows[0].auto_approve === true, setBy: rows[0].set_by, openFrom: new Date(rows[0].open_from) }
    : null;
}

/** Set by an operator script only. `openFrom` is kept once set: moving it later would re-open or hide parcels. */
export async function setPolicy(cap: WriteCapability, autoApprove: boolean, setBy: string, openFrom: Date): Promise<void> {
  await writeDb(cap).transact([
    sql`INSERT INTO pickup_policy (id, auto_approve, set_by, open_from) VALUES (1, ${autoApprove}, ${setBy}, ${openFrom.toISOString()}::timestamptz)
        ON CONFLICT (id) DO UPDATE SET auto_approve = EXCLUDED.auto_approve, set_by = EXCLUDED.set_by, set_at = now()`,
  ]);
}

/** Where discovery resumes: an hour before the newest Amphora creation time stored, or the go-live boundary. */
export async function discoveryCursor(openFrom: Date): Promise<Date> {
  const { rows } = await readQuery(sql`SELECT max(amphora_created_at) AS newest FROM outbound_orders`);
  const newest = rows[0]?.newest ? new Date(rows[0].newest) : null;
  // Orders are created before they ship: start a week before the boundary so a parcel shipped after it is seen.
  const floor = new Date(openFrom.getTime() - 7 * 86_400_000);
  return newest && newest > floor ? new Date(newest.getTime() - 3_600_000) : floor;
}

// ── Discovery ───────────────────────────────────────────────────────────────

export type DiscoveredOrder = {
  amphoraOrderId: string;
  /** Only an SHP order names one; null = no recipient source, never an email. */
  shopifyOrderId: string | null;
  name: string | null;
  carrier: string | null;
  carrierNumber: string | null;
  carrierUrl: string | null;
  shippedAt: string | null;
  status: string | null;
  createdAt?: string | null;
};

type Stage = "unshipped" | "open" | "closed" | "review";

/**
 * Where an order stands from Amphora's own fields. Shipped means Amphora's
 * shipping stamp (`time_shipping`): orders being packed already carry a
 * tracking link (46 of 1,083 live orders, 20 Dec), so a link is not shipped.
 * Cancelled never ships. Shipped before go-live is never read. Shipped from
 * go-live with no link has nothing to read: a person looks.
 */
export function discoveredStage(o: DiscoveredOrder, openFrom: Date): Stage {
  if (o.status === "CANCELLED") return "closed";
  if (!o.shippedAt) return "unshipped";
  if (Date.parse(o.shippedAt) < openFrom.getTime()) return "closed";
  return o.carrierUrl ? "open" : "review";
}

/**
 * Store every order the first time it is seen, and keep it current. Only an
 * `unshipped` order moves on a later read (to the stage its fields now give);
 * open, closed and review orders are moved by the reader or by a person.
 * A second Amphora carrier number for one order sends it to review.
 */
export async function recordDiscovered(cap: WriteCapability, orders: readonly DiscoveredOrder[], openFrom: Date): Promise<void> {
  if (orders.length === 0) return;
  const statements = orders.flatMap((o) => {
    const initial = discoveredStage(o, openFrom);
    const out = [
      sql`INSERT INTO outbound_orders (amphora_order_id, shopify_order_id, order_name, carrier, carrier_number,
                                       carrier_url, shipped_at, amphora_created_at, amphora_status, stage)
          VALUES (${o.amphoraOrderId}, ${o.shopifyOrderId}, ${o.name}, ${o.carrier}, ${o.carrierNumber},
                  ${o.carrierUrl}, ${o.shippedAt}::timestamptz, ${o.createdAt ?? null}::timestamptz, ${o.status}, ${initial})
          ON CONFLICT (amphora_order_id) DO UPDATE SET
            amphora_created_at = COALESCE(EXCLUDED.amphora_created_at, outbound_orders.amphora_created_at),
            order_name = EXCLUDED.order_name, carrier = EXCLUDED.carrier, carrier_number = EXCLUDED.carrier_number,
            carrier_url = EXCLUDED.carrier_url, shipped_at = EXCLUDED.shipped_at, amphora_status = EXCLUDED.amphora_status,
            stage = CASE WHEN outbound_orders.stage = 'unshipped' THEN EXCLUDED.stage ELSE outbound_orders.stage END,
            updated_at = now()`,
    ];
    if (o.carrierNumber) {
      out.push(
        sql`INSERT INTO outbound_carrier_refs (amphora_order_id, kind, reference)
            VALUES (${o.amphoraOrderId}, 'amphora_carrier_number', ${o.carrierNumber}) ON CONFLICT DO NOTHING`,
        sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
            SELECT ${randomUUID()}, ${o.amphoraOrderId}, 'carrier_reference_changed', 'more than one Amphora carrier number'
             WHERE (SELECT count(*) FROM outbound_carrier_refs
                     WHERE amphora_order_id = ${o.amphoraOrderId} AND kind = 'amphora_carrier_number') > 1
            ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`,
        sql`UPDATE outbound_orders SET stage = 'review', updated_at = now()
             WHERE amphora_order_id = ${o.amphoraOrderId} AND stage = 'open'
               AND (SELECT count(*) FROM outbound_carrier_refs
                     WHERE amphora_order_id = ${o.amphoraOrderId} AND kind = 'amphora_carrier_number') > 1`
      );
    }
    if (initial === "review") {
      out.push(sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
          SELECT ${randomUUID()}, ${o.amphoraOrderId}, 'no_tracking_link', 'Amphora shipped it with no carrier link'
           WHERE (SELECT stage FROM outbound_orders WHERE amphora_order_id = ${o.amphoraOrderId}) = 'review'
          ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`);
    }
    // CTT Portugal is never read unattended: each open CTT parcel is a durable manual case.
    if (o.carrier === "CTT" && initial === "open") {
      out.push(sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
          SELECT ${randomUUID()}, ${o.amphoraOrderId}, 'manual_carrier', 'CTT Portugal: read by a person'
           WHERE (SELECT stage FROM outbound_orders WHERE amphora_order_id = ${o.amphoraOrderId}) = 'open'
          ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`);
    }
    return out;
  });
  await writeDb(cap).transact(statements);
}

/** Orders seen but not shipped yet: re-read by id until they ship (an old order shipped today is still found). */
export async function unshippedOrderIds(): Promise<string[]> {
  const { rows } = await readQuery(
    sql`SELECT amphora_order_id FROM outbound_orders WHERE stage = 'unshipped' ORDER BY first_seen_at`
  );
  return rows.map((r) => r.amphora_order_id);
}

// ── Runs ────────────────────────────────────────────────────────────────────

/** The carriers the Mac reads. Every other carrier is manual or ops-only. */
export const READ_CARRIERS = ["GLS"] as const;

/**
 * Today's run and its items: every open GLS order. Items are added only until
 * the reader starts, so coverage is measured against a fixed set.
 */
export async function ensureRun(cap: WriteCapability, madridDate: string): Promise<void> {
  await writeDb(cap).transact([
    sql`INSERT INTO reader_runs (id, madrid_date) VALUES (${randomUUID()}, ${madridDate}::date)
        ON CONFLICT (madrid_date) DO NOTHING`,
    sql`INSERT INTO reader_run_items (run_id, amphora_order_id, carrier, carrier_url)
        SELECT r.id, o.amphora_order_id, o.carrier, o.carrier_url
          FROM reader_runs r, outbound_orders o
         WHERE r.madrid_date = ${madridDate}::date AND r.started_at IS NULL
           AND o.stage = 'open' AND o.carrier = ANY(string_to_array(${READ_CARRIERS.join(",")}, ',')) AND o.carrier_url IS NOT NULL
        ON CONFLICT (run_id, amphora_order_id) DO NOTHING`,
  ]);
}

export type Coverage = {
  runId: string;
  madridDate: string;
  startedAt: string | null;
  alertedAt: string | null;
  total: number;
  observed: number;
  failed: number;
  pending: number;
} | null;

/** Coverage computed from the items' recorded outcomes, never from the reader's word. */
export async function runCoverage(madridDate: string): Promise<Coverage> {
  const { rows } = await readQuery(sql`
    SELECT r.id, to_char(r.madrid_date, 'YYYY-MM-DD') AS madrid_date, r.started_at, r.coverage_alerted_at,
           count(i.amphora_order_id)::int AS total,
           count(*) FILTER (WHERE i.outcome = 'observed')::int AS observed,
           count(*) FILTER (WHERE i.outcome = 'failed')::int AS failed,
           count(*) FILTER (WHERE i.outcome = 'pending')::int AS pending
      FROM reader_runs r LEFT JOIN reader_run_items i ON i.run_id = r.id
     WHERE r.madrid_date = ${madridDate}::date
     GROUP BY r.id`);
  const r = rows[0];
  if (!r) return null;
  return {
    runId: r.id,
    madridDate: r.madrid_date,
    startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
    alertedAt: r.coverage_alerted_at ? new Date(r.coverage_alerted_at).toISOString() : null,
    total: r.total,
    observed: r.observed,
    failed: r.failed,
    pending: r.pending,
  };
}

/** Mark the run's coverage alert as raised; true only for the first caller. */
export async function markCoverageAlerted(cap: WriteCapability, runId: string): Promise<boolean> {
  const [rows] = await writeDb(cap).transact([
    sql`UPDATE reader_runs SET coverage_alerted_at = now() WHERE id = ${runId} AND coverage_alerted_at IS NULL RETURNING id`,
  ]);
  return rows.length === 1;
}

// ── Proposals ───────────────────────────────────────────────────────────────

export type Purpose = "first" | "reminder";

export type Candidate = {
  orderId: string;
  shopifyOrderId: string;
  orderName: string | null;
  carrierUrl: string;
  evidenceVersion: number;
  reading: { kind: "at_point"; point: any; deadline: string };
  purpose: Purpose;
  sendOn: string;
};

/**
 * What may be proposed today. `first`: an open order whose parcel GLS reports
 * at a shop, deadline not passed, whose first entitlement is not used and has
 * no live version. `reminder`: Madrid date = deadline − 2, the first email
 * accepted on an EARLIER Madrid date, still at the shop, no live reminder.
 */
export async function proposalCandidates(today: string): Promise<Candidate[]> {
  const { rows } = await readQuery(sql`
    WITH waiting AS (
      SELECT o.amphora_order_id, o.shopify_order_id, o.order_name, o.carrier_url,
             s.evidence_version, s.reading, (s.reading->>'deadline')::date AS deadline
        FROM outbound_orders o JOIN parcel_state s USING (amphora_order_id)
       WHERE o.stage = 'open' AND s.reading->>'kind' = 'at_point'
         AND o.shopify_order_id IS NOT NULL
         AND (s.reading->>'deadline')::date >= ${today}::date
    ), firsts AS (
      SELECT w.*, 'first'::text AS purpose, ${today}::date AS send_on FROM waiting w
       WHERE NOT EXISTS (
         SELECT 1 FROM pickup_entitlements e WHERE e.amphora_order_id = w.amphora_order_id AND e.purpose = 'first'
            AND (e.state <> 'open' OR EXISTS (
              SELECT 1 FROM pickup_proposals p WHERE p.entitlement_id = e.id AND p.state NOT IN ('superseded', 'rejected'))))
    ), reminders AS (
      SELECT w.*, 'reminder'::text AS purpose, (w.deadline - 2) AS send_on FROM waiting w
       WHERE (w.deadline - 2) = ${today}::date
         AND EXISTS (
           SELECT 1 FROM pickup_entitlements e JOIN pickup_proposals p ON p.entitlement_id = e.id
            WHERE e.amphora_order_id = w.amphora_order_id AND e.purpose = 'first' AND e.state = 'spent'
              AND p.state = 'accepted'
              AND (p.dispatched_at AT TIME ZONE 'Europe/Madrid')::date < ${today}::date)
         AND NOT EXISTS (
           SELECT 1 FROM pickup_entitlements e WHERE e.amphora_order_id = w.amphora_order_id AND e.purpose = 'reminder'
              AND (e.state <> 'open' OR EXISTS (
                SELECT 1 FROM pickup_proposals p WHERE p.entitlement_id = e.id AND p.state NOT IN ('superseded', 'rejected'))))
    )
    SELECT * FROM firsts UNION ALL SELECT * FROM reminders
     ORDER BY amphora_order_id, purpose`);
  return rows.map((r) => ({
    orderId: r.amphora_order_id,
    shopifyOrderId: r.shopify_order_id,
    orderName: r.order_name,
    carrierUrl: r.carrier_url,
    evidenceVersion: r.evidence_version,
    reading: typeof r.reading === "string" ? JSON.parse(r.reading) : r.reading,
    purpose: r.purpose,
    sendOn: typeof r.send_on === "string" ? r.send_on.slice(0, 10) : new Date(r.send_on).toISOString().slice(0, 10),
  }));
}

export type NewProposal = {
  candidate: Candidate;
  recipient: string;
  locale: "es" | "en";
  content: unknown;
  contentHash: string;
  approvedBy: string | null;
};

/**
 * Insert one version, only if the evidence it was built from is still current,
 * the entitlement is still open, and no other version is live (the partial
 * unique index). Returns the new proposal id, or null when nothing was written.
 */
export async function insertProposal(cap: WriteCapability, p: NewProposal): Promise<string | null> {
  const c = p.candidate;
  const id = randomUUID();
  const [, rows] = await writeDb(cap).transact([
    sql`INSERT INTO pickup_entitlements (id, amphora_order_id, purpose)
        VALUES (${randomUUID()}, ${c.orderId}, ${c.purpose}) ON CONFLICT (amphora_order_id, purpose) DO NOTHING`,
    sql`INSERT INTO pickup_proposals (id, entitlement_id, evidence_version, recipient, locale, content, content_hash,
                                      send_on, state, approved_by, approved_at)
        SELECT ${id}, e.id, ${c.evidenceVersion}, ${p.recipient}, ${p.locale}, ${JSON.stringify(p.content)}::jsonb,
               ${p.contentHash}, ${c.sendOn}::date,
               ${p.approvedBy ? "approved" : "proposed"}, ${p.approvedBy},
               CASE WHEN ${p.approvedBy}::text IS NULL THEN NULL ELSE now() END
          FROM pickup_entitlements e
         WHERE e.amphora_order_id = ${c.orderId} AND e.purpose = ${c.purpose} AND e.state = 'open'
           AND (SELECT evidence_version FROM parcel_state WHERE amphora_order_id = ${c.orderId}) = ${c.evidenceVersion}
           AND (SELECT stage FROM outbound_orders WHERE amphora_order_id = ${c.orderId}) = 'open'
        ON CONFLICT (entitlement_id) WHERE state NOT IN ('superseded', 'rejected') DO NOTHING
        RETURNING id`,
  ]);
  return rows[0]?.id ?? null;
}

/** An operator approves named versions. Only `proposed` ones move; a superseded id stays as it is. */
export async function approveProposals(cap: WriteCapability, ids: readonly string[], who: string): Promise<string[]> {
  if (ids.length === 0) return [];
  const [rows] = await writeDb(cap).transact([
    sql`UPDATE pickup_proposals SET state = 'approved', approved_by = ${who}, approved_at = now(), updated_at = now()
         WHERE id = ANY(string_to_array(${ids.join(",")}, ',')::uuid[]) AND state = 'proposed' RETURNING id`,
  ]);
  return rows.map((r: any) => r.id);
}

// ── Dispatch ────────────────────────────────────────────────────────────────

export type Claimed = {
  id: string;
  orderId: string;
  shopifyOrderId: string;
  purpose: Purpose;
  recipient: string;
  locale: "es" | "en";
  content: any;
  leaseGen: number;
  attemptId: string;
};

const LEASE_SECONDS = 120;

/**
 * Claim the oldest approved version due today, or one whose claim expired
 * before it was dispatched (a crash before the send is safely re-claimed).
 */
export async function claimProposal(cap: WriteCapability, me: string, today: string): Promise<Claimed | null> {
  const attempt = randomUUID();
  const [rows] = await writeDb(cap).transact([
    sql`UPDATE pickup_proposals p
           SET state = 'claimed', owner = ${me}, lease_gen = p.lease_gen + 1,
               lease_until = now() + make_interval(secs => ${LEASE_SECONDS}), attempt_id = ${attempt}, updated_at = now()
         WHERE p.id = (
           SELECT q.id FROM pickup_proposals q
            WHERE (q.state = 'approved' OR (q.state = 'claimed' AND q.lease_until < now() AND q.dispatched_at IS NULL))
              AND q.send_on <= ${today}::date
            ORDER BY q.created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING p.*,
          (SELECT e.amphora_order_id FROM pickup_entitlements e WHERE e.id = p.entitlement_id) AS amphora_order_id,
          (SELECT e.purpose FROM pickup_entitlements e WHERE e.id = p.entitlement_id) AS purpose,
          (SELECT o.shopify_order_id FROM pickup_entitlements e JOIN outbound_orders o USING (amphora_order_id)
            WHERE e.id = p.entitlement_id) AS shopify_order_id`,
  ]);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    orderId: r.amphora_order_id,
    shopifyOrderId: r.shopify_order_id,
    purpose: r.purpose,
    recipient: r.recipient,
    locale: r.locale,
    content: typeof r.content === "string" ? JSON.parse(r.content) : r.content,
    leaseGen: r.lease_gen,
    attemptId: r.attempt_id,
  };
}

/**
 * The only authorization to call Postmark. ONE transaction: lock the order row
 * (the lock every observation takes first), then move claimed → dispatched only
 * if the claim is still ours and alive AND the email is still true: same
 * evidence version, still at the shop, deadline not passed, due today, the
 * entitlement still open, the order still open, the recipient unchanged.
 */
export async function dispatchProposal(
  cap: WriteCapability,
  c: Claimed,
  me: string,
  today: string,
  currentRecipient: string
): Promise<boolean> {
  const [, rows] = await writeDb(cap).transact([
    sql`SELECT amphora_order_id FROM outbound_orders WHERE amphora_order_id = ${c.orderId} FOR UPDATE`,
    sql`UPDATE pickup_proposals p SET state = 'dispatched', dispatched_at = now(), updated_at = now()
          FROM pickup_entitlements e, parcel_state s, outbound_orders o
         WHERE p.id = ${c.id} AND p.owner = ${me} AND p.lease_gen = ${c.leaseGen}
           AND p.state = 'claimed' AND p.lease_until > now() AND p.dispatched_at IS NULL
           AND e.id = p.entitlement_id AND e.state = 'open'
           AND s.amphora_order_id = e.amphora_order_id AND o.amphora_order_id = e.amphora_order_id
           AND o.stage = 'open'
           AND s.evidence_version = p.evidence_version
           AND s.reading->>'kind' = 'at_point'
           AND (s.reading->>'deadline')::date >= ${today}::date
           AND CASE WHEN e.purpose = 'reminder' THEN p.send_on = ${today}::date ELSE p.send_on <= ${today}::date END
           AND p.recipient = ${currentRecipient}
        RETURNING p.id`,
  ]);
  return rows.length === 1;
}

/** The claim can no longer be sent (evidence or recipient moved): this version is superseded, the entitlement kept. */
export async function supersedeClaimed(cap: WriteCapability, c: Claimed, me: string): Promise<void> {
  await writeDb(cap).transact([
    sql`UPDATE pickup_proposals SET state = 'superseded', updated_at = now()
         WHERE id = ${c.id} AND owner = ${me} AND lease_gen = ${c.leaseGen} AND state = 'claimed'`,
  ]);
}

export type SendOutcome =
  | { kind: "accepted"; messageId: string }
  | { kind: "rejected"; errorCode: number; error: string }
  | { kind: "uncertain"; error: string };

/** Record the Postmark outcome under the dispatch fence. A worker whose claim was taken over records nothing. */
export async function recordOutcome(cap: WriteCapability, c: Claimed, me: string, outcome: SendOutcome): Promise<boolean> {
  const fence = sql`id = ${c.id} AND state = 'dispatched' AND owner = ${me} AND lease_gen = ${c.leaseGen}`;
  const entitlementState = outcome.kind === "accepted" ? "spent" : outcome.kind === "rejected" ? "refused" : "uncertain";
  const statements = [
    sql`UPDATE pickup_proposals SET state = ${outcome.kind},
           message_id = ${outcome.kind === "accepted" ? outcome.messageId : null},
           error_code = ${outcome.kind === "rejected" ? outcome.errorCode : null},
           error = ${outcome.kind === "accepted" ? null : outcome.error.slice(0, 500)},
           updated_at = now()
         WHERE ${fence} RETURNING entitlement_id`,
    sql`UPDATE pickup_entitlements SET state = ${entitlementState}, updated_at = now()
         WHERE id = (SELECT entitlement_id FROM pickup_proposals WHERE id = ${c.id}
                      AND state = ${outcome.kind} AND owner = ${me} AND lease_gen = ${c.leaseGen})
           AND state = 'open'`,
  ];
  if (outcome.kind !== "accepted") {
    statements.push(sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        SELECT ${randomUUID()}, ${c.orderId}, ${`notice_${outcome.kind}`}, ${`${c.purpose}: ${outcome.error}`.slice(0, 500)}
         WHERE EXISTS (SELECT 1 FROM pickup_proposals WHERE id = ${c.id} AND state = ${outcome.kind}
                        AND owner = ${me} AND lease_gen = ${c.leaseGen})
        ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`);
  }
  const [rows] = await writeDb(cap).transact(statements);
  return rows.length === 1;
}

/**
 * A dispatched attempt whose worker never recorded an outcome (crash after
 * `dispatched_at`): the email may have gone. It becomes uncertain, its
 * entitlement too, and a person decides. Never resent.
 */
export async function settleAbandonedDispatches(cap: WriteCapability): Promise<number> {
  const [rows] = await writeDb(cap).transact([
    sql`WITH lost AS (
          UPDATE pickup_proposals SET state = 'uncertain', error = 'dispatched, no outcome recorded', updated_at = now()
           WHERE state = 'dispatched' AND lease_until < now() - interval '10 minutes'
          RETURNING id, entitlement_id
        ), ent AS (
          UPDATE pickup_entitlements e SET state = 'uncertain', updated_at = now()
            FROM lost WHERE e.id = lost.entitlement_id AND e.state = 'open'
          RETURNING e.amphora_order_id
        )
        INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        SELECT gen_random_uuid(), ent.amphora_order_id, 'notice_uncertain', 'dispatched, no outcome recorded' FROM ent
        ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING
        RETURNING amphora_order_id`,
  ]);
  return rows.length;
}

// ── Reviews and digest ──────────────────────────────────────────────────────

/** Open orders older than 30 days since shipping: a person looks; age never closes them. */
export async function openAgedReviews(cap: WriteCapability): Promise<void> {
  await writeDb(cap).transact([
    sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        SELECT gen_random_uuid(), amphora_order_id, 'open_over_30_days', 'shipped ' || to_char(shipped_at, 'YYYY-MM-DD')
          FROM outbound_orders WHERE stage = 'open' AND shipped_at < now() - interval '30 days'
        ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`,
  ]);
}

/** A person resolves a review: who, what, on what evidence. A CTT review resolved as collected or returned closes the order. */
export async function resolveReview(
  cap: WriteCapability,
  reviewId: string,
  who: string,
  disposition: "collected" | "returned" | "customer_told" | "no_action" | "reopen",
  evidence: string
): Promise<boolean> {
  const [rows] = await writeDb(cap).transact([
    sql`UPDATE parcel_reviews SET reviewer = ${who}, disposition = ${disposition}, evidence = ${evidence}, resolved_at = now()
         WHERE id = ${reviewId} AND resolved_at IS NULL RETURNING amphora_order_id`,
    sql`UPDATE outbound_orders SET stage = 'closed', updated_at = now()
         WHERE amphora_order_id = (SELECT amphora_order_id FROM parcel_reviews WHERE id = ${reviewId})
           AND ${disposition} IN ('collected', 'returned') AND stage IN ('open', 'review')`,
    // A person checked a review (e.g. the relabel is the same parcel) and puts it back under the reader.
    sql`UPDATE outbound_orders SET stage = 'open', updated_at = now()
         WHERE amphora_order_id = (SELECT amphora_order_id FROM parcel_reviews WHERE id = ${reviewId})
           AND ${disposition} = 'reopen' AND stage = 'review'`,
  ]);
  return rows.length === 1;
}

export type Digest = {
  proposed: any[];
  sentToday: any[];
  uncertainOrRefused: any[];
  openReviews: any[];
  failedItems: any[];
};

export async function readDigest(today: string, runId: string | null): Promise<Digest> {
  const proposals = await readQuery(sql`
    SELECT p.id, p.state, e.purpose, e.amphora_order_id, o.order_name, p.send_on, p.content->>'deadline' AS deadline,
           p.content->'point'->>'name' AS shop, p.dispatched_at
      FROM pickup_proposals p JOIN pickup_entitlements e ON e.id = p.entitlement_id
      JOIN outbound_orders o ON o.amphora_order_id = e.amphora_order_id
     WHERE p.state IN ('proposed', 'approved')
        OR (p.state IN ('accepted', 'rejected', 'uncertain')
            AND (p.updated_at AT TIME ZONE 'Europe/Madrid')::date = ${today}::date)
     ORDER BY o.order_name`);
  const reviews = await readQuery(sql`
    SELECT r.id, r.reason, r.detail, r.opened_at, o.order_name, o.carrier, o.carrier_url
      FROM parcel_reviews r JOIN outbound_orders o USING (amphora_order_id)
     WHERE r.resolved_at IS NULL ORDER BY r.reason, o.order_name`);
  const failed = runId
    ? await readQuery(sql`
        SELECT i.amphora_order_id, o.order_name, i.detail FROM reader_run_items i
          JOIN outbound_orders o USING (amphora_order_id)
         WHERE i.run_id = ${runId} AND i.outcome = 'failed' ORDER BY o.order_name`)
    : { rows: [] };
  const rows = proposals.rows;
  return {
    proposed: rows.filter((r) => r.state === "proposed" || r.state === "approved"),
    sentToday: rows.filter((r) => r.state === "accepted"),
    uncertainOrRefused: rows.filter((r) => r.state === "rejected" || r.state === "uncertain"),
    openReviews: reviews.rows,
    failedItems: failed.rows,
  };
}
