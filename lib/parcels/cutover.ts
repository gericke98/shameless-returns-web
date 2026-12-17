import "server-only";
// F4-4a §6 + R3-2/R3-3: the cutover to parcel registrations, as functions the
// script (scripts/cutover-registrations.ts) runs and the tests drive on PGlite.
//
// F4 cutover B6 (plan 2026-12-16 R2-1, Rev 3 D1-A): split by REAL schema
// dependency into phases, each run at its own boundary of the runbook
// (lib/cutover/runbook.ts) and reading/writing ONLY the schema that exists
// there — no caught undefined tables, no column sniffing:
//
//   import    AFTER drizzle/0018, BEFORE 0019: census, Shopify/Amphora/label
//             evidence, snapshot + notification history (verbatim, unbound),
//             legacy SELF attempts, every pending decision through the
//             HISTORICAL IMPORT writer (lib/parcels/legacyParcel.ts
//             importLegacyParcel: no language, no stock hold), shortfall
//             binding. Gate: postconditions b–h (f is what 0019 validates).
//   payments  AFTER drizzle/0023: each order's frozen PaymentIntent read at
//             Stripe by id and stored (the `stripe_payment` evidence kind
//             exists from 0020); the census sheet's `payment` and
//             `notification` columns are bound by `registration-ops bind`
//             (needs 0020's binding columns and 0023's relation). Gate: j, k.
//   final     AFTER every migration, the residual decisions and the stock
//             backfill: EVERY postcondition a–l, read-only, before activation
//             (l, Rev 4 A7: mapped notification history bound or disposed —
//             the `notification` kind exists from drizzle/0037).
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
//   payments     (Q1) each order's frozen PaymentIntent read at Stripe BY ID,
//                stored as evidence; the census sheet's `payment` column binds
//                it (or an evidenced no-payment) to a legacy submission.
//   history      (Q4) the census sheet's `notification` column binds an
//                order's notification history to a registration; a mapped
//                key becomes ONE `historical` effect (LEGACY_TRACKING_KEYS).
//   postconditions a–l: SQL, every one must return zero rows; (i) reads the
//                persisted residual census (residual_census), never a file.
//   ops items    unbound Stripe payments, unmapped / unbound (undisposed)
//                notification history, legacy SELF returns awaiting tracking
//                (A3): listed for a person, nothing sent. Unbound MAPPED
//                history also blocks at final (l) until bound or disposed.
//
// Providers are injected: the script passes the real Shopify/Amphora reads,
// the tests pass fakes. `write: false` (the default) reads and reports and
// writes nothing.
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { ListedReturn } from "@/lib/server/amphoraListing";
import type { SystemTarget } from "@/lib/server/identity";
import { paymentTaken, settlementEligible } from "@/lib/submissionStates";
import { milestoneKey, type JourneyMilestone } from "@/lib/registrationFacts";
import { acceptTrackingNumber } from "@/lib/trackingNumber";
import type { TrackingKey } from "@/lib/trackingUpdate";
import { importLegacyParcel, recordLegacyParcel, type ManifestLine } from "./legacyParcel";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type ShopifyReturnRead = { id: string; status: string; lines: ManifestLine[] };
/** A PaymentIntent as Stripe answered a read BY ID — the evidence a legacy payment binding cites. */
export type StripePaymentRead = {
  id: string;
  status: string;
  amount: number;
  amountReceived: number;
  currency: string;
  created: number;
  metadata: Record<string, string>;
};
/** The import phase's reads (after drizzle/0018). */
export type ImportProviders = {
  /** Every Shopify return of the order (all pages), each with its manifest; or why it could not be read. */
  orderReturns(orderGid: string): Promise<{ ok: true; returns: ShopifyReturnRead[] } | { ok: false; error: string }>;
  /** Complete reads (lib/server/amphoraListing.ts): every page, or a thrown typed failure. */
  amphoraByOrderNames(names: string[]): Promise<ListedReturn[]>;
  amphoraByIds(ids: string[]): Promise<ListedReturn[]>;
};
/** The payments phase's read (after drizzle/0023). */
export type PaymentProviders = {
  /** Stripe's PaymentIntent, read by its id (Q1); or why it could not be read. */
  paymentIntent(id: string): Promise<{ ok: true; intent: StripePaymentRead } | { ok: false; error: string }>;
};
export type CutoverProviders = ImportProviders & PaymentProviders;

export const orderGidOf = (orderId: string) => `gid://shopify/Order/${orderId}`;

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

