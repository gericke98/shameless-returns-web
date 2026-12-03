import "server-only";
// F4-4a §6 + R3-2/R3-3: the cutover to parcel registrations, as functions the
// script (scripts/cutover-registrations.ts) runs and the tests drive on PGlite.
//
//   census       every order with any return state (confirmed rows, a
//                shipment, a label, a locator) — enumerated from the tables,
//                never from one pointer.
//   evidence     per order: Shopify `order.returns` (ALL pages, by order id)
//                with each manifest; Amphora records by order name (all
//                pages) and each by id (RET records via `order_id`); every
//                label. Stored write-once in `cutover_evidence`.
//   snapshot     `order_return_snapshots` (the order's columns and labels) and
//                `notification_history` verbatim, unbound — BEFORE decisions;
//   attempts     legacy SELF tracking as an attempt on the order's SELF
//                shipment, keeping its recorded id, state, stamps and source.
//   decisions    recordLegacyParcel for every decision with no registration
//                yet (decisions are written by `registration-ops decide`;
//                NOTHING links without one, S1).
//   shortfalls   open cases bound to the registration storing their Amphora id.
//   postconditions a–i: SQL, every one must return zero rows; (i) reads the
//                persisted residual census (residual_census), never a file.
//
// Providers are injected: the script passes the real Shopify/Amphora reads,
// the tests pass fakes. `write: false` (the default) reads and reports and
// writes nothing.
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { AmphoraReturn } from "@/lib/server/amphora";
import type { SystemTarget } from "@/lib/server/identity";
import { settlementEligible } from "@/lib/submissionStates";
import { recordLegacyParcel, type ManifestLine } from "./legacyParcel";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type ShopifyReturnRead = { id: string; status: string; lines: ManifestLine[] };
export type CutoverProviders = {
  /** Every Shopify return of the order (all pages), each with its manifest; or why it could not be read. */
  orderReturns(orderGid: string): Promise<{ ok: true; returns: ShopifyReturnRead[] } | { ok: false; error: string }>;
  amphoraByOrderNames(names: string[]): Promise<AmphoraReturn[]>;
  amphoraByIds(ids: string[]): Promise<AmphoraReturn[]>;
};

export const orderGidOf = (orderId: string) => `gid://shopify/Order/${orderId}`;

/**
 * The lane a legacy order recorded before cutover: `orders.return_method`,
 * FROZEN (§9 — no writer; this module is its one reader). The legacy
 * reconstruction (legacyTerms) prices and labels a legacy submission with it.
 */
export async function withFrozenReturnMethod<T extends { id: string }>(order: T): Promise<T & { frozenReturnMethod: string | null }> {
  const [row] = rowsOf(await readQuery(sql`SELECT return_method FROM orders WHERE id = ${order.id}`));
  return { ...order, frozenReturnMethod: row?.return_method == null ? null : String(row.return_method) };
}

/** Every order with any return state. */
export async function censusOrders(only?: string): Promise<Array<{ id: string; orderNumber: string | null }>> {
  return rowsOf(
    await readQuery(sql`
      SELECT o.id, o.order_number FROM orders o
       WHERE (EXISTS (SELECT 1 FROM productsorder p WHERE p.order_id = o.id AND p.confirmed = true)
              OR EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.order_id = o.id)
              OR EXISTS (SELECT 1 FROM return_labels l WHERE l.order_id = o.id)
              OR o.locator IS NOT NULL)
         ${only ? sql`AND o.id = ${only}` : sql``}
       ORDER BY o.id`)
  ).map((r) => ({ id: String(r.id), orderNumber: r.order_number ? String(r.order_number) : null }));
}

export type EvidenceItem = { orderId: string; kind: "shopify_return" | "amphora_record" | "label" | "order_returns"; id: string; payload: unknown };

