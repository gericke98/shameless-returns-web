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
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "./identity";
import { supersedeUnlessOpen } from "./pickupSql";
import * as PS from "@/lib/pickup/proposalStates";
import { GLS_LINK_PATTERN, parseGlsLink } from "@/lib/pickup/readerProtocol";

// ── Policy ──────────────────────────────────────────────────────────────────

/** The go-live boundary (set once) and the standing approval in force, if any. */
export type StandingApproval = { id: string; grantedBy: string; grantedAt: Date };
export type PickupPolicy = { setBy: string; openFrom: Date; standingApproval: StandingApproval | null } | null;

export async function readPolicy(): Promise<PickupPolicy> {
  const { rows } = await readQuery(sql`
    SELECT p.set_by, p.open_from, sa.id AS sa_id, sa.granted_by, sa.granted_at
      FROM pickup_policy p LEFT JOIN pickup_standing_approvals sa ON sa.revoked_at IS NULL
     WHERE p.id = 1`);
  const r = rows[0];
  if (!r) return null;
  return {
    setBy: r.set_by,
    openFrom: new Date(r.open_from),
    standingApproval: r.sa_id ? { id: r.sa_id, grantedBy: r.granted_by, grantedAt: new Date(r.granted_at) } : null,
  };
}

/**
 * Santi's standing approval (21 Dec 2026): a new decision with its own id,
 * recorded only once the go-live policy exists and while none is in force.
 * Returns the id in force afterwards (the new one, or the one already in
 * force), or null when there is no policy.
 */
export async function grantStandingApproval(cap: WriteCapability, who: string): Promise<string | null> {
  const [, rows] = await writeDb(cap).transact([
    sql`INSERT INTO pickup_standing_approvals (id, granted_by)
        SELECT ${randomUUID()}, ${who} WHERE EXISTS (SELECT 1 FROM pickup_policy WHERE id = 1)
        ON CONFLICT ((true)) WHERE revoked_at IS NULL DO NOTHING`,
    sql`SELECT id FROM pickup_standing_approvals WHERE revoked_at IS NULL`,
  ]);
  return rows[0]?.id ?? null;
}

/** Revoke the standing approval in force (prospective). Returns the revoked id, or null if none was in force. */
export async function revokeStandingApproval(cap: WriteCapability, who: string): Promise<string | null> {
  const [rows] = await writeDb(cap).transact([
    sql`UPDATE pickup_standing_approvals SET revoked_by = ${who}, revoked_at = now()
         WHERE revoked_at IS NULL RETURNING id`,
  ]);
  return rows[0]?.id ?? null;
}

/** Set once by an operator script. `openFrom` is never moved: moving it would re-open or hide parcels. */
export async function setPolicy(cap: WriteCapability, setBy: string, openFrom: Date): Promise<void> {
  await writeDb(cap).transact([
    sql`INSERT INTO pickup_policy (id, set_by, open_from) VALUES (1, ${setBy}, ${openFrom.toISOString()}::timestamptz)
        ON CONFLICT (id) DO NOTHING`,
  ]);
}

/** How far before go-live the first listing starts: orders created up to 90 days earlier and still unshipped are stored. */
export const INITIAL_LOOKBACK_DAYS = 90;
/** Re-listing overlap behind the newest creation time stored (upserts make re-reading harmless). */
export const CURSOR_OVERLAP_HOURS = 24;

/**
 * Where discovery resumes. Amphora's listing filters only by `created_after`
 * (company-api.yaml getOrders), so the first read reaches back
 * INITIAL_LOOKBACK_DAYS before go-live; an older order shipped after go-live
 * is not seen (stated to Santi as the residual gap). Later reads overlap a day.
 *
 * The cursor is the newest `amphora_created_at` stored, and only a COMPLETE
 * discovery read writes that column (`recordDiscovered`); the by-id reread
 * (`refreshOrders`) can neither insert an order nor touch it (plan
 * 2026-12-23-f4-pickup-integration.md appendix A), so a reread after a failed
 * discovery can never move the cursor past orders discovery has not seen.
 */
export async function discoveryCursor(openFrom: Date): Promise<Date> {
  const { rows } = await readQuery(sql`SELECT max(amphora_created_at) AS newest FROM outbound_orders`);
  const newest = rows[0]?.newest ? new Date(rows[0].newest) : null;
  const floor = new Date(openFrom.getTime() - INITIAL_LOOKBACK_DAYS * 86_400_000);
  const resume = newest ? new Date(newest.getTime() - CURSOR_OVERLAP_HOURS * 3_600_000) : floor;
  return resume > floor ? resume : floor;
}