export type EvidenceItem = {
  orderId: string;
  kind: "shopify_return" | "amphora_record" | "label" | "order_returns" | "stripe_payment";
  id: string;
  payload: unknown;
};

/**
 * Read one order's parcel evidence (import phase: Shopify returns, Amphora
 * records, labels). Throws when a read the decision depends on fails: no
 * partial census.
 */
export async function readEvidence(
  providers: ImportProviders,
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

/**
 * Q1, payments phase (after drizzle/0020 admits the `stripe_payment` evidence
 * kind): the order's frozen PaymentIntent (orders.stripe_payment_intent, no
 * writer since F4-2), read at Stripe by id. Unreadable → no partial census.
 */
export async function readPaymentEvidence(providers: PaymentProviders, order: { id: string }): Promise<EvidenceItem[]> {
  const [paid] = rowsOf(await readQuery(sql`SELECT stripe_payment_intent FROM orders WHERE id = ${order.id}`));
  if (!paid?.stripe_payment_intent) return [];
  const intent = String(paid.stripe_payment_intent);
  const read = await providers.paymentIntent(intent);
  if (!read.ok) throw new Error(`order ${order.id}: Stripe PaymentIntent ${intent} unreadable (${read.error})`);
  if (read.intent.id !== intent) throw new Error(`order ${order.id}: Stripe answered ${read.intent.id} for ${intent}`);
  return [{ orderId: order.id, kind: "stripe_payment", id: intent, payload: read.intent }];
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
                                'tracking_verified_at', o.tracking_verified_at, 'tracking_verified_by', o.tracking_verified_by,
                                'stripe_payment_intent', o.stripe_payment_intent),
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
 *
 * R4-7/R4-9: the locator is input like a customer's: stored in its LOCATOR form
 * (lib/trackingNumber, separators kept), and an order whose locator holds a character a
 * tracking number cannot is NOT recorded — postcondition (g) lists it and the
 * census decides it by hand. Every attempt is `auto_check = false` (the
 * column's default, 17track R4-2): the cron re-checks only portal submits.
 */
export async function recordSelfAttempts(job: SystemTarget, orderIds: readonly string[]): Promise<void> {
  for (const orderId of orderIds) {
    const [order] = rowsOf(await readQuery(sql`SELECT locator FROM orders WHERE id = ${orderId} AND locator IS NOT NULL`));
    if (!order) continue;
    const raw = String(order.locator);
    const locator = acceptTrackingNumber(raw);
    if (locator === null) {
      console.warn(`[cutover] order ${orderId}: SELF locator ${JSON.stringify(raw)} is not an acceptable tracking number; left for postcondition (g)`);
      continue;
    }
    await writeDb(job).execute(sql`
      INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, submitted_at, decided_at, source)
      SELECT COALESCE(o.tracking_submission_id, gen_random_uuid()), sh.id, ${locator}::text, o.carrier, COALESCE(o.carrier_url, ''),
             CASE WHEN o.tracking_verified_at IS NOT NULL THEN 'verified' ELSE 'submitted' END,
             CASE WHEN o.tracking_verified_at IS NOT NULL THEN o.tracking_verified_by END,
             COALESCE(o.tracking_submitted_at, o.tracking_verified_at, o.return_submitted_at),
             o.tracking_verified_at,
             CASE WHEN o.tracking_submission_id IS NULL THEN 'amphora_override' ELSE 'legacy_order' END
        FROM orders o
        JOIN return_shipments sh ON sh.order_id = o.id AND sh.method = 'SELF' AND sh.cancelled_at IS NULL
       WHERE o.id = ${orderId} AND o.return_method = 'SELF' AND o.locator = ${raw} AND o.carrier IS NOT NULL
         AND (o.tracking_submission_id IS NOT NULL
              OR (o.tracking_verified_by = 'amphora' AND o.tracking_verified_at IS NOT NULL))
         AND COALESCE(o.tracking_submitted_at, o.tracking_verified_at, o.return_submitted_at) IS NOT NULL
         AND (SELECT count(*) FROM return_shipments x
               WHERE x.order_id = o.id AND x.method = 'SELF' AND x.cancelled_at IS NULL) = 1
         AND NOT EXISTS (SELECT 1 FROM tracking_attempts t WHERE t.shipment_id = sh.id)`);
  }
}

/**
 * Every decision with no registration yet, through the HISTORICAL IMPORT
 * writer (each its own transaction) — the import phase, before drizzle/0019.
 */
export async function importPendingDecisions(job: SystemTarget, only?: string): Promise<Array<{ decisionId: string; outcome: string }>> {
  return pendingDecisions(job, importLegacyParcel, only);
}

/** The same through the LIVE writer (final schema): `registration-ops record` after the cutover. */
export async function recordPendingDecisions(job: SystemTarget, only?: string): Promise<Array<{ decisionId: string; outcome: string }>> {
  return pendingDecisions(job, recordLegacyParcel, only);
}

async function pendingDecisions(
  job: SystemTarget,
  writer: typeof recordLegacyParcel,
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
    const result = await writer(job as any, String(d.id));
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

// ── Q1: legacy payment ownership, a human binding on evidence ─────────────

/** What a refused binding statement says (assert_true → RG001); anything else is a real error. */
const refusal = (error: any): string | null => {
  const pg = error?.cause?.code ? error.cause : error;
  if (pg?.code === "RG001") return String(pg.message);
  if (pg?.code === "23514") return `${pg.constraint ?? "a CHECK"} (${pg.message})`;
  return null;
};

/**
 * R1 round 2 (P1-3): a binding's outcome, typed — a refusal is data, never a
 * string to match.
 */
export type BindingOutcome = { ok: true; text: string } | { ok: false; refusal: string };

/** The refusal a verdict expression returns now (null: the write would proceed). Read-only. */
async function verdictNow(verdict: SQL): Promise<string | null> {
  const [row] = rowsOf(await readQuery(sql`SELECT ${verdict} AS v`));
  return row?.v ? String(row.v) : null;
}
/** The same verdict asserted inside the write, after its rows are locked. */
const assertVerdict = (verdict: SQL) => sql`SELECT assert_true(x.v IS NULL, coalesce(x.v, '')) FROM (SELECT ${verdict} AS v) x`;

/**
 * R1 round 2 (P2-2): THE refusal predicate of a payment binding — what
 * `bindLegacyPayment` refuses, as one SQL expression (null: it would bind or
 * is already bound the same way). The dry run reads it; the write asserts it
 * after locking the submission, so both decide the same.
 */
export function paymentBindingVerdict(input: { orderId: string; submissionId: string; payment: string }): SQL {
  const sid = input.submissionId;
  const sub = sql`
    SELECT s.id, s.payment_id, s.payment_provenance FROM return_submissions s
     WHERE s.id = ${sid}::uuid AND s.order_id = ${input.orderId}
       AND EXISTS (SELECT 1 FROM registration_links k WHERE k.submission_id = s.id AND k.order_id = s.order_id)`;
  return sql`(
    WITH sub AS (${sub})
    SELECT CASE
      WHEN (SELECT count(*) FROM sub) <> 1 THEN ${`payment-no-such-legacy-submission:${sid}`}
      ${
        input.payment === "free"
          ? sql`WHEN EXISTS (SELECT 1 FROM sub WHERE sub.payment_provenance IS NOT NULL AND sub.payment_provenance <> 'free')
                THEN ${`payment-bound-otherwise:${sid}`}`
          : sql`WHEN NOT EXISTS (SELECT 1 FROM cutover_evidence e
                                  WHERE e.subject_kind = 'stripe_payment' AND e.subject_id = ${input.payment}
                                    AND e.order_id = ${input.orderId} AND e.payload ->> 'status' = 'succeeded')
                THEN ${`payment-no-succeeded-stripe-evidence:${input.payment}`}
                WHEN EXISTS (SELECT 1 FROM sub WHERE sub.payment_provenance IS NOT NULL
                               AND sub.payment_id IS DISTINCT FROM (SELECT p.id FROM order_payments p
                                                                     WHERE p.stripe_payment_intent = ${input.payment}
                                                                       AND p.order_id = ${input.orderId}))
                THEN ${`payment-bound-otherwise:${sid}`}`
      }
    END)`;
}

/** The dry run's decision for a payment binding: exactly the write's. */
export const paymentBindingRefusal = (input: { orderId: string; submissionId: string; payment: string }) =>
  verdictNow(paymentBindingVerdict(input));

/**
 * F4 (Codex review 35f2719): the census sheet's `payment` decision for ONE
 * legacy submission, named by its id (a `submission` row of the sheet) —
 * never resolved through its Shopify return, which legacy reconstruction
 * splits into one submission per return × tender. Several submissions may
 * bind the same payment (one `order_payments` row). One statement:
 *   `<PaymentIntent id>`  the order's payment as Stripe answered the read by
 *                         id (cutover_evidence `stripe_payment`, succeeded):
 *                         one `order_payments` row per intent (shared by
 *                         every submission bound to it), `payment_id` set;
 *   `free`                evidenced no-payment: `payment_provenance='free'`.
 * Who bound it and on what evidence is stored on the submission. A
 * submission already bound to the same payment is a no-op; bound to another,
 * or the evidence absent / not succeeded, refuses and writes nothing.
 */
export async function bindLegacyPayment(
  job: SystemTarget,
  input: { orderId: string; submissionId: string; payment: string; by: string; evidence: Record<string, unknown> }
): Promise<BindingOutcome> {
  if (!input.by.trim()) throw new Error("a payment binding names who decided it");
  const sub = sql`
    sub AS (
      SELECT s.id, s.payment_id, s.payment_provenance FROM return_submissions s
       WHERE s.id = ${input.submissionId}::uuid AND s.order_id = ${input.orderId}
         AND EXISTS (SELECT 1 FROM registration_links k WHERE k.submission_id = s.id AND k.order_id = s.order_id)
       FOR UPDATE)`;
  const one = sql`assert_true((SELECT count(*) FROM sub) = 1, ${`payment-no-such-legacy-submission:${input.submissionId}`})`;
  const statement =
    input.payment === "free"
      ? sql`
          WITH ${sub},
          upd AS (
            UPDATE return_submissions s
               SET payment_provenance = 'free', payment_bound_by = ${input.by},
                   payment_evidence = ${JSON.stringify({ ...input.evidence, decision: "free" })}::jsonb
              FROM sub WHERE s.id = sub.id AND sub.payment_provenance IS NULL
            RETURNING s.id)
          SELECT ${one},
                 assert_true(EXISTS (SELECT 1 FROM upd) OR EXISTS (SELECT 1 FROM sub WHERE sub.payment_provenance = 'free'),
                             ${`payment-bound-otherwise:${input.submissionId}`})`
      : sql`
          WITH ${sub},
          ev AS (
            SELECT e.payload FROM cutover_evidence e
             WHERE e.subject_kind = 'stripe_payment' AND e.subject_id = ${input.payment} AND e.order_id = ${input.orderId}
               AND e.payload ->> 'status' = 'succeeded'),
          ins AS (
            INSERT INTO order_payments (order_id, stripe_payment_intent, provenance, evidence)
            SELECT ${input.orderId}, ${input.payment}, 'legacy_evidence',
                   jsonb_build_object('source', 'cutover_evidence:stripe_payment', 'stripe', ev.payload)
              FROM ev WHERE (SELECT count(*) FROM sub) = 1
            ON CONFLICT (stripe_payment_intent) DO NOTHING
            RETURNING id),
          pay AS (
            SELECT id FROM ins
            UNION ALL
            SELECT p.id FROM order_payments p WHERE p.stripe_payment_intent = ${input.payment} AND p.order_id = ${input.orderId}),
          upd AS (
            UPDATE return_submissions s
               SET payment_id = (SELECT id FROM pay LIMIT 1), payment_provenance = 'paid', payment_bound_by = ${input.by},
                   payment_evidence = ${JSON.stringify({ ...input.evidence, decision: "paid", stripePaymentIntent: input.payment })}::jsonb
              FROM sub WHERE s.id = sub.id AND sub.payment_provenance IS NULL AND EXISTS (SELECT 1 FROM ev)
                         AND EXISTS (SELECT 1 FROM pay)
            RETURNING s.id, s.payment_id),
          -- R3-1 (change-method B1): the bound payment is the submission's
          -- original row of the authoritative relation, in this statement.
          sp AS (
            INSERT INTO submission_payments (submission_id, payment_id, order_id, role)
            SELECT upd.id, upd.payment_id, ${input.orderId}, 'original' FROM upd
            RETURNING 1)
          SELECT ${one},
                 assert_true(EXISTS (SELECT 1 FROM ev), ${`payment-no-succeeded-stripe-evidence:${input.payment}`}),
                 assert_true(EXISTS (SELECT 1 FROM upd) OR EXISTS (SELECT 1 FROM sub JOIN pay ON pay.id = sub.payment_id),
                             ${`payment-bound-otherwise:${input.submissionId}`})`;
  try {
    await writeDb(job).transact([
      sql`SELECT id FROM return_submissions WHERE id = ${input.submissionId}::uuid FOR UPDATE`,
      assertVerdict(paymentBindingVerdict(input)),
      statement,
    ]);
    return { ok: true, text: input.payment === "free" ? "free" : `paid ${input.payment}` };
  } catch (error) {
    const refused = refusal(error);
    if (refused) return { ok: false, refusal: refused };
    throw error;
  }
}

// ── Q4: legacy notification history → milestones ─────────────────────────

/**
 * EVERY legacy `orders.last_tracking_key` value the old tracking code wrote
 * (lib/trackingUpdate.ts `TrackingKey`; `satisfies` makes a value added
 * there fail to compile here), mapped to what it told the customer in the
 * new vocabulary: a journey milestone, or an incident. A stored value not in
 * this map is UNMAPPED: its row stays raw evidence, suppresses nothing, and
 * is an ops item.
 */
export const LEGACY_TRACKING_KEYS = {
  accepted: { kind: "journey", milestone: "collection" },
  in_transit: { kind: "journey", milestone: "in_transit" },
  received: { kind: "journey", milestone: "received" },
  problem: { kind: "incident" },
} as const satisfies Record<TrackingKey, { kind: "journey"; milestone: JourneyMilestone } | { kind: "incident" }>;

export const isMappedTrackingKey = (key: string): key is TrackingKey => Object.hasOwn(LEGACY_TRACKING_KEYS, key);

/** The mapped keys, as a SQL set (`n.key IN ${MAPPED_KEYS}`). */
const MAPPED_KEYS = sql`(SELECT jsonb_array_elements_text(${JSON.stringify(Object.keys(LEGACY_TRACKING_KEYS))}::jsonb))`;

/**
 * Rev 4 A7 (drizzle/0037): a history row an operator disposed as unbindable.
 * Read through `subject_id`, which 0037's target CHECK ties to
 * `notification_order_id`, so readers at the 0018 boundary (the import's ops
 * items, the binding) need no column 0018 lacks.
 */
const notificationDisposed = (orderId: SQL) =>
  sql`EXISTS (SELECT 1 FROM parcel_dispositions d WHERE d.subject_kind = 'notification' AND d.subject_id = ${orderId})`;

/**
 * The census sheet's `notification` confirmation → the order's notification
 * history bound to ONE registration (`bound_by`/`bound_at`), and, for a mapped
 * key, ONE effect in state `historical` with the mapped key — a journey
 * milestone's `milestone:<name>`, or an incident at the registration's current
 * `fact_version` (the state the customer was told about; a later
 * NULL → exception refresh is a new incident). One statement: a history row
 * bound to another registration, or a milestone of that key already planned
 * and not historical/confirmed, refuses and writes nothing. Re-running is a
 * no-op.
 */
/**
 * R1 round 2 (P2-2): THE refusal predicate of a notification binding — what
 * `bindNotificationHistory` refuses, as one SQL expression (null: it would
 * bind, or is already bound to this registration). Read by the dry run,
 * asserted by the write after it locks the history row.
 */
export function notificationBindingVerdict(input: { orderId: string; registrationId: string; key: string }): SQL {
  const mapped = isMappedTrackingKey(input.key) ? LEGACY_TRACKING_KEYS[input.key] : null;
  const reg = sql`${input.registrationId}::uuid`;
  const commandKey = !mapped
    ? null
    : mapped.kind === "journey"
      ? sql`${milestoneKey(mapped.milestone)}::text`
      : sql`'incident:' || (SELECT r.fact_version::text FROM parcel_registrations r WHERE r.id = ${reg})`;
  return sql`(SELECT CASE
    WHEN ${notificationDisposed(sql`${input.orderId}`)} THEN ${`history-disposed:${input.orderId}`}
    WHEN NOT EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.id = ${reg} AND r.order_id = ${input.orderId})
      OR NOT EXISTS (SELECT 1 FROM notification_history n
                      WHERE n.order_id = ${input.orderId} AND n.key = ${input.key}
                        AND (n.registration_id IS NULL OR n.registration_id = ${reg}))
      THEN ${`history-not-bindable:${input.orderId}`}
    ${
      commandKey
        ? sql`WHEN EXISTS (SELECT 1 FROM shipment_effects e
                            WHERE e.registration_id = ${reg} AND e.command_key = ${commandKey}
                              AND e.state NOT IN ('historical', 'confirmed'))
      THEN ${`history-milestone-already-planned:${input.orderId}`}`
        : sql``
    }
  END)`;
}

/** The dry run's decision for a notification binding: exactly the write's. */
export const notificationBindingRefusal = (input: { orderId: string; registrationId: string; key: string }) =>
  verdictNow(notificationBindingVerdict(input));

export async function bindNotificationHistory(
  job: SystemTarget,
  input: { orderId: string; registrationId: string; key: string; by: string }
): Promise<BindingOutcome> {
  if (!input.by.trim()) throw new Error("a notification binding names who decided it");
  const mapped = isMappedTrackingKey(input.key) ? LEGACY_TRACKING_KEYS[input.key] : null;
  const commandKey = !mapped
    ? null
    : mapped.kind === "journey"
      ? sql`${milestoneKey(mapped.milestone)}::text`
      : sql`'incident:' || reg.fact_version::text`;
  // Rev 4 A7: the history row is locked first, in its own statement, so this
  // statement's fresh snapshot sees a disposition committed by
  // `dispose-notification` (which takes the same lock): a row is bound XOR disposed.
  const lock = sql`SELECT order_id FROM notification_history WHERE order_id = ${input.orderId} FOR UPDATE`;
  const statement = sql`
    WITH reg AS (
      SELECT r.id, r.order_id, r.fact_version FROM parcel_registrations r
       WHERE r.id = ${input.registrationId} AND r.order_id = ${input.orderId}
       FOR UPDATE),
    bound AS (
      UPDATE notification_history n SET registration_id = reg.id, bound_by = ${input.by}, bound_at = now()
        FROM reg
       WHERE n.order_id = reg.order_id AND n.key = ${input.key} AND n.registration_id IS NULL
         AND NOT ${notificationDisposed(sql`n.order_id`)}
      RETURNING n.order_id, n.key, n.locator, n.nudge_stage, n.copied_at),
    already AS (
      SELECT n.order_id, n.key, n.locator, n.nudge_stage, n.copied_at FROM notification_history n, reg
       WHERE n.order_id = reg.order_id AND n.key = ${input.key} AND n.registration_id = reg.id),
    h AS (SELECT * FROM bound UNION ALL SELECT * FROM already)
    ${
      commandKey
        ? sql`,
    ins AS (
      -- outcome_at: when this outcome became KNOWN to the lifecycle (the
      -- binding); the legacy record never stamped the send itself.
      INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, state, outcome_at, evidence)
      SELECT reg.id, reg.order_id, 'notify', ${commandKey}, 'historical', now(),
             jsonb_build_object('source', 'notification_history', 'legacy_key', h.key, 'locator', h.locator,
                                'nudge_stage', h.nudge_stage, 'copied_at', h.copied_at, 'bound_by', ${input.by}::text)
        FROM reg, h
      ON CONFLICT (registration_id, command_key) WHERE registration_id IS NOT NULL DO NOTHING
      RETURNING id)
    SELECT assert_true(NOT ${notificationDisposed(sql`${input.orderId}`)}, ${`history-disposed:${input.orderId}`}),
           assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`}),
           assert_true(EXISTS (SELECT 1 FROM ins)
                       OR EXISTS (SELECT 1 FROM shipment_effects e, reg
                                   WHERE e.registration_id = reg.id AND e.command_key = ${commandKey}
                                     AND e.state IN ('historical', 'confirmed')),
                       ${`history-milestone-already-planned:${input.orderId}`})`
        : sql`
    SELECT assert_true(NOT ${notificationDisposed(sql`${input.orderId}`)}, ${`history-disposed:${input.orderId}`}),
           assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`})`
    }`;
  try {
    await writeDb(job).transact([lock, assertVerdict(notificationBindingVerdict(input)), statement]);
    return {
      ok: true,
      text: mapped ? `bound (${mapped.kind === "journey" ? milestoneKey(mapped.milestone) : "incident"} historical)` : "bound (unmapped: raw, ops item)",
    };
  } catch (error) {
    const refused = refusal(error);
    if (refused) return { ok: false, refusal: refused };
    throw error;
  }
}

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
  j: {
    what: "payment ownership (Q1): a submission in a paid state with neither a payment nor an evidenced no-payment; an order's frozen PaymentIntent with no Stripe evidence",
    query: () => sql`
      SELECT 'paid-state submission with no payment and not free' AS problem, s.id::text AS id FROM return_submissions s
       WHERE ${paymentTaken(sql`s`)} AND s.payment_id IS NULL AND s.payment_provenance IS DISTINCT FROM 'free'
      UNION ALL
      SELECT 'snapshot PaymentIntent with no Stripe evidence', o.order_id FROM order_return_snapshots o
       WHERE o.order_columns ->> 'stripe_payment_intent' IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM cutover_evidence e
                          WHERE e.subject_kind = 'stripe_payment' AND e.subject_id = o.order_columns ->> 'stripe_payment_intent')`,
  },
  k: {
    what: "payment relation (change-method R3-1): a submission's payment_id without its original submission_payments row, or an original row that is not its payment_id",
    query: () => sql`
      SELECT 'payment_id without its original row' AS problem, s.id::text AS id FROM return_submissions s
       WHERE s.payment_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM submission_payments sp
                          WHERE sp.submission_id = s.id AND sp.payment_id = s.payment_id AND sp.role = 'original')
      UNION ALL
      SELECT 'original row that is not the payment_id', sp.submission_id::text FROM submission_payments sp
        JOIN return_submissions s ON s.id = sp.submission_id
       WHERE sp.role = 'original' AND s.payment_id IS DISTINCT FROM sp.payment_id`,
  },
  l: {
    what: "notification history (Q4; Rev 4 A7, drizzle/0037): a mapped key neither bound to a registration nor disposed as unbindable (registration-ops dispose-notification), or a row both bound and disposed",
    query: () => sql`
      SELECT 'mapped notification neither bound nor disposed' AS problem, n.order_id AS id FROM notification_history n
       WHERE n.key IN ${MAPPED_KEYS} AND n.registration_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM parcel_dispositions d
                          WHERE d.subject_kind = 'notification' AND d.notification_order_id = n.order_id)
      UNION ALL
      -- R1 round 2 (P2-1): a contradiction — bound AND disposed (0037's
      -- triggers refuse it; the gate refuses it too, whatever wrote it).
      SELECT 'notification both bound and disposed', n.order_id FROM notification_history n
       WHERE n.registration_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM parcel_dispositions d
                      WHERE d.subject_kind = 'notification' AND d.notification_order_id = n.order_id)`,
  },
};