/** Read one order's evidence. Throws when a read the decision depends on fails: no partial census. */
export async function readEvidence(
  providers: CutoverProviders,
  order: { id: string; orderNumber: string | null }
): Promise<EvidenceItem[]> {
  const items: EvidenceItem[] = [];
  const shopify = await providers.orderReturns(orderGidOf(order.id));
  if (!shopify.ok) throw new Error(`order ${order.id}: Shopify returns unreadable (${shopify.error})`);
  items.push({ orderId: order.id, kind: "order_returns", id: order.id, payload: { returns: shopify.returns.map((r) => r.id) } });
  for (const r of shopify.returns) {
    items.push({
      orderId: order.id,
      kind: "shopify_return",
      id: r.id,
      payload: { orderGid: orderGidOf(order.id), status: r.status, lines: r.lines },
    });
  }
  // Amphora: by name (it lags), then EACH by id (the truth); RET records name
  // the order in their `order_id` field.
  const byName = order.orderNumber ? await providers.amphoraByOrderNames([order.orderNumber]) : [];
  const ids = Array.from(
    new Set(byName.filter((r) => String(r.order_id ?? "") === `SHP ${order.id}` || String(r.external_id ?? "") === order.id).map((r) => String(r.id)))
  ).sort();
  const byId = ids.length ? await providers.amphoraByIds(ids) : [];
  for (const r of byId) items.push({ orderId: order.id, kind: "amphora_record", id: String(r.id), payload: r });
  const labels = rowsOf(
    await readQuery(sql`SELECT id, tracking_number, shipment_id, registration_id, created_at FROM return_labels WHERE order_id = ${order.id} ORDER BY id`)
  );
  for (const l of labels) {
    items.push({
      orderId: order.id,
      kind: "label",
      id: String(l.id),
      payload: { trackingNumber: l.tracking_number, shipmentId: l.shipment_id, createdAt: l.created_at },
    });
  }
  return items;
}

/** Store evidence write-once: a rerun keeps what was first read (the decision cites it). */
export async function storeEvidence(job: SystemTarget, items: readonly EvidenceItem[]): Promise<number> {
  let written = 0;
  for (const item of items) {
    const rows = rowsOf(
      await writeDb(job).execute(sql`
        INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload)
        VALUES (${item.orderId}, ${item.kind}, ${item.id}, ${JSON.stringify(item.payload)}::jsonb)
        ON CONFLICT (subject_kind, subject_id) DO NOTHING
        RETURNING id`)
    );
    written += rows.length;
  }
  return written;
}

/** The order-level snapshot and notification history — each write-once (a rerun changes nothing). */
export async function snapshotOrders(job: SystemTarget, orderIds: readonly string[]): Promise<void> {
  for (const orderId of orderIds) {
    await writeDb(job).execute(sql`
      INSERT INTO order_return_snapshots (order_id, order_columns, labels)
      SELECT o.id,
             jsonb_build_object('locator', o.locator, 'carrier', o.carrier, 'carrier_url', o.carrier_url,
                                'return_status', o.return_status, 'return_method', o.return_method,
                                'return_submitted_at', o.return_submitted_at, 'tracking_submitted_at', o.tracking_submitted_at,
                                'last_tracking_key', o.last_tracking_key, 'last_tracking_locator', o.last_tracking_locator,
                                'tracking_nudge_stage', o.tracking_nudge_stage,
                                'tracking_submission_id', o.tracking_submission_id,
                                'tracking_verified_at', o.tracking_verified_at, 'tracking_verified_by', o.tracking_verified_by),
             COALESCE((SELECT jsonb_agg(jsonb_build_object('id', l.id, 'tracking_number', l.tracking_number,
                                                           'shipment_id', l.shipment_id) ORDER BY l.id)
                         FROM return_labels l WHERE l.order_id = o.id), '[]'::jsonb)
        FROM orders o WHERE o.id = ${orderId}
      ON CONFLICT (order_id) DO NOTHING`);
    // Verbatim, and UNBOUND (Codex F16): which parcel a past notification was
    // about is not inferred from a locator match — no decision binds it here.
    await writeDb(job).execute(sql`
      INSERT INTO notification_history (order_id, registration_id, key, locator, nudge_stage, source)
      SELECT o.id, NULL::uuid, o.last_tracking_key, o.last_tracking_locator, COALESCE(o.tracking_nudge_stage, 0), 'orders'
        FROM orders o
       WHERE o.id = ${orderId} AND (o.last_tracking_key IS NOT NULL OR o.tracking_nudge_stage > 0)
      ON CONFLICT (order_id) DO NOTHING`);
  }
}