// ── Discovery ───────────────────────────────────────────────────────────────

/** An order's facts Amphora may still change: what both writers keep current. */
export type OrderFacts = {
  amphoraOrderId: string;
  /** Only an SHP order names one; null = no recipient source, never an email. */
  shopifyOrderId: string | null;
  name: string | null;
  carrier: string | null;
  carrierNumber: string | null;
  carrierUrl: string | null;
  shippedAt: string | null;
  status: string | null;
};

/** An order as a complete discovery read gives it: its facts and Amphora's creation time (the cursor's source). */
export type DiscoveredOrder = OrderFacts & { createdAt?: string | null };

type Stage = "unshipped" | "open" | "closed" | "review";

/**
 * Where an order stands from Amphora's own fields. Shipped means Amphora's
 * shipping stamp (`time_shipping`): orders being packed already carry a
 * tracking link (46 of 1,083 live orders, 20 Dec), so a link is not shipped.
 * Cancelled never ships. Shipped before go-live is never read. Shipped from
 * go-live with no link has nothing to read: a person looks.
 */
export function discoveredStage(o: OrderFacts, openFrom: Date): Stage {
  if (o.status === "CANCELLED") return "closed";
  if (!o.shippedAt) return "unshipped";
  if (Date.parse(o.shippedAt) < openFrom.getTime()) return "closed";
  return o.carrierUrl ? "open" : "review";
}

/** The stage an order already stored moves to on a read: only `unshipped` moves; an open order Amphora cancels closes. */
const nextStage = (current: SQL, incoming: SQL, status: SQL) => sql`CASE
  WHEN ${current} = 'unshipped' THEN ${incoming}
  -- Amphora cancelled an order already being read: nothing will be collected.
  WHEN ${current} = 'open' AND ${status} = 'CANCELLED' THEN 'closed'
  ELSE ${current} END`;

/**
 * Store every order the first time a COMPLETE discovery read sees it, and keep
 * it current. The only writer that inserts an order or records Amphora's
 * creation time (the discovery cursor). Only an `unshipped` order moves on a
 * later read (to the stage its fields now give); open, closed and review
 * orders are moved by the reader or by a person. A second Amphora carrier
 * number for one order sends it to review.
 */
export async function recordDiscovered(cap: WriteCapability, orders: readonly DiscoveredOrder[], openFrom: Date): Promise<void> {
  if (orders.length === 0) return;
  await writeDb(cap).transact(
    orders.flatMap((o) =>
      factStatements(o, openFrom, sql`
        INSERT INTO outbound_orders (amphora_order_id, shopify_order_id, order_name, carrier, carrier_number,
                                     carrier_url, shipped_at, amphora_created_at, amphora_status, stage)
        VALUES (${o.amphoraOrderId}, ${o.shopifyOrderId}, ${o.name}, ${o.carrier}, ${o.carrierNumber},
                ${o.carrierUrl}, ${o.shippedAt}::timestamptz, ${o.createdAt ?? null}::timestamptz, ${o.status},
                ${discoveredStage(o, openFrom)})
        ON CONFLICT (amphora_order_id) DO UPDATE SET
          amphora_created_at = COALESCE(EXCLUDED.amphora_created_at, outbound_orders.amphora_created_at),
          order_name = EXCLUDED.order_name, carrier = EXCLUDED.carrier, carrier_number = EXCLUDED.carrier_number,
          carrier_url = EXCLUDED.carrier_url, shipped_at = EXCLUDED.shipped_at, amphora_status = EXCLUDED.amphora_status,
          stage = ${nextStage(sql`outbound_orders.stage`, sql`EXCLUDED.stage`, sql`EXCLUDED.amphora_status`)},
          updated_at = now()`)
    )
  );
}

/**
 * The by-id reread's writer: UPDATE-only, the mutable facts of orders already
 * stored. It never inserts an order and never writes `amphora_created_at`
 * (whatever the read says), so it cannot move the discovery cursor. The
 * shared consequences (carrier references, reviews, supersession) are the
 * same as discovery's, in the same transaction.
 */