/**
 * Which postconditions each phase gates on (D1-A): only those whose schema
 * exists at the phase's boundary and whose population that phase completes.
 *   import    b–h: the parcels, their links and lines, the shortfall binding
 *             0019 validates (f), snapshots, attempts and history — all
 *             drizzle/0018 schema. (a) and (i) wait for the residual
 *             decisions, which write admissions and holds (0029/0031).
 *   payments  j, k: payment ownership (0020) and its relation (0023).
 *   final     every one, before activation; (l) only here — an unbindable
 *             notification's disposition needs drizzle/0037.
 */
export const PHASE_POSTCONDITIONS = {
  import: ["b", "c", "d", "e", "f", "g", "h"],
  payments: ["j", "k"],
  final: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"],
} as const satisfies Record<string, ReadonlyArray<keyof typeof POSTCONDITIONS>>;
export type CutoverPhase = keyof typeof PHASE_POSTCONDITIONS;

/**
 * What a person must look at, listed, never sent and never blocking:
 *   unmappedHistory      notification history whose key is not in
 *                        LEGACY_TRACKING_KEYS (raw, suppresses nothing — Q4);
 *   unboundHistory       mapped history no human bound to a registration;
 *   legacySelfAwaitingTracking  A3: legacy SELF returns the frozen order shows
 *                        submitted with no tracking, whose live SELF shipment
 *                        has no tracking attempt — no automatic email.
 * Nudge-only history (no key) has no consumer (A3) and stays raw evidence.
 * drizzle/0018 schema only (the import phase).
 */