/**
 * Legacy SELF tracking → an attempt on the order's ONE live SELF shipment,
 * write-once, keeping what was recorded (Codex F8): the attempt id is
 * `orders.tracking_submission_id`; its state is `verified` only when the
 * order recorded a verification (by whom, when), else `submitted` (under
 * review); `submitted_at` is the order's own stamp. Only an Amphora override —
 * which cleared the id (`lib/amphoraWebhook.ts`) and verified as `amphora` —
 * gets a minted id, with source `amphora_override`. Any other order with a
 * locator and no id is left for postcondition (g).
 */
export async function recordSelfAttempts(job: SystemTarget, orderIds: readonly string[]): Promise<void> {
  for (const orderId of orderIds) {
    await writeDb(job).execute(sql`
      INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, submitted_at, decided_at, source)
      SELECT COALESCE(o.tracking_submission_id, gen_random_uuid()), sh.id, o.locator, o.carrier, COALESCE(o.carrier_url, ''),
             CASE WHEN o.tracking_verified_at IS NOT NULL THEN 'verified' ELSE 'submitted' END,
             CASE WHEN o.tracking_verified_at IS NOT NULL THEN o.tracking_verified_by END,
             COALESCE(o.tracking_submitted_at, o.tracking_verified_at, o.return_submitted_at),
             o.tracking_verified_at,
             CASE WHEN o.tracking_submission_id IS NULL THEN 'amphora_override' ELSE 'legacy_order' END
        FROM orders o
        JOIN return_shipments sh ON sh.order_id = o.id AND sh.method = 'SELF' AND sh.cancelled_at IS NULL
       WHERE o.id = ${orderId} AND o.return_method = 'SELF' AND o.locator IS NOT NULL AND o.carrier IS NOT NULL
         AND (o.tracking_submission_id IS NOT NULL
              OR (o.tracking_verified_by = 'amphora' AND o.tracking_verified_at IS NOT NULL))
         AND COALESCE(o.tracking_submitted_at, o.tracking_verified_at, o.return_submitted_at) IS NOT NULL
         AND (SELECT count(*) FROM return_shipments x
               WHERE x.order_id = o.id AND x.method = 'SELF' AND x.cancelled_at IS NULL) = 1
         AND NOT EXISTS (SELECT 1 FROM tracking_attempts t WHERE t.shipment_id = sh.id)`);
  }
}

/** Every decision with no registration yet, recorded (each its own transaction). */
export async function recordPendingDecisions(
  job: SystemTarget,
  only?: string
): Promise<Array<{ decisionId: string; outcome: string }>> {
  const pending = rowsOf(
    await readQuery(sql`
      SELECT d.id FROM parcel_decisions d
       WHERE NOT EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.decision_id = d.id)
         AND d.payload ? 'method'
         ${only ? sql`AND d.order_id = ${only}` : sql``}
       ORDER BY d.decided_at, d.id`)
  );
  const out: Array<{ decisionId: string; outcome: string }> = [];
  for (const d of pending) {
    const result = await recordLegacyParcel(job as any, String(d.id));
    out.push({ decisionId: String(d.id), outcome: result.ok ? `recorded ${result.registrationId}` : `held:${result.held}` });
  }
  return out;
}