export async function refreshOrders(cap: WriteCapability, orders: readonly OrderFacts[], openFrom: Date): Promise<void> {
  if (orders.length === 0) return;
  await writeDb(cap).transact(
    orders.flatMap((o) => {
      const status = sql`${o.status}::text`;
      return factStatements(o, openFrom, sql`
        UPDATE outbound_orders SET
          order_name = ${o.name}, carrier = ${o.carrier}, carrier_number = ${o.carrierNumber},
          carrier_url = ${o.carrierUrl}, shipped_at = ${o.shippedAt}::timestamptz, amphora_status = ${status},
          stage = ${nextStage(sql`outbound_orders.stage`, sql`${discoveredStage(o, openFrom)}::text`, status)},
          updated_at = now()
         WHERE amphora_order_id = ${o.amphoraOrderId}`, { onlyIfStored: true });
    })
  );
}

/**
 * One order's write (`write`: discovery's upsert or the reread's update) and
 * its consequences, each conditional on the stored row. `onlyIfStored`: the
 * reread's consequences apply only to an order already stored (it never
 * inserts one, so a carrier reference for an unknown order is not written).
 */
function factStatements(o: OrderFacts, openFrom: Date, write: SQL, opts: { onlyIfStored?: boolean } = {}): SQL[] {
  const initial = discoveredStage(o, openFrom);
  const stored = opts.onlyIfStored
    ? sql` AND EXISTS (SELECT 1 FROM outbound_orders WHERE amphora_order_id = ${o.amphoraOrderId})`
    : sql``;
  const out = [
    write,
    // A new tracking link: an approval made for the old one is void (Codex code review B5).
    sql`UPDATE pickup_proposals p SET state = 'superseded', updated_at = now()
          FROM pickup_entitlements e, outbound_orders o
         WHERE p.entitlement_id = e.id AND e.amphora_order_id = ${o.amphoraOrderId}
           AND o.amphora_order_id = ${o.amphoraOrderId}
           AND ${PS.supersedable(sql`p`)} AND p.dispatched_at IS NULL
           AND p.carrier_url IS DISTINCT FROM o.carrier_url`,
  ];
  if (o.carrierNumber) {
    out.push(
      sql`INSERT INTO outbound_carrier_refs (amphora_order_id, kind, reference)
          SELECT ${o.amphoraOrderId}, 'amphora_carrier_number', ${o.carrierNumber} WHERE true${stored}
          ON CONFLICT DO NOTHING`,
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
  // CTT Portugal is never read unattended, and a GLS link that is not GLS
  // Spain's tracking page (gls-group.eu) is not read by the Mac: each open one
  // is a durable manual case.
  const manual =
    o.carrier === "CTT" ? "CTT Portugal: read by a person"
    : o.carrier === "GLS" && o.carrierUrl && !parseGlsLink(o.carrierUrl) ? "GLS link the reader does not read"
    : null;
  if (manual && initial === "open") {
    out.push(sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        SELECT ${randomUUID()}, ${o.amphoraOrderId}, 'manual_carrier', ${manual}
         WHERE (SELECT stage FROM outbound_orders WHERE amphora_order_id = ${o.amphoraOrderId}) = 'open'
        ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`);
  }
  out.push(supersedeUnlessOpen(o.amphoraOrderId));
  return out;
}

/**
 * Orders Amphora may still change: unshipped ones until they ship (an old order
 * shipped today is still found) and open ones while they are read (a new
 * carrier number or link, a cancellation) — Codex code review M1/M2.
 */
export async function liveOrderIds(): Promise<string[]> {
  const { rows } = await readQuery(
    sql`SELECT amphora_order_id FROM outbound_orders WHERE stage IN ('unshipped', 'open') ORDER BY first_seen_at`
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
           AND o.stage = 'open' AND o.carrier = ANY(string_to_array(${READ_CARRIERS.join(",")}, ','))
           AND o.carrier_url ~ ${GLS_LINK_PATTERN}
        ON CONFLICT (run_id, amphora_order_id) DO NOTHING`,
  ]);
}

export type Coverage = {
  runId: string;
  madridDate: string;
  startedAt: string | null;
  total: number;
  observed: number;
  failed: number;
  pending: number;
} | null;

/** Coverage computed from the items' recorded outcomes, never from the reader's word. */
export async function runCoverage(madridDate: string): Promise<Coverage> {
  const { rows } = await readQuery(sql`
    SELECT r.id, to_char(r.madrid_date, 'YYYY-MM-DD') AS madrid_date, r.started_at,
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
    total: r.total,
    observed: r.observed,
    failed: r.failed,
    pending: r.pending,
  };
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
 * The parcel facts every step re-checks: open, a Shopify order to email,
 * waiting at a shop, deadline not passed, and READ IN TODAY'S RUN (Codex code
 * review B1: an approval never travels on yesterday's evidence).
 */
const eligible = (o: string, s: string, today: string) => sql.raw(`
  ${o}.stage = 'open' AND ${o}.shopify_order_id IS NOT NULL
  AND ${s}.reading->>'kind' = 'at_point'`).append(sql`
  AND (${sql.raw(s)}.reading->>'deadline')::date >= ${today}::date
  AND ${sql.raw(s)}.observed_on = ${today}::date`).append(sql.raw(`
  AND EXISTS (
    -- The applied reading was taken from the order's CURRENT tracking link: the
    -- run item it answered holds the exact link it was read from (Codex review
    -- of the standing approval, B1). A link that changed after the read makes
    -- the parcel ineligible until a run reads the new link.
    SELECT 1 FROM parcel_observations po
      JOIN reader_run_items ri ON ri.run_id = po.run_id AND ri.amphora_order_id = po.amphora_order_id
     WHERE po.id = ${s}.observation_id AND po.amphora_order_id = ${o}.amphora_order_id
       AND ri.carrier_url = ${o}.carrier_url)`));

/**
 * What may be proposed today. `first`: an eligible parcel whose first
 * entitlement is not used and has no live version. `reminder`: Madrid date =
 * deadline − 2, the first email accepted on an EARLIER Madrid date, no live reminder.
 */
export async function proposalCandidates(today: string): Promise<Candidate[]> {
  const { rows } = await readQuery(sql`
    WITH waiting AS (
      SELECT o.amphora_order_id, o.shopify_order_id, o.order_name, o.carrier_url,
             s.evidence_version, s.reading, (s.reading->>'deadline')::date AS deadline
        FROM outbound_orders o JOIN parcel_state s USING (amphora_order_id)
       WHERE ${eligible("o", "s", today)}
    ), firsts AS (
      SELECT w.*, 'first'::text AS purpose, ${today}::date AS send_on FROM waiting w
       WHERE NOT EXISTS (
         SELECT 1 FROM pickup_entitlements e WHERE e.amphora_order_id = w.amphora_order_id AND e.purpose = 'first'
            AND (e.state <> 'open' OR EXISTS (
              SELECT 1 FROM pickup_proposals p WHERE p.entitlement_id = e.id AND ${PS.occupiesLiveSlot(sql`p`)})))
    ), reminders AS (
      SELECT w.*, 'reminder'::text AS purpose, (w.deadline - 2) AS send_on FROM waiting w
       WHERE (w.deadline - 2) = ${today}::date
         AND EXISTS (
           SELECT 1 FROM pickup_entitlements e JOIN pickup_proposals p ON p.entitlement_id = e.id
            WHERE e.amphora_order_id = w.amphora_order_id AND e.purpose = 'first' AND e.state = 'spent'
              AND ${PS.acceptedNotice(sql`p`)}
              AND (p.dispatched_at AT TIME ZONE 'Europe/Madrid')::date < ${today}::date)
         AND NOT EXISTS (
           SELECT 1 FROM pickup_entitlements e WHERE e.amphora_order_id = w.amphora_order_id AND e.purpose = 'reminder'
              AND (e.state <> 'open' OR EXISTS (
                SELECT 1 FROM pickup_proposals p WHERE p.entitlement_id = e.id AND ${PS.occupiesLiveSlot(sql`p`)})))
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
};

/**
 * Insert one version — `approved`, naming the standing approval in force, or
 * `proposed` when none is — under the order lock (the lock every
 * observation takes first, Codex code review M4), only if the evidence it was
 * built from is still current and eligible today, the tracking link unchanged,
 * the entitlement open, and no other version live (the partial unique index).
 * Returns the new proposal id, or null when nothing was written.
 */
export async function insertProposal(cap: WriteCapability, p: NewProposal, today: string): Promise<string | null> {
  const c = p.candidate;
  const id = randomUUID();
  const [, , rows] = await writeDb(cap).transact([
    sql`SELECT amphora_order_id FROM outbound_orders WHERE amphora_order_id = ${c.orderId} FOR UPDATE`,
    sql`INSERT INTO pickup_entitlements (id, amphora_order_id, purpose)
        VALUES (${randomUUID()}, ${c.orderId}, ${c.purpose}) ON CONFLICT (amphora_order_id, purpose) DO NOTHING`,
    sql`INSERT INTO pickup_proposals (id, entitlement_id, evidence_version, recipient, locale, content, content_hash,
                                      carrier_url, send_on, state, standing_approval_id, approved_at)
        SELECT ${id}, e.id, ${c.evidenceVersion}, ${p.recipient}, ${p.locale}, ${JSON.stringify(p.content)}::jsonb,
               ${p.contentHash}, ${c.carrierUrl}, ${c.sendOn}::date,
               CASE WHEN sa.id IS NULL THEN 'proposed' ELSE 'approved' END,
               sa.id,
               CASE WHEN sa.id IS NULL THEN NULL ELSE now() END
          FROM pickup_entitlements e CROSS JOIN outbound_orders o CROSS JOIN parcel_state s
          LEFT JOIN pickup_standing_approvals sa ON sa.revoked_at IS NULL
         WHERE e.amphora_order_id = ${c.orderId} AND e.purpose = ${c.purpose} AND e.state = 'open'
           AND o.amphora_order_id = ${c.orderId} AND s.amphora_order_id = ${c.orderId}
           AND s.evidence_version = ${c.evidenceVersion} AND o.carrier_url = ${c.carrierUrl}
           AND ${eligible("o", "s", today)}
        ON CONFLICT (entitlement_id) WHERE ${PS.oneLiveConflictTarget()} DO NOTHING
        RETURNING id`,
  ]);
  return rows[0]?.id ?? null;
}

/** An operator approves named versions. Only `proposed` ones move; a superseded id stays as it is. */
export async function approveProposals(cap: WriteCapability, ids: readonly string[], who: string): Promise<string[]> {
  if (ids.length === 0) return [];
  const [rows] = await writeDb(cap).transact([
    sql`UPDATE pickup_proposals SET state = 'approved', approved_by = ${who}, approved_at = now(), updated_at = now()
         WHERE id = ANY(string_to_array(${ids.join(",")}, ',')::uuid[]) AND ${PS.approvable()} RETURNING id`,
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
 * The email is still true for this version (checked at claim AND under the
 * order lock at dispatch): its evidence version is the parcel's, the parcel is
 * eligible today, the link is the order's, the entitlement is open, and the
 * day is right for its purpose.
 */
const stillTrue = (today: string) => sql`
  e.id = p.entitlement_id AND e.state = 'open'
  AND s.amphora_order_id = e.amphora_order_id AND o.amphora_order_id = e.amphora_order_id
  AND s.evidence_version = p.evidence_version AND p.carrier_url = o.carrier_url
  AND ${eligible("o", "s", today)}
  AND CASE WHEN e.purpose = 'reminder' THEN p.send_on = ${today}::date ELSE p.send_on <= ${today}::date END`;

/**
 * Claim the oldest approved version that is still true today, or one whose
 * claim expired before it was dispatched (a crash before the send is safely
 * re-claimed). Each claim is its own attempt row (Codex code review M6).
 */
export async function claimProposal(cap: WriteCapability, me: string, today: string): Promise<Claimed | null> {
  const attempt = randomUUID();
  const [rows] = await writeDb(cap).transact([
    sql`WITH picked AS (
          SELECT p.id FROM pickup_proposals p, pickup_entitlements e, parcel_state s, outbound_orders o
           WHERE (${PS.claimableFresh(sql`p`)}
                  OR (${PS.claimHeld(sql`p`)} AND p.lease_until < clock_timestamp() AND p.dispatched_at IS NULL))
             AND ${stillTrue(today)}
           ORDER BY p.created_at LIMIT 1 FOR UPDATE OF p SKIP LOCKED
        ), claimed AS (
          UPDATE pickup_proposals p
             SET state = 'claimed', owner = ${me}, lease_gen = p.lease_gen + 1,
                 lease_until = clock_timestamp() + make_interval(secs => ${LEASE_SECONDS}),
                 attempt_id = ${attempt}, updated_at = now()
            FROM picked WHERE p.id = picked.id
          RETURNING p.*
        ), expired AS (
          UPDATE pickup_attempts a SET outcome = 'expired'
            FROM claimed WHERE a.proposal_id = claimed.id AND a.outcome IS NULL AND a.dispatched_at IS NULL
        ), logged AS (
          INSERT INTO pickup_attempts (id, proposal_id, owner, lease_gen)
          SELECT ${attempt}, claimed.id, claimed.owner, claimed.lease_gen FROM claimed
        )
        SELECT claimed.*, e.amphora_order_id, e.purpose, o.shopify_order_id
          FROM claimed JOIN pickup_entitlements e ON e.id = claimed.entitlement_id
          JOIN outbound_orders o ON o.amphora_order_id = e.amphora_order_id`,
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
 * What the authorization found, under the order lock:
 *   dispatched  the claim was ours and alive and the email still true: Postmark may be called;
 *   invalid     the claim was ours and alive, but the email is no longer true
 *               (evidence, link, recipient, language, date): the version is superseded;
 *   fence-lost  the claim was no longer ours and alive (its lease expired, another
 *               worker took it over, or the reader already superseded the
 *               version): nothing is decided here — an expired claim stays
 *               recoverable, a superseded version stays superseded.
 */
export type DispatchAuthorization = "dispatched" | "invalid" | "fence-lost";

/** Postgres's lock_not_available (SQLSTATE 55P03): `lock_timeout` fired while waiting for the order lock. */
export const LOCK_NOT_AVAILABLE = "55P03";

/**
 * The only authorization to call Postmark. ONE transaction: lock the order row
 * (the lock every observation takes first), then move claimed → dispatched only
 * if the claim is still ours and alive by the clock NOW (not the transaction's
 * start, Codex code review M5) AND the email is still true, AND the recipient
 * and language read from Shopify just now are the approved ones.
 *
 * `lockTimeoutMs` (plan 2026-12-23-f4-pickup-integration.md §5.2): the wait for
 * the order lock is bounded by the caller's budget (`SET LOCAL lock_timeout`);
 * when it fires the transaction rolls back with SQLSTATE 55P03 (thrown, read
 * by `code`), leaving the claim undispatched and recoverable.
 */
export async function dispatchProposal(
  cap: WriteCapability,
  c: Claimed,
  me: string,
  today: string,
  current: { recipient: string; locale: "es" | "en" },
  lockTimeoutMs: number
): Promise<DispatchAuthorization> {
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1) throw new Error(`dispatchProposal: lockTimeoutMs ${lockTimeoutMs}`);
  const fenceHeld = sql`EXISTS (
    SELECT 1 FROM pickup_proposals f
     WHERE f.id = ${c.id} AND f.owner = ${me} AND f.lease_gen = ${c.leaseGen}
       AND ${PS.claimHeld(sql`f`)} AND f.lease_until > clock_timestamp() AND f.dispatched_at IS NULL)`;
  const [, , rows] = await writeDb(cap).transact([
    // A constant from a checked integer: SET takes no bind parameter.
    sql.raw(`SET LOCAL lock_timeout = ${lockTimeoutMs}`),
    sql`SELECT amphora_order_id FROM outbound_orders WHERE amphora_order_id = ${c.orderId} FOR UPDATE`,
    sql`WITH sent AS (
          UPDATE pickup_proposals p SET state = 'dispatched', dispatched_at = now(), updated_at = now()
            FROM pickup_entitlements e, parcel_state s, outbound_orders o
           WHERE p.id = ${c.id} AND p.owner = ${me} AND p.lease_gen = ${c.leaseGen}
             AND ${PS.claimHeld(sql`p`)} AND p.lease_until > clock_timestamp() AND p.dispatched_at IS NULL
             AND ${stillTrue(today)}
             AND p.recipient = ${current.recipient} AND p.locale = ${current.locale}
          RETURNING p.id
        ), logged AS (
          UPDATE pickup_attempts a SET dispatched_at = now()
            FROM sent WHERE a.id = ${c.attemptId} AND a.proposal_id = sent.id
        )
        -- Both read the statement's snapshot (before the update): a held fence
        -- with no row sent means the email is no longer true.
        SELECT EXISTS (SELECT 1 FROM sent) AS sent, ${fenceHeld} AS fence_held`,
  ]);
  const r = rows[0];
  return r?.sent ? "dispatched" : r?.fence_held ? "invalid" : "fence-lost";
}

/** The claim can no longer be sent (evidence, link, recipient or language moved): this version is superseded, the entitlement kept. */
export async function supersedeClaimed(cap: WriteCapability, c: Claimed, me: string): Promise<void> {
  await writeDb(cap).transact([
    sql`WITH gone AS (
          UPDATE pickup_proposals SET state = 'superseded', updated_at = now()
           WHERE id = ${c.id} AND owner = ${me} AND lease_gen = ${c.leaseGen} AND ${PS.claimHeld()}
          RETURNING id
        )
        UPDATE pickup_attempts a SET outcome = 'superseded' FROM gone WHERE a.id = ${c.attemptId} AND a.proposal_id = gone.id`,
  ]);
}

export type SendOutcome =
  | { kind: "accepted"; messageId: string }
  | { kind: "rejected"; errorCode: number; error: string }
  | { kind: "uncertain"; error: string };

/** Record the Postmark outcome under the dispatch fence. A worker whose claim was taken over records nothing. */
export async function recordOutcome(cap: WriteCapability, c: Claimed, me: string, outcome: SendOutcome): Promise<boolean> {
  const fence = sql`id = ${c.id} AND ${PS.pendingOutcome()} AND owner = ${me} AND lease_gen = ${c.leaseGen}`;
  const entitlementState = outcome.kind === "accepted" ? "spent" : outcome.kind === "rejected" ? "refused" : "uncertain";
  const messageId = outcome.kind === "accepted" ? outcome.messageId : null;
  const errorCode = outcome.kind === "rejected" ? outcome.errorCode : null;
  const error = outcome.kind === "accepted" ? null : outcome.error.slice(0, 500);
  const recorded = sql`EXISTS (SELECT 1 FROM pickup_proposals WHERE id = ${c.id} AND ${PS.recordedAs(outcome.kind)}
                                AND owner = ${me} AND lease_gen = ${c.leaseGen})`;
  const statements = [
    sql`UPDATE pickup_proposals SET state = ${outcome.kind}, message_id = ${messageId}, error_code = ${errorCode},
           error = ${error}, updated_at = now()
         WHERE ${fence} RETURNING entitlement_id`,
    sql`UPDATE pickup_attempts SET outcome = ${outcome.kind}, message_id = ${messageId}, error_code = ${errorCode}, error = ${error}
         WHERE id = ${c.attemptId} AND proposal_id = ${c.id} AND ${recorded}`,
    sql`UPDATE pickup_entitlements SET state = ${entitlementState}, updated_at = now()
         WHERE id = (SELECT entitlement_id FROM pickup_proposals WHERE id = ${c.id}) AND state = 'open' AND ${recorded}`,
  ];
  if (outcome.kind !== "accepted") {
    statements.push(sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        SELECT ${randomUUID()}, ${c.orderId}, ${`notice_${outcome.kind}`}, ${`${c.purpose}: ${outcome.error}`.slice(0, 500)}
         WHERE ${recorded}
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
           WHERE ${PS.pendingOutcome()} AND lease_until < clock_timestamp() - interval '10 minutes'
          RETURNING id, entitlement_id, attempt_id
        ), att AS (
          UPDATE pickup_attempts a SET outcome = 'uncertain', error = 'dispatched, no outcome recorded'
            FROM lost WHERE a.id = lost.attempt_id AND a.outcome IS NULL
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

/** A Shopify order with no email to write to: a durable case, not a line in one run's report (Codex code review M9). */
export async function openNoRecipientReview(cap: WriteCapability, orderId: string, why: string): Promise<void> {
  await writeDb(cap).transact([
    sql`INSERT INTO parcel_reviews (id, amphora_order_id, reason, detail)
        VALUES (${randomUUID()}, ${orderId}, 'no_recipient', ${why.slice(0, 300)})
        ON CONFLICT (amphora_order_id, reason) WHERE resolved_at IS NULL DO NOTHING`,
  ]);
}

/**
 * A person resolves a review: who, what, on what evidence. ONE statement: the
 * order moves only if THIS call resolved the review (Codex code review B6).
 * Collected or returned closes the order. Reopen puts a review order back
 * under the reader; its old proposals were superseded when it left `open`, so
 * only a fresh read in a later run can lead to a new one.
 */
export async function resolveReview(
  cap: WriteCapability,
  reviewId: string,
  who: string,
  disposition: "collected" | "returned" | "customer_told" | "no_action" | "reopen",
  evidence: string
): Promise<boolean> {
  const [rows] = await writeDb(cap).transact([
    sql`WITH resolved AS (
          UPDATE parcel_reviews SET reviewer = ${who}, disposition = ${disposition}, evidence = ${evidence}, resolved_at = now()
           WHERE id = ${reviewId} AND resolved_at IS NULL RETURNING amphora_order_id
        ), moved AS (
          UPDATE outbound_orders o
             SET stage = CASE WHEN ${disposition} IN ('collected', 'returned') THEN 'closed' ELSE 'open' END,
                 updated_at = now()
            FROM resolved
           WHERE o.amphora_order_id = resolved.amphora_order_id
             AND ((${disposition} IN ('collected', 'returned') AND o.stage IN ('open', 'review'))
                  OR (${disposition} = 'reopen' AND o.stage = 'review'))
        )
        SELECT amphora_order_id FROM resolved`,
  ]);
  return rows.length === 1;
}

export type Digest = {
  proposed: any[];
  openReviews: any[];
  failedItems: any[];
  manualCarriers: any[];
  incidences: any[];
};

/**
 * The evening send digest (Codex review of the standing approval, M2): every
 * attempt dispatched on this Madrid date, from the durable attempt ledger, and
 * every version due by today that was not sent. Built after the dispatch
 * window closes (21:00 Madrid), so it covers the whole day's sends.
 */
export type SendDigest = { dispatched: any[]; notSent: any[] };

export async function readSendDigest(today: string): Promise<SendDigest> {
  const dispatched = await readQuery(sql`
    SELECT o.order_name, e.purpose, a.outcome, a.message_id, a.error, p.content->>'deadline' AS deadline,
           p.content->'point'->>'name' AS shop, p.locale
      FROM pickup_attempts a JOIN pickup_proposals p ON p.id = a.proposal_id
      JOIN pickup_entitlements e ON e.id = p.entitlement_id
      JOIN outbound_orders o ON o.amphora_order_id = e.amphora_order_id
     WHERE a.dispatched_at IS NOT NULL AND (a.dispatched_at AT TIME ZONE 'Europe/Madrid')::date = ${today}::date
     ORDER BY a.dispatched_at`);
  const notSent = await readQuery(sql`
    SELECT o.order_name, e.purpose, p.state, p.id, p.content->>'deadline' AS deadline
      FROM pickup_proposals p JOIN pickup_entitlements e ON e.id = p.entitlement_id
      JOIN outbound_orders o ON o.amphora_order_id = e.amphora_order_id
     WHERE ${PS.dueUnsent(sql`p`)} AND p.send_on <= ${today}::date
     ORDER BY o.order_name`);
  return { dispatched: dispatched.rows, notSent: notSent.rows };
}

/** The ops digest (plan §9). Reviews, failures, and every open parcel no machine reads, with its link. */
export async function readDigest(today: string, runId: string | null): Promise<Digest> {
  const proposals = await readQuery(sql`
    SELECT p.id, p.state, e.purpose, e.amphora_order_id, o.order_name, p.send_on, p.content->>'deadline' AS deadline,
           p.content->'point'->>'name' AS shop, p.dispatched_at
      FROM pickup_proposals p JOIN pickup_entitlements e ON e.id = p.entitlement_id
      JOIN outbound_orders o ON o.amphora_order_id = e.amphora_order_id
     WHERE ${PS.morningDigest(sql`p`)}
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
  const manual = await readQuery(sql`
    SELECT o.order_name, o.carrier, o.carrier_url, to_char(o.shipped_at, 'YYYY-MM-DD') AS shipped
      FROM outbound_orders o
     WHERE o.stage = 'open' AND NOT (o.carrier = ANY(string_to_array(${READ_CARRIERS.join(",")}, ','))
                                     AND o.carrier_url ~ ${GLS_LINK_PATTERN})
     ORDER BY o.carrier, o.shipped_at`);
  const incidences = await readQuery(sql`
    SELECT o.order_name, o.carrier_url FROM outbound_orders o JOIN parcel_state s USING (amphora_order_id)
     WHERE o.stage = 'open' AND s.reading->>'kind' = 'incidence' ORDER BY o.order_name`);
  const rows = proposals.rows;
  return {
    proposed: rows.filter((r) => PS.isMorningDigest(r.state)),
    openReviews: reviews.rows,
    failedItems: failed.rows,
    manualCarriers: manual.rows,
    incidences: incidences.rows,
  };
}