export async function importOpsItems(): Promise<Record<string, any[]>> {
  const mapped = MAPPED_KEYS;
  return {
    unmappedHistory: rowsOf(
      await readQuery(sql`
        SELECT n.order_id, n.key, n.locator, n.registration_id FROM notification_history n
         WHERE n.key IS NOT NULL AND n.key NOT IN ${mapped}
         ORDER BY n.order_id`)
    ),
    unboundHistory: rowsOf(
      await readQuery(sql`
        SELECT n.order_id, n.key, n.locator FROM notification_history n
         WHERE n.key IN ${mapped} AND n.registration_id IS NULL AND NOT ${notificationDisposed(sql`n.order_id`)}
         ORDER BY n.order_id`)
    ),
    legacySelfAwaitingTracking: rowsOf(
      await readQuery(sql`
        SELECT o.order_id, sh.submission_id, sh.registration_id, sh.id AS shipment_id,
               o.order_columns ->> 'return_submitted_at' AS return_submitted_at,
               o.order_columns ->> 'tracking_nudge_stage' AS nudge_stage
          FROM order_return_snapshots o
          JOIN return_shipments sh ON sh.order_id = o.order_id AND sh.method = 'SELF' AND sh.cancelled_at IS NULL
          JOIN return_submissions s ON s.id = sh.submission_id AND s.provenance = 'legacy' AND ${settlementEligible(sql`s`)}
         WHERE o.order_columns ->> 'return_method' = 'SELF'
           AND o.order_columns ->> 'return_submitted_at' IS NOT NULL
           AND o.order_columns ->> 'tracking_submitted_at' IS NULL
           AND NOT EXISTS (SELECT 1 FROM tracking_attempts t WHERE t.shipment_id = sh.id)
         ORDER BY o.order_id`)
    ),
  };
}