/** Open shortfalls bound to the registration that STORED their Amphora id; the rest are listed. */
export async function bindOpenShortfalls(job: SystemTarget): Promise<{ bound: number; unmatched: string[] }> {
  const bound = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE receipt_shortfalls rs SET registration_id = r.id
        FROM parcel_registrations r
       WHERE rs.registration_id IS NULL AND rs.resolved_at IS NULL
         AND r.amphora_return_id = rs.amphora_return_id AND r.order_id = rs.order_id
      RETURNING rs.id`)
  ).length;
  const unmatched = rowsOf(
    await readQuery(sql`SELECT id FROM receipt_shortfalls WHERE registration_id IS NULL AND resolved_at IS NULL ORDER BY id`)
  ).map((r) => String(r.id));
  return { bound, unmatched };
}

/**
 * The residual census (R3-3 / S2, Codex F3), written by
 * `reconcile-legacy --population residual-census --write`: one record per
 * classified row (a re-run re-classifies). Persisted so the cutover validates
 * the WHOLE population from the database, never from a file.
 */
export async function recordResidualCensus(
  job: SystemTarget,
  records: ReadonlyArray<{ productsorderId: number; orderId: string; admits: boolean; basis: string | null; capCents: number | null; cls: string; reason: string | null }>,
  by: string
): Promise<number> {
  if (!by.trim()) throw new Error("the residual census names who ran it");
  let written = 0;
  for (const r of records) {
    await writeDb(job).execute(sql`
      INSERT INTO residual_census (productsorder_id, order_id, admits, basis, cap_cents, class, reason, classified_by)
      VALUES (${r.productsorderId}, ${r.orderId}, ${r.admits}, ${r.basis}, ${r.capCents}, ${r.cls}, ${r.reason}, ${by})
      ON CONFLICT (productsorder_id) DO UPDATE SET
        admits = excluded.admits, basis = excluded.basis, cap_cents = excluded.cap_cents, class = excluded.class,
        reason = excluded.reason, classified_by = excluded.classified_by, classified_at = now()`);
    written += 1;
  }
  return written;
}

// ── postconditions ──────────────────────────────────────────────────────────

const live = (alias: SQL) => settlementEligible(alias);
/** A row holds a terminal state (R3-3): a live submission, a `done` op, or a disposition. */
const terminal = (row: SQL) => sql`(
  EXISTS (SELECT 1 FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id
           WHERE sl.productsorder_id = ${row} AND ${live(sql`s`)})
  OR EXISTS (SELECT 1 FROM settlement_operations o WHERE o.state = 'done' AND ${row} = ANY (o.members))
  OR EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = ${row}))`;

/** The manifest lines of every Shopify return read at cutover. */
const MANIFEST = sql`(
  SELECT e.subject_id AS return_id, e.order_id, m."returnLineItemId" AS rli, m.quantity, m.sku
    FROM cutover_evidence e,
         jsonb_to_recordset(e.payload -> 'lines') AS m("returnLineItemId" text, quantity integer, sku text)
   WHERE e.subject_kind = 'shopify_return')`;

export const POSTCONDITIONS: Record<string, { what: string; query: () => SQL }> = {
  a: {
    what: "confirmed unrefunded row with no live submission, no done op, no line disposition",
    query: () => sql`
      SELECT p.id, p.order_id FROM productsorder p
       WHERE p.confirmed = true AND p.refunded IS NOT TRUE AND NOT ${terminal(sql`p.id`)}`,
  },
  b: {
    what: "live submission with an unsettled line and no shipment / no link / an undecided non-lifecycle link",
    query: () => sql`
      SELECT s.id FROM return_submissions s
       WHERE ${live(sql`s`)}
         AND EXISTS (SELECT 1 FROM submission_lines sl JOIN productsorder p ON p.id = sl.productsorder_id
                      WHERE sl.submission_id = s.id AND p.refunded IS NOT TRUE
                        AND NOT EXISTS (SELECT 1 FROM settlement_operations o
                                         WHERE o.state = 'done' AND p.id = ANY (o.members)))
         AND (NOT EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.submission_id = s.id)
              OR NOT EXISTS (SELECT 1 FROM registration_links k WHERE k.submission_id = s.id)
              OR EXISTS (SELECT 1 FROM registration_links k
                          WHERE k.submission_id = s.id AND k.decided_by <> 'lifecycle' AND k.decision_id IS NULL))`,
  },
  c: {
    what: "census (R3-2, Codex F7): every discovered return / Amphora record / label in EXACTLY one registration XOR one disposition; manifest ↔ the linked registration's parcel_lines both ways (incl. manifest lines with no local row)",
    query: () => sql`
      WITH regs AS (
        -- the registration a return travels in: its links, and the decision
        -- that recorded a legacy parcel (a return whose rows were all settled
        -- has no submission, so no link — the decision still names it).
        -- Every registration but a superseded one: superseded_at is set
        -- exactly for those (parcel_registrations_superseded_check).
        SELECT k.shopify_return_id AS return_id, k.registration_id
          FROM registration_links k JOIN parcel_registrations r ON r.id = k.registration_id
         WHERE r.superseded_at IS NULL AND k.shopify_return_id IS NOT NULL
        UNION
        SELECT jsonb_array_elements_text(d.payload -> 'returns'), r.id
          FROM parcel_registrations r JOIN parcel_decisions d ON d.id = r.decision_id
         WHERE r.superseded_at IS NULL AND jsonb_typeof(d.payload -> 'returns') = 'array'
      ),
      counted AS (
        SELECT 'shopify return' AS kind, e.subject_id, e.order_id,
               (SELECT count(*) FROM regs WHERE regs.return_id = e.subject_id) AS n_reg,
               (SELECT count(*) FROM parcel_dispositions d WHERE d.subject_kind = 'shopify_return' AND d.subject_id = e.subject_id) AS n_disp
          FROM cutover_evidence e WHERE e.subject_kind = 'shopify_return'
        UNION ALL
        SELECT 'amphora record', e.subject_id, e.order_id,
               (SELECT count(*) FROM parcel_registrations r WHERE r.amphora_return_id = e.subject_id AND r.superseded_at IS NULL),
               (SELECT count(*) FROM parcel_dispositions d WHERE d.subject_kind = 'amphora_record' AND d.subject_id = e.subject_id)
          FROM cutover_evidence e WHERE e.subject_kind = 'amphora_record'
        UNION ALL
        SELECT 'label', l.id::text, l.order_id,
               (SELECT count(*) FROM parcel_registrations r WHERE r.id = l.registration_id AND r.superseded_at IS NULL),
               (SELECT count(*) FROM parcel_dispositions d WHERE d.subject_kind = 'label' AND d.subject_id = l.id::text)
          FROM return_labels l
      )
      SELECT kind || ': ' || n_reg || ' registrations + ' || n_disp || ' dispositions' AS problem,
             subject_id AS subject, order_id AS detail
        FROM counted WHERE n_reg + n_disp <> 1
      UNION ALL
      -- manifest → local row: exactly one row of the order carries the line
      SELECT 'manifest line with ' || (SELECT count(*) FROM productsorder p
                                        WHERE p.order_id = m.order_id AND p.return_line_item_id = m.rli) || ' local rows',
             m.return_id, m.rli
        FROM ${MANIFEST} m
       WHERE EXISTS (SELECT 1 FROM regs WHERE regs.return_id = m.return_id)
         AND (SELECT count(*) FROM productsorder p WHERE p.order_id = m.order_id AND p.return_line_item_id = m.rli) <> 1
      UNION ALL
      -- manifest → parcel line IN THE REGISTRATION LINKED TO ITS RETURN, same quantity
      SELECT 'manifest line not in its return''s registration', m.return_id, m.rli
        FROM ${MANIFEST} m JOIN regs ON regs.return_id = m.return_id
        JOIN parcel_registrations r ON r.id = regs.registration_id AND r.state = 'live'
       WHERE NOT EXISTS (SELECT 1 FROM parcel_lines l
                          WHERE l.registration_id = regs.registration_id AND l.shopify_return_line_item_id = m.rli
                            AND l.quantity = m.quantity)
      UNION ALL
      -- parcel line → a manifest line of a return linked to THAT registration
      SELECT 'manifest parcel line not in a linked return''s manifest', l.registration_id::text, l.shopify_return_line_item_id
        FROM parcel_lines l
       WHERE l.source = 'shopify_return_manifest' AND l.registration_state = 'live'
         AND NOT EXISTS (SELECT 1 FROM ${MANIFEST} m JOIN regs ON regs.return_id = m.return_id
                          WHERE regs.registration_id = l.registration_id
                            AND m.rli = l.shopify_return_line_item_id AND m.quantity = l.quantity)
      UNION ALL
      SELECT 'confirmed row claims a read return but is not in its manifest', p.return_id, p.id::text
        FROM productsorder p
       WHERE p.confirmed = true
         AND NOT EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = p.id)
         AND EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = 'shopify_return' AND e.subject_id = p.return_id)
         AND NOT EXISTS (SELECT 1 FROM ${MANIFEST} m WHERE m.return_id = p.return_id AND m.rli = p.return_line_item_id)`,
  },
  d: {
    what: "parcel line whose owner is not the live submission holding the row",
    query: () => sql`
      SELECT l.registration_id, l.productsorder_id, l.submission_id
        FROM parcel_lines l
        JOIN submission_lines sl ON sl.productsorder_id = l.productsorder_id
        JOIN return_submissions s ON s.id = sl.submission_id AND ${live(sql`s`)}
       WHERE l.registration_state = 'live' AND l.submission_id IS DISTINCT FROM s.id`,
  },
  e: {
    what: "AMPHORA / SELF / pre-registered CORREOS registration with no Amphora id and not awaiting registration",
    query: () => sql`
      SELECT r.id FROM parcel_registrations r
       WHERE r.state = 'live' AND r.amphora_return_id IS NULL AND r.awaiting_registration_since IS NULL
         AND EXISTS (SELECT 1 FROM return_shipments sh
                      WHERE sh.registration_id = r.id AND sh.cancelled_at IS NULL
                        AND (sh.method IN ('AMPHORA', 'SELF')
                             -- a pre-registered CORREOS parcel: its planned amphora_create effect (Codex r on item 13)
                             OR EXISTS (SELECT 1 FROM shipment_effects e WHERE e.shipment_id = sh.id AND e.kind = 'amphora_create')))`,
  },
  f: {
    what: "open shortfall without a registration",
    query: () => sql`SELECT id FROM receipt_shortfalls WHERE resolved_at IS NULL AND registration_id IS NULL`,
  },
  g: {
    what: "order with return state and no snapshot; SELF order with a locator and no attempt; tracked order with no notification history",
    query: () => sql`
      SELECT 'no snapshot' AS problem, o.id FROM orders o
       WHERE (EXISTS (SELECT 1 FROM productsorder p WHERE p.order_id = o.id AND p.confirmed = true)
              OR EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.order_id = o.id)
              OR EXISTS (SELECT 1 FROM return_labels l WHERE l.order_id = o.id)
              OR o.locator IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM order_return_snapshots s WHERE s.order_id = o.id)
      UNION ALL
      SELECT 'SELF locator with no attempt', o.id FROM orders o
       WHERE o.return_method = 'SELF' AND o.locator IS NOT NULL
         AND EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.order_id = o.id AND sh.method = 'SELF' AND sh.cancelled_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id
                          WHERE sh.order_id = o.id)
      UNION ALL
      SELECT 'tracking key with no notification history', o.id FROM orders o
       WHERE o.last_tracking_key IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM notification_history n WHERE n.order_id = o.id)`,
  },
  h: {
    what: "unresolved (ambiguous) reconciliation op on a row with no other terminal state",
    query: () => sql`
      SELECT o.id, m AS productsorder_id FROM settlement_operations o, unnest(o.members) AS m
       WHERE o.state = 'unresolved'
         AND NOT EXISTS (SELECT 1 FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id
                          WHERE sl.productsorder_id = m AND ${live(sql`s`)})
         AND NOT EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = m)`,
  },
  i: {
    what: "residual census: an unowned, undisposed confirmed row never classified, or one approvalBasisOf admits with neither an approval nor a no-payment-decided disposition",
    query: () => sql`
      SELECT 'not classified' AS problem, p.id FROM productsorder p
       WHERE p.confirmed = true
         AND NOT EXISTS (SELECT 1 FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id
                          WHERE sl.productsorder_id = p.id AND ${live(sql`s`)})
         AND NOT EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM residual_census c WHERE c.productsorder_id = p.id)
      UNION ALL
      SELECT 'admitted residual undecided', c.productsorder_id FROM residual_census c
       WHERE c.admits
         AND NOT EXISTS (SELECT 1 FROM settlement_approvals a
                          JOIN return_submissions s ON s.id = a.submission_id AND ${live(sql`s`)}
                         WHERE a.productsorder_id = c.productsorder_id)
         AND NOT EXISTS (SELECT 1 FROM line_dispositions d
                          WHERE d.productsorder_id = c.productsorder_id AND d.disposition = 'no-payment-decided')`,
  },
};

export async function checkPostconditions(): Promise<Record<string, any[]>> {
  const out: Record<string, any[]> = {};
  for (const [key, pc] of Object.entries(POSTCONDITIONS)) out[key] = rowsOf(await readQuery(pc.query()));
  return out;
}

export type CutoverReport = {
  orders: number;
  evidenceRead: number;
  evidenceWritten: number;
  decisions: Array<{ decisionId: string; outcome: string }>;
  shortfalls: { bound: number; unmatched: string[] };
  postconditions: Record<string, any[]>;
  ok: boolean;
};

/** The whole cutover. `write: false` reads Shopify/Amphora and reports; it writes nothing. */
export async function runCutover(
  job: SystemTarget,
  providers: CutoverProviders,
  opts: { write: boolean; order?: string }
): Promise<CutoverReport> {
  const orders = await censusOrders(opts.order);
  let evidenceRead = 0;
  let evidenceWritten = 0;
  const items: EvidenceItem[] = [];
  for (const order of orders) {
    const read = await readEvidence(providers, order);
    evidenceRead += read.length;
    items.push(...read);
  }
  let decisions: Array<{ decisionId: string; outcome: string }> = [];
  let shortfalls = { bound: 0, unmatched: [] as string[] };
  if (opts.write) {
    evidenceWritten = await storeEvidence(job, items);
    // The snapshot first (§6.1): a decision's physical facts read it (R3-4).
    await snapshotOrders(job, orders.map((o) => o.id));
    decisions = await recordPendingDecisions(job, opts.order);
    await recordSelfAttempts(job, orders.map((o) => o.id));
    shortfalls = await bindOpenShortfalls(job);
  } else {
    shortfalls.unmatched = rowsOf(
      await readQuery(sql`SELECT id FROM receipt_shortfalls WHERE registration_id IS NULL AND resolved_at IS NULL ORDER BY id`)
    ).map((r) => String(r.id));
  }
  const postconditions = await checkPostconditions();
  const ok = Object.values(postconditions).every((rows) => rows.length === 0);
  return { orders: orders.length, evidenceRead, evidenceWritten, decisions, shortfalls, postconditions, ok };
}