/** Q1, payments phase (0020 + 0023 schema): a succeeded Stripe payment no submission owns. Listed, never blocking. */
export async function paymentOpsItems(): Promise<Record<string, any[]>> {
  return {
    unboundPayments: rowsOf(
      await readQuery(sql`
        SELECT e.order_id, e.subject_id AS stripe_payment_intent, e.payload ->> 'amount' AS amount, e.payload ->> 'currency' AS currency
          FROM cutover_evidence e
         WHERE e.subject_kind = 'stripe_payment' AND e.payload ->> 'status' = 'succeeded'
           AND NOT EXISTS (SELECT 1 FROM order_payments p
                            JOIN submission_payments sp ON sp.payment_id = p.id
                           WHERE p.stripe_payment_intent = e.subject_id)
         ORDER BY e.order_id`)
    ),
  };
}

/** The postconditions one phase gates on, each read on its own. */
export async function checkPostconditions(phase: CutoverPhase): Promise<Record<string, any[]>> {
  const out: Record<string, any[]> = {};
  for (const key of PHASE_POSTCONDITIONS[phase]) out[key] = rowsOf(await readQuery(POSTCONDITIONS[key].query()));
  return out;
}

export type PhaseReport = {
  phase: CutoverPhase;
  orders: number;
  evidenceRead: number;
  evidenceWritten: number;
  /** Import phase: each pending decision's outcome through the historical import writer. */
  decisions: Array<{ decisionId: string; outcome: string }>;
  /** Import phase: open shortfalls bound by their stored Amphora id, and the rest. */
  shortfalls: { bound: number; unmatched: string[] } | null;
  postconditions: Record<string, any[]>;
  /** Listed for a person; they never block the cutover. */
  opsItems: Record<string, any[]>;
  ok: boolean;
};

const verdict = (postconditions: Record<string, any[]>) => Object.values(postconditions).every((rows) => rows.length === 0);

/**
 * IMPORT phase — after drizzle/0018, before 0019. `write: false` reads
 * Shopify/Amphora and reports; it writes nothing.
 */
export async function runRegistrationImport(
  job: SystemTarget,
  providers: ImportProviders,
  opts: { write: boolean; order?: string }
): Promise<PhaseReport> {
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
    decisions = await importPendingDecisions(job, opts.order);
    await recordSelfAttempts(job, orders.map((o) => o.id));
    shortfalls = await bindOpenShortfalls(job);
  } else {
    shortfalls.unmatched = rowsOf(
      await readQuery(sql`SELECT id FROM receipt_shortfalls WHERE registration_id IS NULL AND resolved_at IS NULL ORDER BY id`)
    ).map((r) => String(r.id));
  }
  const postconditions = await checkPostconditions("import");
  return {
    phase: "import", orders: orders.length, evidenceRead, evidenceWritten, decisions, shortfalls, postconditions,
    opsItems: await importOpsItems(), ok: verdict(postconditions),
  };
}

/**
 * PAYMENTS phase — after drizzle/0023: every census order's frozen
 * PaymentIntent read at Stripe by id and stored write-once; then j and k.
 * The bindings themselves are the operator's (`registration-ops bind`).
 */
export async function runPaymentEvidence(
  job: SystemTarget,
  providers: PaymentProviders,
  opts: { write: boolean; order?: string }
): Promise<PhaseReport> {
  const orders = await censusOrders(opts.order);
  const items: EvidenceItem[] = [];
  for (const order of orders) items.push(...(await readPaymentEvidence(providers, order)));
  const evidenceWritten = opts.write ? await storeEvidence(job, items) : 0;
  const postconditions = await checkPostconditions("payments");
  return {
    phase: "payments", orders: orders.length, evidenceRead: items.length, evidenceWritten, decisions: [], shortfalls: null,
    postconditions, opsItems: await paymentOpsItems(), ok: verdict(postconditions),
  };
}

/** FINAL phase — read-only, after every migration, the residual decisions and the stock backfill. */
export async function checkFinal(): Promise<PhaseReport> {
  const postconditions = await checkPostconditions("final");
  return {
    phase: "final", orders: 0, evidenceRead: 0, evidenceWritten: 0, decisions: [], shortfalls: null, postconditions,
    opsItems: { ...(await importOpsItems()), ...(await paymentOpsItems()) }, ok: verdict(postconditions),
  };
}
