import "server-only";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
// F4-4a §6 + R3-2/R3-3: the cutover to parcel registrations, as functions the
// script (scripts/cutover-registrations.ts) runs and the tests drive on PGlite.
//
// F4 cutover B6 (plan 2026-12-16 R2-1, Rev 3 D1-A): split by REAL schema
// dependency into phases, each run at its own boundary of the runbook
// (lib/cutover/runbook.ts) and reading/writing ONLY the schema that exists
// there — no caught undefined tables, no column sniffing:
//
//   import    AFTER drizzle/0018, BEFORE 0019 (Rev 5): the CAPTURE — census,
//             Shopify/Amphora/label evidence, snapshot + notification
//             history (verbatim, unbound), one transaction per order. Records
//             no decision. Gate: every census order captured, none failed.
//   record    after the decisions, BEFORE 0019: legacy SELF attempts, every
//             pending decision through the HISTORICAL IMPORT writer
//             (lib/parcels/legacyParcel.ts importLegacyParcel: no language,
//             no stock hold), shortfall binding. Gate: b–h (f is what 0019
//             validates).
//   verify    after record, BEFORE 0019, read-only: the captured population
//             against the census now, both ways, and no drift.
//   payments  AFTER drizzle/0023: each order's frozen PaymentIntent read at
//             Stripe by id and stored (the `stripe_payment` evidence kind
//             exists from 0020); the census sheet's `payment` and
//             `notification` columns are bound by `registration-ops bind`
//             (needs 0020's binding columns and 0023's relation). Gate: j, k.
//   final     AFTER every migration, the residual decisions and the stock
//             backfill: EVERY postcondition a–n, read-only, before activation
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
//   postconditions a–n: SQL, every one must return zero rows; (i) reads the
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
import { holdsRow, paymentTaken, settlementEligible, takesTracking } from "@/lib/submissionStates";
import { selfLaneHolds } from "@/lib/lifecycle/selfNotices";
import { milestoneKey, type JourneyMilestone } from "@/lib/registrationFacts";
import { acceptTrackingNumber } from "@/lib/trackingNumber";
import type { TrackingKey } from "@/lib/trackingUpdate";
import { importLegacyParcel, recordLegacyParcel, type ManifestLine } from "./legacyParcel";
import { settledRow } from "@/lib/settlement/settled";
import { amphoraOrderIdFromShopifyId } from "@/lib/server/amphora";
import { canonicalSql, carrierDriftQuery } from "./carrierObservations";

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
  /**
   * Complete reads (lib/server/amphoraListing.ts): every page of every chunk
   * (Rev 5 R5-4: any number of names / ids; the provider chunks at the spec's
   * 50), or a thrown typed failure.
   */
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

/**
 * Rev 5 R5-3 (F-B8-2): an order the old code told the customer about — the
 * exact predicate under which `snapshotOrders` copies notification history.
 */
export const NOTIFIED = (o: SQL) => sql`(${o}.last_tracking_key IS NOT NULL OR COALESCE(${o}.tracking_nudge_stage, 0) > 0)`;

/**
 * THE definition of "an order with return state" (Rev 5 R5-3): a confirmed
 * row, a shipment, a label, a locator, or a notification it sent. The census
 * and postcondition (g) both read it, so no order the gate checks can be left
 * out of the census. A submission that was only abandoned or cancelled is not
 * return state: it left nothing to snapshot.
 */
export const RETURN_STATE = (o: SQL) => sql`(
  EXISTS (SELECT 1 FROM productsorder p WHERE p.order_id = ${o}.id AND p.confirmed = true)
  OR EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.order_id = ${o}.id)
  OR EXISTS (SELECT 1 FROM return_labels l WHERE l.order_id = ${o}.id)
  OR ${o}.locator IS NOT NULL
  OR ${NOTIFIED(o)})`;

/** An order's capture (Rev 5 R5-3a): its `order_returns` item, committed in ONE transaction with everything read for it. */
export const CAPTURED = (orderId: SQL) =>
  sql`EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = 'order_returns' AND e.subject_id = ${orderId} AND e.order_id = ${orderId})`;

/** Every order with any return state. */
export async function censusOrders(only?: string): Promise<Array<{ id: string; orderNumber: string | null }>> {
  return rowsOf(
    await readQuery(sql`
      SELECT o.id, o.order_number FROM orders o
       WHERE ${RETURN_STATE(sql`o`)}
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

/** Why one order could not be captured: typed, so the pass reports it and stores nothing for that order. */
export type CaptureFailure = { orderId: string; reason: "shopify-unreadable" | "no-order-name" | "amphora-by-id-mismatch" | "not-captured" | "capture-conflict" | "left-census"; detail: string };

/** Rev 5 code review (P1-2): an Amphora contradiction no census order can carry — the acquisition is rejected whole. */
export class AmphoraAcquisitionContradiction extends Error {
  constructor(detail: string) {
    super(`Amphora acquisition rejected: ${detail}`);
    this.name = "AmphoraAcquisitionContradiction";
  }
}

/**
 * Rev 5 R5-4a: Amphora for the WHOLE census, in as few reads as the spec
 * allows — every name, then every owned id (the provider chunks at 50).
 * Ownership is the provider's ORDER reference: a record belongs to order X
 * iff its `order_id` is `SHP <X>` (lib/server/amphora.ts
 * amphoraOrderIdFromShopifyId). `external_id` is the RETURN's external id (our
 * Shopify order id before F4, a submission id under F4): it never routes
 * (Codex round 2, D1-A). An order with no name cannot be discovered by name:
 * its capture fails (`no-order-name`), never "no Amphora records". The by-id read (the truth) must answer exactly the ids asked, each
 * with the same owner. Names only discover candidates. A failed listing
 * throws its typed failure (nothing stored); a contradiction fails only its
 * order.
 */
export async function readAmphoraForCensus(
  providers: ImportProviders,
  orders: ReadonlyArray<{ id: string; orderNumber: string | null }>
): Promise<{ byOrder: Map<string, ListedReturn[]>; failed: CaptureFailure[] }> {
  const ownerOf = new Map(orders.map((o) => [amphoraOrderIdFromShopifyId(o.id), o.id] as const));
  const names = Array.from(new Set(orders.flatMap((o) => (o.orderNumber ? [o.orderNumber] : [])))).sort();
  const failed = new Map<string, CaptureFailure>();
  const fail = (orderId: string, detail: string, reason: CaptureFailure["reason"] = "amphora-by-id-mismatch") => {
    if (!failed.has(orderId)) failed.set(orderId, { orderId, reason, detail });
  };
  // Rev 5 code review (P1-2): a contradiction fails EVERY census owner it
  // names; one with no census owner to fail makes the acquisition untrustworthy.
  const contradiction = (records: readonly ListedReturn[], detail: string) => {
    const owners = Array.from(new Set(records.map((r) => ownerOf.get(String(r.order_id))).filter((o): o is string => !!o)));
    if (owners.length === 0) throw new AmphoraAcquisitionContradiction(detail);
    for (const owner of owners) fail(owner, detail);
  };
  for (const o of orders) if (!o.orderNumber) fail(o.id, "orders.order_number is empty", "no-order-name");
  // Every observation of an id, across every name chunk. Equal = structurally
  // equal (node:util isDeepStrictEqual, as the listing reader compares pages).
  const seen = new Map<string, ListedReturn[]>();
  for (const r of names.length ? await providers.amphoraByOrderNames(names) : []) {
    seen.set(String(r.id), [...(seen.get(String(r.id)) ?? []), r]);
  }
  const candidates = new Map<string, ListedReturn>();
  for (const [id, observed] of Array.from(seen.entries())) {
    if (observed.some((r) => !isDeepStrictEqual(r, observed[0]))) {
      // Only a record one of OUR orders could own matters; another order's
      // record listed under one of our names is not ours (owner by order_id).
      if (observed.some((r) => ownerOf.has(String(r.order_id)))) contradiction(observed, `record ${id} differs between two name reads`);
      continue;
    }
    if (ownerOf.has(String(observed[0].order_id))) candidates.set(id, observed[0]);
  }
  const ids = Array.from(candidates.keys()).sort();
  // The by-id read is the truth: it must answer EXACTLY the ids asked, each
  // once (or identically), each with the owner its name read gave.
  const truthSeen = new Map<string, ListedReturn[]>();
  for (const r of ids.length ? await providers.amphoraByIds(ids) : []) {
    truthSeen.set(String(r.id), [...(truthSeen.get(String(r.id)) ?? []), r]);
  }
  for (const [id, observed] of Array.from(truthSeen.entries())) {
    if (!candidates.has(id)) contradiction(observed, `record ${id} answered by id but not asked`);
  }
  const byOrder = new Map<string, ListedReturn[]>();
  for (const id of ids) {
    const asked = candidates.get(id)!;
    const observed = truthSeen.get(id) ?? [];
    if (observed.length === 0) {
      contradiction([asked], `record ${id} missing from its by-id read`);
      continue;
    }
    if (observed.some((r) => !isDeepStrictEqual(r, observed[0]))) {
      contradiction([asked, ...observed], `record ${id} differs between two id reads`);
      continue;
    }
    const r = observed[0];
    if (String(r.order_id) !== String(asked.order_id)) {
      contradiction([asked, r], `record ${id}: order_id ${asked.order_id} by name, ${r.order_id} by id`);
      continue;
    }
    const owner = ownerOf.get(String(r.order_id))!;
    byOrder.set(owner, [...(byOrder.get(owner) ?? []), r]);
  }
  // A failed owner publishes nothing from this acquisition.
  for (const orderId of Array.from(failed.keys())) byOrder.delete(orderId);
  return { byOrder, failed: Array.from(failed.values()) };
}

/**
 * One order's parcel evidence (import phase: Shopify returns, its Amphora
 * records as `readAmphoraForCensus` owned them, labels). The `order_returns`
 * item is LAST: it is the capture marker, stored in the same transaction as
 * the rest (`captureOrder`).
 */
export async function readEvidence(
  providers: ImportProviders,
  order: { id: string; orderNumber: string | null },
  amphora: readonly ListedReturn[]
): Promise<{ ok: true; items: EvidenceItem[] } | { ok: false; failure: CaptureFailure }> {
  const items: EvidenceItem[] = [];
  const shopify = await providers.orderReturns(orderGidOf(order.id));
  if (!shopify.ok) return { ok: false, failure: { orderId: order.id, reason: "shopify-unreadable", detail: shopify.error } };
  for (const r of shopify.returns) {
    // Rev 7 B5: a return with no status is not evidence a decision can use.
    if (!r.status) return { ok: false, failure: { orderId: order.id, reason: "shopify-unreadable", detail: `return ${r.id} answered with no status` } };
    items.push({
      orderId: order.id,
      kind: "shopify_return",
      id: r.id,
      payload: { orderGid: orderGidOf(order.id), status: r.status, lines: r.lines },
    });
  }
  for (const r of amphora) items.push({ orderId: order.id, kind: "amphora_record", id: String(r.id), payload: r });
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
  items.push({ orderId: order.id, kind: "order_returns", id: order.id, payload: { returns: shopify.returns.map((r) => r.id).sort() } });
  return { ok: true, items };
}

/**
 * Rev 5 R5-4b (Codex round 2, D4-A): drift of a CAPTURED order. Stops the
 * cutover on any change of MEMBERSHIP (a Shopify return or Amphora record read
 * now but not captured, or captured but no longer read), OWNERSHIP (the
 * return's order; the Amphora record's `order_id` / `external_id`) or a
 * DECISION-RELEVANT fact (a Shopify manifest; an Amphora record's items, by
 * product, name, SKU and quantity). Excluded, explicitly, only what refresh owns once the
 * registration is live (lib/parcels/refresh.ts): the Amphora status, carrier,
 * carrier number and URL, the `time*` stamps and `quantity_received`.
 *
 * Rev 7 B5: a Shopify return's STATUS is a decision-relevant fact once the
 * return is decided — registered in a parcel (an open or historically closed
 * return travels) or disposed (`closed-without-refund` was decided on
 * CLOSED): the status it was decided on must be the status now. Not before:
 * an undecided return's status decides nothing yet.
 */
export const DRIFT_FACTS = {
  shopify_return: (p: any) => ({
    orderGid: p?.orderGid ?? null,
    lines: [...(p?.lines ?? [])].map((l: any) => [l.returnLineItemId, l.quantity, l.sku]).sort(),
  }),
  amphora_record: (p: any) => ({
    order_id: p?.order_id ?? null,
    external_id: p?.external_id ?? null,
    // Rev 5 code review (P2): the item's whole identity — product, name, SKU, quantity.
    items: [...(p?.items ?? [])].map((i: any) => [i.product_id ?? null, i.name ?? null, i.sku ?? null, String(i.quantity)].map(String)).sort(),
  }),
  // Review 2826ba8 P1-5: a label is captured evidence too — its number and shipment.
  label: (p: any) => ({ trackingNumber: p?.trackingNumber ?? null, shipmentId: p?.shipmentId ?? null }),
} as const;

/**
 * Review 2826ba8 P1-5: what a DISPOSED physical subject was decided on, beyond
 * its identity. No registration's refresh owns a disposed record, so the
 * carrier, carrier number, status and received counts it was decided on must
 * be the ones read now (a never-shipped record that later received is drift).
 */
export const DISPOSED_PHYSICAL_FACTS = {
  amphora_record: (p: any) => ({
    status: p?.internal_status ?? p?.status ?? null,
    carrier: p?.carrier ?? null,
    carrier_number: p?.carrier_number ?? null,
    received: [...(p?.items ?? [])].map((i: any) => [i.product_id ?? null, i.sku ?? null, String(i.quantity_received ?? null)].map(String)).sort(),
  }),
} as const;

export async function evidenceDrift(orderId: string, items: readonly EvidenceItem[]): Promise<string[]> {
  const stored = rowsOf(
    await readQuery(sql`
      SELECT e.subject_kind, e.subject_id, e.payload,
             e.subject_kind = 'shopify_return'
               AND (${subjectRegistrations(sql`e.subject_kind`, sql`e.subject_id`, sql`e.order_id`)} > 0
                    OR EXISTS (SELECT 1 FROM parcel_dispositions x WHERE x.subject_kind = e.subject_kind AND x.subject_id = e.subject_id)) AS decided,
             EXISTS (SELECT 1 FROM parcel_dispositions x WHERE x.subject_kind = e.subject_kind AND x.subject_id = e.subject_id) AS disposed
        FROM cutover_evidence e
       WHERE e.order_id = ${orderId} AND e.subject_kind IN ('shopify_return', 'amphora_record', 'label')`)
  );
  const key = (kind: string, id: string) => `${kind}:${id}`;
  const storedMap = new Map(
    stored.map((r) => [key(String(r.subject_kind), String(r.subject_id)), { decided: r.decided === true, disposed: r.disposed === true, payload: r.payload }])
  );
  const readMap = new Map(
    items
      .filter((i) => i.kind === "shopify_return" || i.kind === "amphora_record" || i.kind === "label")
      .map((i) => [key(i.kind, i.id), { kind: i.kind, payload: i.payload as any }])
  );
  const out: string[] = [];
  for (const k of Array.from(readMap.keys())) if (!storedMap.has(k)) out.push(`new ${k}`);
  for (const k of Array.from(storedMap.keys())) if (!readMap.has(k)) out.push(`vanished ${k}`);
  for (const [k, now] of Array.from(readMap.entries())) {
    const then = storedMap.get(k);
    if (!then) continue;
    const facts = DRIFT_FACTS[now.kind as keyof typeof DRIFT_FACTS];
    if (JSON.stringify(facts(then.payload)) !== JSON.stringify(facts(now.payload))) out.push(`changed ${k}`);
    const disposedFacts = DISPOSED_PHYSICAL_FACTS[now.kind as keyof typeof DISPOSED_PHYSICAL_FACTS];
    if (then.disposed && disposedFacts && JSON.stringify(disposedFacts(then.payload)) !== JSON.stringify(disposedFacts(now.payload))) {
      out.push(`disposed ${k}: the carrier, status or receipt it was decided on changed`);
    }
    if (then.decided && (then.payload?.status ?? null) !== (now.payload?.status ?? null)) {
      out.push(`status ${k}: decided on ${then.payload?.status ?? "(none)"}, now ${now.payload?.status ?? "(none)"}`);
    }
  }
  return out;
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

/**
 * Rev 5 R5-3a: ONE order's capture in ONE transaction — its evidence items,
 * its snapshot and notification history, and its `order_returns` marker — so
 * the marker exists only with everything read for it.
 *
 * Codex r2 B7: a capture is PUBLISHED once, by its marker. Under the order
 * lock, before anything is inserted, an existing publication must be this very
 * capture — the same subjects both ways, each with the same payload, and the
 * same marker — and then nothing is written (0 returned); any other is refused
 * (RG001 `capture-published:<order>`) without extending it.
 */
export async function captureOrder(job: SystemTarget, orderId: string, items: readonly EvidenceItem[]): Promise<number> {
  const subjects = items.filter((i) => i.kind !== "order_returns");
  const marker = items.filter((i) => i.kind === "order_returns");
  if (marker.length !== 1 || marker[0].id !== orderId || items.some((i) => i.orderId !== orderId)) {
    throw new Error(`captureOrder ${orderId}: the items are not one order's capture`);
  }
  const insert = (item: EvidenceItem) => sql`
      INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload)
      VALUES (${item.orderId}, ${item.kind}, ${item.id}, ${JSON.stringify(item.payload)}::jsonb)
      ON CONFLICT (subject_kind, subject_id) DO NOTHING
      RETURNING id`;
  // Rev 5 code review (P1-1): the marker is published only over a COMPLETE,
  // CONSISTENT membership, checked inside the same transaction. Captures of
  // one order are serialized on its orders row; every subject read must be
  // stored under THIS order with THIS payload (a row first stored under
  // another order, or with another payload, refuses the whole capture —
  // nothing of it commits); and no subject of this order may be stored that
  // this read did not see.
  const read = subjects.map((i) => sql`(${i.kind}, ${i.id}, ${JSON.stringify(i.payload)}::jsonb)`);
  const readSet = read.length ? sql`(VALUES ${sql.join(read, sql`, `)}) AS v(kind, id, payload)` : null;
  const subjectInserts = subjects.map(insert);
  const markerInsert = insert(marker[0]);
  const readAll = sql`(VALUES ${sql.join([...read, sql`('order_returns', ${orderId}, ${JSON.stringify(marker[0].payload)}::jsonb)`], sql`, `)}) AS v(kind, id, payload)`;
  const CAPTURE_KINDS = sql`('shopify_return', 'amphora_record', 'label', 'order_returns')`;
  const statements = [
    sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`,
    sql`SELECT assert_true(NOT ${CAPTURED(sql`${orderId}`)} OR NOT EXISTS (
          SELECT 1 FROM ${readAll}
            FULL JOIN (SELECT subject_kind, subject_id, payload FROM cutover_evidence
                        WHERE order_id = ${orderId} AND subject_kind IN ${CAPTURE_KINDS}) e
              ON e.subject_kind = v.kind AND e.subject_id = v.id
           WHERE e.payload IS DISTINCT FROM v.payload OR v.id IS NULL OR e.subject_id IS NULL), ${`capture-published:${orderId}`})`,
    ...subjectInserts,
    ...(readSet
      ? [
          sql`SELECT assert_true(NOT EXISTS (
                SELECT 1 FROM ${readSet}
                  LEFT JOIN cutover_evidence e ON e.subject_kind = v.kind AND e.subject_id = v.id
                 WHERE e.order_id IS DISTINCT FROM ${orderId} OR e.payload IS DISTINCT FROM v.payload), ${`capture-conflict:${orderId}`})`,
        ]
      : []),
    sql`SELECT assert_true(NOT EXISTS (
          SELECT 1 FROM cutover_evidence e
           WHERE e.order_id = ${orderId} AND e.subject_kind IN ('shopify_return', 'amphora_record', 'label')
             ${readSet ? sql`AND NOT EXISTS (SELECT 1 FROM ${readSet} WHERE v.kind = e.subject_kind AND v.id = e.subject_id)` : sql``}), ${`capture-stale-member:${orderId}`})`,
    markerInsert,
    sql`SELECT assert_true(${CAPTURED(sql`${orderId}`)}, ${`capture-marker-conflict:${orderId}`})`,
    ...snapshotStatements(orderId),
  ];
  const results = (await writeDb(job).transact(statements)) as any[];
  return [...subjectInserts, markerInsert].reduce((n, st) => n + rowsOf(results[statements.indexOf(st)]).length, 0);
}

/** The capture conflicts `captureOrder` refuses (RG001), as a typed failure. */
export function captureConflictOf(orderId: string, error: any): CaptureFailure | null {
  const pg = error?.cause?.code ? error.cause : error;
  if (pg?.code !== "RG001") return null;
  return { orderId, reason: "capture-conflict", detail: String(pg.message) };
}

/** The order-level snapshot and notification history statements — each write-once (a rerun changes nothing). */
function snapshotStatements(orderId: string): SQL[] {
  return [
    sql`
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
      ON CONFLICT (order_id) DO NOTHING`,
    // Verbatim, and UNBOUND (Codex F16): which parcel a past notification was
    // about is not inferred from a locator match — no decision binds it here.
    sql`
      INSERT INTO notification_history (order_id, registration_id, key, locator, nudge_stage, source)
      SELECT o.id, NULL::uuid, o.last_tracking_key, o.last_tracking_locator, COALESCE(o.tracking_nudge_stage, 0), 'orders'
        FROM orders o
       WHERE o.id = ${orderId} AND ${NOTIFIED(sql`o`)}
      ON CONFLICT (order_id) DO NOTHING`,
  ];
}

/** The order-level snapshot and notification history, outside a capture (write-once). */
export async function snapshotOrders(job: SystemTarget, orderIds: readonly string[]): Promise<void> {
  for (const orderId of orderIds) await writeDb(job).transact(snapshotStatements(orderId));
}

/** A snapshot column (order_return_snapshots.order_columns) as text, over alias `os`. */
const snap = (os: SQL, key: string) => sql`(${os}.order_columns ->> ${sql.raw(`'${key}'`)})`;

/**
 * Addendum A4 (plan 2026-12-24, S2 = A): the legacy attempt, ONE definition
 * for the importer (recordSelfAttempts) and postcondition (g), over a frozen
 * snapshot alias `os` (order_return_snapshots).
 *
 * EVIDENCE: an attempt id (`tracking_submission_id` — the attempt's own stable
 * id: a customer claim, or drizzle/0013's backfill) with a locator; or an
 * Amphora override (no id, verifier `amphora` with its stamp, a locator).
 */
const attemptEvidence = (os: SQL) => sql`(${snap(os, "locator")} IS NOT NULL
  AND (${snap(os, "tracking_submission_id")} IS NOT NULL
       OR (${snap(os, "tracking_verified_by")} = 'amphora' AND ${snap(os, "tracking_verified_at")} IS NOT NULL)))`;

/**
 * The CANDIDATE owners, from main's own writer contract: a customer tracking
 * is claimed only for the order's ONE accepted submission whose own
 * `return_method` is SELF (main `activeSelfSubmission` + `claimTracking`). The
 * set is deliberately broader than main's admission (no holder or line
 * checks): every submission recorded SELF that takes tracking — never the
 * order's `return_method`, which each new submission overwrites (#314165).
 * None: nothing in the lifecycle can carry the attempt (reconciled, settled
 * outside the portal, or cancelled), so there is no obligation.
 */
const candidateWhere = (orderId: SQL) => sql`s.order_id = ${orderId} AND s.return_method = 'SELF' AND ${takesTracking(sql`s`)}`;
const attemptCandidates = (orderId: SQL) => sql`(SELECT count(*) FROM return_submissions s WHERE ${candidateWhere(orderId)})`;
const attemptOwner = (orderId: SQL) =>
  sql`(SELECT CASE WHEN count(*) = 1 THEN (array_agg(s.id))[1] END FROM return_submissions s WHERE ${candidateWhere(orderId)})`;

/**
 * The DESTINATION: the single candidate's OWN live shipment, in a SELF lane
 * (lib/lifecycle/selfNotices.ts `selfLaneHolds`, over `sh`), whose
 * registration holds no other carrier number than the evidence's. PROVENANCE
 * (Codex code review P1-1): main's Amphora webhook replaces the order's
 * locator with an Amphora number while keeping the attempt id when the order's
 * method was overwritten away from SELF, so the snapshot's (id, locator) pair
 * can join a customer's attempt to a provider's number. Every provider number
 * of the order is captured (postcondition c places every Amphora record and
 * label): an evidence locator that is the number of a captured Amphora record
 * or label NOT in the destination's own registration is a provider's number,
 * and the attempt has no destination. Two candidates, no such shipment, or a
 * contradiction: none (g lists it).
 */
const attemptDestination = (os: SQL) => sql`(
  SELECT sh.id FROM return_shipments sh
    LEFT JOIN parcel_registrations reg ON reg.id = sh.registration_id
   WHERE sh.order_id = ${os}.order_id AND sh.submission_id = ${attemptOwner(sql`${os}.order_id`)}
     AND sh.cancelled_at IS NULL AND ${selfLaneHolds}
     AND (${canonicalSql(sql`reg.locator`)} IS NULL OR ${canonicalSql(sql`reg.locator`)} = ${canonicalSql(snap(os, "locator"))})
     AND NOT EXISTS (
       SELECT 1 FROM cutover_evidence x
        WHERE x.order_id = ${os}.order_id
          AND ((x.subject_kind = 'amphora_record' AND ${canonicalSql(sql`x.payload ->> 'carrier_number'`)} = ${canonicalSql(snap(os, "locator"))}
                AND x.subject_id IS DISTINCT FROM reg.amphora_return_id)
            OR (x.subject_kind = 'label' AND ${canonicalSql(sql`x.payload ->> 'trackingNumber'`)} = ${canonicalSql(snap(os, "locator"))}
                AND NOT EXISTS (SELECT 1 FROM return_labels l WHERE l.id::text = x.subject_id AND l.registration_id = reg.id)))))`;

/**
 * Addendum A2: the order's legacy tracking attempt as the frozen snapshot
 * holds it, for the decide sheet (a fact, never a decision): `attempt <id>
 * [submitted <ts>] [verified <ts> by <who>]`, or `amphora-override [submitted
 * <ts>] verified <ts> by amphora`; empty without attempt evidence. Read here
 * because only this module reads the frozen order columns (§9).
 */
export const orderTrackingFact = (orderId: SQL) => sql`(
  SELECT CASE WHEN ${attemptEvidence(sql`os`)} THEN
           CASE WHEN ${snap(sql`os`, "tracking_submission_id")} IS NOT NULL THEN 'attempt ' || ${snap(sql`os`, "tracking_submission_id")} ELSE 'amphora-override' END
           || COALESCE(' submitted ' || ${snap(sql`os`, "tracking_submitted_at")}, '')
           || COALESCE(' verified ' || ${snap(sql`os`, "tracking_verified_at")} || ' by ' || COALESCE(${snap(sql`os`, "tracking_verified_by")}, ''), '')
         ELSE '' END
    FROM order_return_snapshots os WHERE os.order_id = ${orderId})`;

/** The attempt the importer writes, field by field (what (g) requires one stored attempt to equal). */
const attemptExpected = (os: SQL) => ({
  source: sql`(CASE WHEN ${snap(os, "tracking_submission_id")} IS NULL THEN 'amphora_override' ELSE 'legacy_order' END)`,
  state: sql`(CASE WHEN ${snap(os, "tracking_verified_at")} IS NOT NULL THEN 'verified' ELSE 'submitted' END)`,
  decidedBy: sql`(CASE WHEN ${snap(os, "tracking_verified_at")} IS NOT NULL THEN ${snap(os, "tracking_verified_by")} END)`,
  submittedAt: sql`COALESCE(${snap(os, "tracking_submitted_at")}::timestamptz, ${snap(os, "tracking_verified_at")}::timestamptz,
                            ${snap(os, "return_submitted_at")}::timestamptz)`,
  decidedAt: sql`${snap(os, "tracking_verified_at")}::timestamptz`,
});
const attemptMatches = (t: SQL, os: SQL) => {
  const e = attemptExpected(os);
  return sql`((CASE WHEN ${snap(os, "tracking_submission_id")} IS NULL THEN true ELSE ${t}.id = ${snap(os, "tracking_submission_id")}::uuid END)
    AND ${t}.source = ${e.source} AND ${t}.state = ${e.state} AND ${t}.decided_by IS NOT DISTINCT FROM ${e.decidedBy}
    AND ${t}.submitted_at = ${e.submittedAt} AND ${t}.decided_at IS NOT DISTINCT FROM ${e.decidedAt}
    AND ${canonicalSql(sql`${t}.locator`)} = ${canonicalSql(snap(os, "locator"))})`;
};

/**
 * Legacy SELF tracking → an attempt on its OWNER's own SELF-lane shipment
 * (Addendum A4: `attemptEvidence`, `attemptOwner`, `attemptDestination`,
 * `attemptExpected`), read from the FROZEN snapshot, write-once, keeping what
 * was recorded (Codex F8): the attempt id is the snapshot's
 * `tracking_submission_id`; its state is `verified` only when the order
 * recorded a verification (by whom, when), else `submitted`; `submitted_at` is
 * the order's own stamp. Only an Amphora override — which cleared the id
 * (`lib/amphoraWebhook.ts`) and verified as `amphora` — gets a minted id, with
 * source `amphora_override`. No single candidate, no SELF-lane shipment of the
 * owner, or a parcel number that contradicts the evidence: nothing is
 * imported, and postcondition (g) lists it (when any candidate exists).
 *
 * R4-7/R4-9: the locator is input like a customer's: stored in its LOCATOR form
 * (lib/trackingNumber, separators kept), and an order whose locator holds a character a
 * tracking number cannot is NOT recorded — postcondition (g) lists it and the
 * census decides it by hand. Every attempt is `auto_check = false` (the
 * column's default, 17track R4-2): the cron re-checks only portal submits.
 */
export async function recordSelfAttempts(job: SystemTarget, orderIds: readonly string[]): Promise<void> {
  for (const orderId of orderIds) {
    const [order] = rowsOf(
      await readQuery(sql`SELECT ${snap(sql`os`, "locator")} AS locator FROM order_return_snapshots os
                           WHERE os.order_id = ${orderId} AND ${snap(sql`os`, "locator")} IS NOT NULL`)
    );
    if (!order) continue;
    const raw = String(order.locator);
    const locator = acceptTrackingNumber(raw);
    if (locator === null) {
      console.warn(`[cutover] order ${orderId}: SELF locator ${JSON.stringify(raw)} is not an acceptable tracking number; left for postcondition (g)`);
      continue;
    }
    const os = sql`os`;
    const e = attemptExpected(os);
    await writeDb(job).execute(sql`
      INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, submitted_at, decided_at, source)
      SELECT COALESCE(${snap(os, "tracking_submission_id")}::uuid, gen_random_uuid()), d.id, ${locator}::text, ${snap(os, "carrier")},
             COALESCE(${snap(os, "carrier_url")}, ''), ${e.state}, ${e.decidedBy}, ${e.submittedAt}, ${e.decidedAt}, ${e.source}
        FROM order_return_snapshots os
        JOIN LATERAL (SELECT ${attemptDestination(os)} AS id) d ON d.id IS NOT NULL
       WHERE os.order_id = ${orderId} AND ${attemptEvidence(os)} AND ${snap(os, "locator")} = ${raw}
         AND ${snap(os, "carrier")} IS NOT NULL AND ${e.submittedAt} IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM tracking_attempts t WHERE t.shipment_id = d.id)
         -- Codex code review P2-1: the attempt's own id already stored (on any
         -- shipment) is never inserted again; (g) lists it unless it IS the match.
         AND NOT EXISTS (SELECT 1 FROM tracking_attempts t WHERE t.id = ${snap(os, "tracking_submission_id")}::uuid)`);
  }
}

/**
 * One pending decision's outcome (Rev 5 R5-2a), typed: recorded with its
 * registration, or held with its reason code (`<code>:<detail>`).
 */
export type DecisionOutcome = {
  decisionId: string;
  orderId: string;
  kind: "recorded" | "held";
  registrationId: string | null;
  reason: string | null;
  /** The same, as one line for the CLI. */
  outcome: string;
};

/**
 * Every decision with no registration yet, through the HISTORICAL IMPORT
 * writer (each its own transaction) — the import phase, before drizzle/0019.
 */
export async function importPendingDecisions(job: SystemTarget, only?: string): Promise<DecisionOutcome[]> {
  return pendingDecisions(job, importLegacyParcel, only);
}

/** The same through the LIVE writer (final schema): `registration-ops record` after the cutover. */
export async function recordPendingDecisions(job: SystemTarget, only?: string): Promise<DecisionOutcome[]> {
  return pendingDecisions(job, recordLegacyParcel, only);
}

/**
 * Rev 5 R5-2a (Codex round 2, D2 — B taken tonight, see the plan): a decision
 * with no registration is TERMINAL when an operator disposed EVERY subject it
 * names — each Shopify return, its Amphora record and its label — each
 * disposition of the decision's own order. Explicit data with stable ids; a
 * terminal decision is no longer selected, never held forever.
 */
export const decisionTerminal = (d: SQL) => sql`(
  NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${d}.payload -> 'returns') AS ret(id)
               WHERE NOT EXISTS (SELECT 1 FROM parcel_dispositions x
                                  WHERE x.subject_kind = 'shopify_return' AND x.subject_id = ret.id AND x.order_id = ${d}.order_id))
  AND (${d}.payload ->> 'amphoraReturnId' IS NULL
       OR EXISTS (SELECT 1 FROM parcel_dispositions x
                   WHERE x.subject_kind = 'amphora_record' AND x.subject_id = ${d}.payload ->> 'amphoraReturnId' AND x.order_id = ${d}.order_id))
  AND (${d}.payload ->> 'labelId' IS NULL
       OR EXISTS (SELECT 1 FROM parcel_dispositions x
                   WHERE x.subject_kind = 'label' AND x.subject_id = ${d}.payload ->> 'labelId' AND x.order_id = ${d}.order_id)))`;

/** Rev 5 code review (P1-4): ANY subject of the decision disposed (for its own order). */
export const decisionTouched = (d: SQL) => sql`(
  EXISTS (SELECT 1 FROM jsonb_array_elements_text(${d}.payload -> 'returns') AS ret(id)
           JOIN parcel_dispositions x ON x.subject_kind = 'shopify_return' AND x.subject_id = ret.id AND x.order_id = ${d}.order_id)
  OR EXISTS (SELECT 1 FROM parcel_dispositions x
              WHERE x.subject_kind = 'amphora_record' AND x.subject_id = ${d}.payload ->> 'amphoraReturnId' AND x.order_id = ${d}.order_id)
  OR EXISTS (SELECT 1 FROM parcel_dispositions x
              WHERE x.subject_kind = 'label' AND x.subject_id = ${d}.payload ->> 'labelId' AND x.order_id = ${d}.order_id))`;

/**
 * Rev 5 R5-2a: a decision is PENDING while it has no registration and is not
 * terminal (`decisionTerminal`).
 *
 * Each decision commits in its own transaction; its expected refusals are a
 * typed `held` (the writer's). Anything else the writer throws (the database,
 * a defect) ends the pass — no catch-all: a re-run resumes, since recorded
 * decisions are no longer pending.
 */
async function pendingDecisions(
  job: SystemTarget,
  writer: typeof recordLegacyParcel,
  only?: string
): Promise<DecisionOutcome[]> {
  const pending = rowsOf(
    await readQuery(sql`
      SELECT d.id, d.order_id, ${decisionTouched(sql`d`)} AS touched FROM parcel_decisions d
       WHERE NOT EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.decision_id = d.id)
         AND d.payload ? 'method'
         AND NOT ${decisionTerminal(sql`d`)}
         ${only ? sql`AND d.order_id = ${only}` : sql``}
       ORDER BY d.decided_at, d.id`)
  );
  const out: DecisionOutcome[] = [];
  for (const d of pending) {
    const decisionId = String(d.id);
    // Rev 5 code review (P1-4): a decision some (not all) of whose subjects
    // were disposed is neither recordable nor retired — a person finishes it.
    if (d.touched === true) {
      out.push({ decisionId, orderId: String(d.order_id), kind: "held", registrationId: null, reason: "partially-disposed", outcome: "held:partially-disposed" });
      continue;
    }
    const result = await writer(job as any, decisionId);
    out.push(
      result.ok
        ? { decisionId, orderId: String(d.order_id), kind: "recorded", registrationId: result.registrationId, reason: null, outcome: `recorded ${result.registrationId}` }
        : { decisionId, orderId: String(d.order_id), kind: "held", registrationId: null, reason: result.held, outcome: `held:${result.held}` }
    );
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
 * The residual census (R3-3 / S2, Codex F3; runs per Rev 7 B4), written by
 * `reconcile-legacy --population residual-census --write`: one immutable run
 * per census, published only when it covers the population exactly. Persisted
 * so the cutover validates the WHOLE population from the database, never from
 * a file. One classified row of a residual census run (lib/settlement/reconcile.ts residualCensusRecord). */
export type ResidualCensusRow = {
  productsorderId: number;
  orderId: string;
  admits: boolean;
  basis: string | null;
  capCents: number | null;
  cls: string;
  reason: string | null;
  /** The material facts the classification was made on. */
  facts: Record<string, unknown>;
};

/**
 * F4-4a R3-3 / F-R5-2: a person disposed the row — a `line_dispositions` row of
 * ANY value (not-a-return, paid-outside, no-payment-decided: dispositions.ts
 * LINE_DISPOSITIONS). Each is terminal: nothing pays for the row from then on
 * (writeRow; the approval writer's `row-disposed`, legacyTerms.ts
 * noLineDisposition). One definition for the residual population and
 * postcondition i.
 */
export const rowDisposed = (row: SQL) => sql`EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = ${row})`;

/**
 * Rev 7 B4 + Rev 7.1 change 7: the residual population — every confirmed row
 * no submission OWNS (R2 OWN, `holdsRow`) and no person disposed. One
 * definition: the census script's population (scripts/reconcile-legacy.ts
 * terminalStates), the publication's two-way coverage, and postcondition i.
 */
export const residualPopulation = (p: SQL) => sql`(
  ${p}.confirmed = true
  AND NOT EXISTS (SELECT 1 FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id
                   WHERE sl.productsorder_id = ${p}.id AND ${holdsRow(sql`s`, sql`sl`, p)})
  AND NOT ${rowDisposed(sql`${p}.id`)})`;

/**
 * Q11 A (Santi, 20 Dec): a row decision made on a census run that a later
 * publication superseded stays valid only while the row's persisted facts
 * (`residual_row_facts`, the one definition) still equal the facts its run
 * stored. Decisions are the row dispositions and the live residual approvals
 * that name a run. `offRun(run)` selects which decisions' runs are examined:
 * every run but the one being published (publication), or every run that is
 * not the published one (postcondition i). Returns the rows, ascending.
 */
export const decidedRowsWithChangedFacts = (offRun: (run: SQL) => SQL) => sql`
  SELECT DISTINCT d.po FROM (
      SELECT x.productsorder_id AS po, x.census_run_id AS run FROM line_dispositions x
      UNION ALL
      SELECT a.productsorder_id, a.census_run_id FROM settlement_approvals a
        JOIN return_submissions s ON s.id = a.submission_id AND ${settlementEligible(sql`s`)}
       WHERE a.census_run_id IS NOT NULL) d
    JOIN residual_census c ON c.run_id = d.run AND c.productsorder_id = d.po
   WHERE ${offRun(sql`d.run`)} AND c.persisted_facts IS DISTINCT FROM residual_row_facts(d.po)`;

/** The residual population now, as rows (read by the census fixtures and the runbook check). */
export async function residualPopulationRows(): Promise<{ productsorderId: number; orderId: string }[]> {
  return rowsOf(await readQuery(sql`SELECT p.id, p.order_id FROM productsorder p WHERE ${residualPopulation(sql`p`)} ORDER BY p.id`)).map(
    (r) => ({ productsorderId: Number(r.id), orderId: String(r.order_id) })
  );
}

/**
 * Rev 7 B4: a parcel's rows (the order's rows its Shopify returns claim) as a
 * census run classified them — a parcel decision's reviewed snapshot, and
 * what the registration writer compares it with.
 */
export const parcelCensusRows = (run: SQL, orderId: string, returns: readonly string[]) => sql`
  SELECT c.productsorder_id, c.admits, c.basis, c.cap_cents, c.class, c.facts
    FROM residual_census c JOIN productsorder p ON p.id = c.productsorder_id AND p.order_id = c.order_id
   WHERE c.run_id = ${run} AND c.order_id = ${orderId}
     AND p.return_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(returns)}::jsonb))`;

/** One informational `row` line of the decide sheet (R6-6), as printed. */
export type CapturedReturnRow = {
  id: string;
  state: "refunded" | "done" | "open";
  residual: string;
  /** F-R4-2 (M5): the row's own identities, for the person placing it. */
  returnGid: string;
  returnLineItemId: string;
  quantity: string;
  ownerSubmission: string;
  /** Addendum A2 (S2): each owner paired with its OWN return_method, `<submission id>:<method>` (display). */
  ownerMethod: string;
  /** F-R5-3 (Codex B1): the owners as explicit data — each holding submission's id and its own return_method. */
  owners: Array<{ submissionId: string; method: string | null }>;
};

/**
 * R6-6: every local row claiming a captured return of its order, by order —
 * its persisted state and its class in the census run the sheet is printed on
 * (empty: the run does not hold the row, so it is owned or disposed).
 */
export async function capturedReturnRows(runId: string, only?: string): Promise<Map<string, CapturedReturnRow[]>> {
  const byOrder = new Map<string, CapturedReturnRow[]>();
  for (const r of rowsOf(
    await readQuery(sql`
      SELECT p.order_id, p.id, p.refunded IS TRUE AS refunded, c.admits, c.basis, c.cap_cents, c.class,
             p.return_id, p.return_line_item_id, p.quantity,
             (SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('submissionId', sl.submission_id::text, 'method', s.return_method)), '[]'::jsonb)
                FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id
               WHERE sl.productsorder_id = p.id AND ${holdsRow(sql`s`, sql`sl`, sql`p`)}) AS owners,
             EXISTS (SELECT 1 FROM settlement_operations o WHERE o.state = 'done' AND p.id = ANY (o.members)) AS done
        FROM productsorder p
        JOIN cutover_evidence e ON e.subject_kind = 'shopify_return' AND e.subject_id = p.return_id AND e.order_id = p.order_id
        LEFT JOIN residual_census c ON c.run_id = ${runId}::uuid AND c.productsorder_id = p.id
       ${only ? sql`WHERE p.order_id = ${only}` : sql``}
       ORDER BY p.order_id, p.id`)
  )) {
    const orderId = String(r.order_id);
    const owners = ((typeof r.owners === "string" ? JSON.parse(r.owners) : r.owners ?? []) as Array<{ submissionId: string; method: string | null }>)
      .map((o) => ({ submissionId: String(o.submissionId), method: o.method === null || o.method === undefined ? null : String(o.method) }))
      .sort((a, b) => (a.submissionId < b.submissionId ? -1 : a.submissionId > b.submissionId ? 1 : 0));
    byOrder.set(orderId, [
      ...(byOrder.get(orderId) ?? []),
      {
        id: String(r.id),
        state: r.refunded === true ? "refunded" : r.done === true ? "done" : "open",
        residual: r.class === null ? "" : r.admits === true ? `admits:${r.basis}:${r.cap_cents}` : `none:${r.class}`,
        returnGid: String(r.return_id ?? ""),
        returnLineItemId: String(r.return_line_item_id ?? ""),
        quantity: String(r.quantity ?? ""),
        ownerSubmission: owners.map((o) => o.submissionId).join(" "),
        ownerMethod: owners.map((o) => `${o.submissionId}:${o.method ?? ""}`).join(" "),
        owners,
      },
    ]);
  }
  return byOrder;
}

/** The published census run (the one every decision is made on), or null. */
export async function publishedCensusRun(): Promise<{ id: string; operator: string; publishedAt: string } | null> {
  const [r] = rowsOf(await readQuery(sql`SELECT id::text AS id, operator, published_at FROM residual_census_runs WHERE state = 'published'`));
  return r ? { id: String(r.id), operator: String(r.operator), publishedAt: String(r.published_at) } : null;
}

/**
 * Rev 7 B4: write ONE census run — its id, operator and scope, and its
 * immutable rows — `open`, in one transaction. A scoped run (`orderId`) is
 * diagnostic: it is never published. Returns the run id.
 */
export async function recordResidualCensusRun(
  job: SystemTarget,
  run: { operator: string; orderId: string | null },
  records: readonly ResidualCensusRow[]
): Promise<string> {
  if (!run.operator.trim()) throw new Error("the residual census names who ran it");
  const id = randomUUID();
  const rows = records.map((r) => ({
    productsorder_id: r.productsorderId, order_id: r.orderId, admits: r.admits, basis: r.basis, cap_cents: r.capCents,
    class: r.cls, reason: r.reason, facts: r.facts,
  }));
  await writeDb(job).transact([
    sql`INSERT INTO residual_census_runs (id, operator, scope, scope_order_id, state, row_count)
        VALUES (${id}, ${run.operator}, ${run.orderId ? "order" : "full"}, ${run.orderId}, 'open', ${rows.length})`,
    // Review P1-2: the classification was made on rows read earlier — each
    // row's own facts it states must still be the row's, or the run is refused
    // whole (nothing written); then each run row stores the shared persisted
    // facts (`residual_row_facts`, drizzle/0018) as of this insert.
    sql`SELECT assert_true(NOT EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(productsorder_id integer, order_id text, facts jsonb)
           -- compared through the one facts definition (residual_row_facts), not column by column
           WHERE NOT EXISTS (
             SELECT 1 FROM (SELECT residual_row_facts(v.productsorder_id) -> 'row' AS r) n
              WHERE n.r IS NOT NULL AND n.r ->> 'order_id' = v.order_id
                AND n.r ->> 'return_id' IS NOT DISTINCT FROM v.facts ->> 'return_id'
                AND n.r ->> 'return_line_item_id' IS NOT DISTINCT FROM v.facts ->> 'return_line_item_id'
                AND n.r ->> 'line_item' IS NOT DISTINCT FROM v.facts ->> 'line_item_id'
                AND n.r ->> 'action' IS NOT DISTINCT FROM v.facts ->> 'action'
                AND n.r ->> 'new_variant_id' IS NOT DISTINCT FROM v.facts ->> 'new_variant_id'
                AND (n.r ->> 'credit')::boolean = (v.facts ->> 'credit')::boolean
                AND (n.r ->> 'refunded')::boolean = (v.facts ->> 'refunded')::boolean
                AND n.r ->> 'price' IS NOT DISTINCT FROM v.facts ->> 'price'
                AND (n.r ->> 'quantity')::integer = (v.facts ->> 'quantity')::integer
                -- F-B8R3-4: the settled fact the admission was decided on, by the one definition.
                AND (v.facts ->> 'settled')::boolean IS NOT DISTINCT FROM
                    (SELECT ${settledRow(sql`sp`)} FROM productsorder sp WHERE sp.id = v.productsorder_id))),
          ${`census-observed-changed:${id}`})`,
    sql`INSERT INTO residual_census (run_id, productsorder_id, order_id, admits, basis, cap_cents, class, reason, facts, persisted_facts, classified_by)
        SELECT ${id}::uuid, v.productsorder_id, v.order_id, v.admits, v.basis, v.cap_cents, v.class, v.reason, v.facts,
               residual_row_facts(v.productsorder_id), ${run.operator}
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
               AS v(productsorder_id integer, order_id text, admits boolean, basis text, cap_cents integer, class text, reason text, facts jsonb)`,
    sql`SELECT assert_true((SELECT count(*) FROM residual_census WHERE run_id = ${id}) = ${rows.length}, ${`census-rows-not-written:${id}`})`,
  ]);
  return id;
}

/**
 * Rev 7 B4: publish a FULL run only when it covers the residual population
 * exactly, both ways, now — under an exclusive lock on the runs, so no other
 * publication interleaves. The previous published run is superseded (kept).
 * Refused (RG001, nothing changed): a scoped or already published run,
 * `census-coverage:<missing>|<extra>`, or `census-decision-facts-changed:<rows>`
 * when a row decided on an earlier run no longer has that run's facts (Q11 A).
 */
export async function publishResidualCensus(job: SystemTarget, runId: string): Promise<{ ok: true } | { ok: false; refusal: string }> {
  try {
    await writeDb(job).transact([
      sql`LOCK TABLE residual_census_runs IN SHARE ROW EXCLUSIVE MODE`,
      sql`SELECT assert_true(EXISTS (SELECT 1 FROM residual_census_runs WHERE id = ${runId} AND scope = 'full' AND state = 'open'),
                             ${`census-run-not-publishable:${runId}`})`,
      sql`SELECT assert_true(x.missing IS NULL AND x.extra IS NULL,
                             'census-coverage:' || coalesce(x.missing, '') || '|' || coalesce(x.extra, ''))
            FROM (SELECT
                    (SELECT string_agg(p.id::text, ',' ORDER BY p.id) FROM productsorder p
                      WHERE ${residualPopulation(sql`p`)}
                        AND NOT EXISTS (SELECT 1 FROM residual_census c WHERE c.run_id = ${runId}::uuid AND c.productsorder_id = p.id)) AS missing,
                    (SELECT string_agg(c.productsorder_id::text, ',' ORDER BY c.productsorder_id) FROM residual_census c
                      WHERE c.run_id = ${runId}::uuid
                        AND NOT EXISTS (SELECT 1 FROM productsorder p WHERE p.id = c.productsorder_id AND p.order_id = c.order_id
                                          AND ${residualPopulation(sql`p`)})) AS extra) x`,
      // Q11 A: rows decided on an earlier run are outside the population above;
      // their decisions survive this supersession only on unchanged facts.
      sql`SELECT assert_true(x.changed IS NULL, 'census-decision-facts-changed:' || coalesce(x.changed, ''))
            FROM (SELECT string_agg(f.po::text, ',' ORDER BY f.po) AS changed
                    FROM (${decidedRowsWithChangedFacts((run) => sql`${run} <> ${runId}::uuid`)}) f) x`,
      sql`UPDATE residual_census_runs SET state = 'superseded', superseded_at = now() WHERE state = 'published'`,
      sql`UPDATE residual_census_runs SET state = 'published', published_at = now() WHERE id = ${runId}`,
    ]);
    return { ok: true };
  } catch (error) {
    const why = refusal(error);
    if (why) return { ok: false, refusal: why };
    throw error;
  }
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
export async function verdictNow(verdict: SQL): Promise<string | null> {
  const [row] = rowsOf(await readQuery(sql`SELECT ${verdict} AS v`));
  return row?.v ? String(row.v) : null;
}
/** The same verdict asserted inside the write, after its rows are locked. */
export const assertVerdict = (verdict: SQL) => sql`SELECT assert_true(x.v IS NULL, coalesce(x.v, '')) FROM (SELECT ${verdict} AS v) x`;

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
  // `dispose` of a notification target (which takes the same lock): a row is bound XOR disposed.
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

/**
 * Rev 7.2 Q8 (change 4): the registrations a discovered subject travels in,
 * under the order its evidence was captured under — ONE definition, used by
 * postcondition c's census and by every writer that excludes a disposition
 * against a registration (and the reverse). A return travels in a
 * registration through its links and through the recorded decision that
 * names it (a return whose rows were all settled has no submission, so no
 * link); an Amphora record through the registration's Amphora id; a label
 * through the registration it is bound to. Superseded registrations do not
 * count (superseded_at is set exactly for those). A count expression.
 */
export function subjectRegistrations(kind: SQL, subjectId: SQL, orderId: SQL): SQL {
  return sql`(CASE ${kind}
    WHEN 'shopify_return' THEN (SELECT count(*) FROM (
        SELECT k.registration_id FROM registration_links k JOIN parcel_registrations r ON r.id = k.registration_id
         WHERE r.superseded_at IS NULL AND k.shopify_return_id = ${subjectId} AND r.order_id = ${orderId}
        UNION
        SELECT r.id FROM parcel_registrations r JOIN parcel_decisions d ON d.id = r.decision_id
         WHERE r.superseded_at IS NULL AND r.order_id = ${orderId} AND jsonb_typeof(d.payload -> 'returns') = 'array'
           AND (d.payload -> 'returns') ? ${subjectId}) m)
    WHEN 'amphora_record' THEN (SELECT count(*) FROM parcel_registrations r
         WHERE r.amphora_return_id = ${subjectId} AND r.order_id = ${orderId} AND r.superseded_at IS NULL)
    WHEN 'label' THEN (SELECT count(*) FROM return_labels rl JOIN parcel_registrations r ON r.id = rl.registration_id
         WHERE rl.id::text = ${subjectId} AND r.order_id = rl.order_id AND rl.order_id = ${orderId} AND r.superseded_at IS NULL)
    ELSE 0 END)`;
}

/**
 * Rev 7.1 change 5, Q5 = A: W4 approvals are frozen and their writer is
 * retired, so the cutover carries NONE — there is no historical-W4 payment
 * path. One definition, asserted twice: before the first F4 migration
 * (lib/cutover/preflight.ts) and by the final gate (postcondition m).
 */
export const w4Approvals = () => sql`
  SELECT a.submission_id::text AS submission_id, a.productsorder_id, a.approved_by FROM legacy_terms_approvals a
   ORDER BY a.submission_id, a.productsorder_id`;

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
    what: "census (R3-2, Codex F7): every discovered return / Amphora record / label in EXACTLY one registration XOR one disposition; manifest ↔ the linked registration's parcel_lines both ways (incl. manifest lines with no local row); no two live registrations share a carrier number (F-R4-2)",
    query: () => sql`
      WITH regs AS (
        -- the registration a return travels in: its links, and the decision
        -- that recorded a legacy parcel (a return whose rows were all settled
        -- has no submission, so no link — the decision still names it).
        -- Every registration but a superseded one: superseded_at is set
        -- exactly for those (parcel_registrations_superseded_check).
        -- Rev 5 code review (P1-4): with the registration's ORDER — a subject
        -- counts only for the order its evidence was captured under.
        SELECT k.shopify_return_id AS return_id, k.registration_id, r.order_id
          FROM registration_links k JOIN parcel_registrations r ON r.id = k.registration_id
         WHERE r.superseded_at IS NULL AND k.shopify_return_id IS NOT NULL
        UNION
        SELECT jsonb_array_elements_text(d.payload -> 'returns'), r.id, r.order_id
          FROM parcel_registrations r JOIN parcel_decisions d ON d.id = r.decision_id
         WHERE r.superseded_at IS NULL AND jsonb_typeof(d.payload -> 'returns') = 'array'
      ),
      counted AS (
        SELECT 'shopify return' AS kind, e.subject_id, e.order_id,
               ${subjectRegistrations(sql`'shopify_return'::text`, sql`e.subject_id`, sql`e.order_id`)} AS n_reg,
               (SELECT count(*) FROM parcel_dispositions d WHERE d.subject_kind = 'shopify_return' AND d.subject_id = e.subject_id AND d.order_id = e.order_id) AS n_disp
          FROM cutover_evidence e WHERE e.subject_kind = 'shopify_return'
        UNION ALL
        SELECT 'amphora record', e.subject_id, e.order_id,
               ${subjectRegistrations(sql`'amphora_record'::text`, sql`e.subject_id`, sql`e.order_id`)},
               (SELECT count(*) FROM parcel_dispositions d WHERE d.subject_kind = 'amphora_record' AND d.subject_id = e.subject_id AND d.order_id = e.order_id)
          FROM cutover_evidence e WHERE e.subject_kind = 'amphora_record'
        UNION ALL
        SELECT 'label', l.id::text, l.order_id,
               ${subjectRegistrations(sql`'label'::text`, sql`l.id::text`, sql`l.order_id`)},
               (SELECT count(*) FROM parcel_dispositions d WHERE d.subject_kind = 'label' AND d.subject_id = l.id::text AND d.order_id = l.order_id)
          FROM return_labels l
      )
      SELECT kind || ': ' || n_reg || ' registrations + ' || n_disp || ' dispositions' AS problem,
             subject_id AS subject, order_id AS detail
        FROM counted WHERE n_reg + n_disp <> 1
      UNION ALL
      -- a disposition recorded under an order its subject was not captured under
      SELECT 'disposition under another order than its subject''s', d.subject_kind || ':' || d.subject_id, d.order_id
        FROM parcel_dispositions d
       WHERE (d.subject_kind IN ('shopify_return', 'amphora_record')
              AND NOT EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = d.subject_kind AND e.subject_id = d.subject_id AND e.order_id = d.order_id))
          OR (d.subject_kind = 'label'
              AND NOT EXISTS (SELECT 1 FROM return_labels l WHERE l.id::text = d.subject_id AND l.order_id = d.order_id))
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
      -- F-R4-2 (M4): one carrier number, one live registration (any orders).
      SELECT 'live registrations share a carrier number', a.locator, a.id::text || ' ' || b.id::text
        FROM parcel_registrations a JOIN parcel_registrations b
          ON a.id < b.id AND a.state = 'live' AND b.state = 'live'
         AND nullif(upper(regexp_replace(coalesce(a.locator, ''), '[^A-Za-z0-9]', '', 'g')), '')
           = nullif(upper(regexp_replace(coalesce(b.locator, ''), '[^A-Za-z0-9]', '', 'g')), '')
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
    what: "order with return state (RETURN_STATE) and no snapshot or no capture; a snapshot locator with a live SELF-lane shipment and no attempt carrying it; an evidenced legacy attempt not imported, exactly, on its owner's own SELF-lane shipment; notified order with no notification history",
    query: () => sql`
      SELECT 'no snapshot' AS problem, o.id FROM orders o
       WHERE ${RETURN_STATE(sql`o`)}
         AND NOT EXISTS (SELECT 1 FROM order_return_snapshots s WHERE s.order_id = o.id)
      UNION ALL
      -- Rev 5 R5-3a: the capture marker commits with everything read for the
      -- order, so an order without it was never (completely) read.
      SELECT 'census order not captured', o.id FROM orders o
       WHERE ${RETURN_STATE(sql`o`)} AND NOT ${CAPTURED(sql`o.id`)}
      UNION ALL
      -- F-R4-2 (plan 2026-12-24, SELF): the attempt is the order's OWN tracking
      -- (its canonical number) on one of its live SELF-lane shipments — an
      -- unrelated attempt of the order does not stand for it. Addendum A1: the
      -- lane is the shipment's AND its submission's own (selfLaneHolds), read
      -- against the frozen snapshot, never the order's return_method.
      SELECT 'SELF locator with no attempt', os.order_id FROM order_return_snapshots os
       WHERE ${snap(sql`os`, "locator")} IS NOT NULL
         AND EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.order_id = os.order_id AND sh.cancelled_at IS NULL AND ${selfLaneHolds})
         AND NOT EXISTS (SELECT 1 FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id
                          WHERE sh.order_id = os.order_id AND sh.cancelled_at IS NULL AND ${selfLaneHolds}
                            AND upper(regexp_replace(t.locator, '[^A-Za-z0-9]', '', 'g'))
                              = upper(regexp_replace(${snap(sql`os`, "locator")}, '[^A-Za-z0-9]', '', 'g')))
      UNION ALL
      -- Addendum A4: an evidenced legacy attempt (an attempt id with a locator,
      -- or an Amphora override) on an order with a candidate owner is satisfied
      -- only by an attempt on its destination (the single candidate's own
      -- SELF-lane shipment, its parcel's number not contradicting) that equals
      -- what the importer writes: id or override source, number, state,
      -- verifier and stamps. Two candidates, no destination, a contradiction or
      -- a conflicting attempt: listed. No candidate: no obligation.
      SELECT 'legacy attempt not imported', os.order_id FROM order_return_snapshots os
       WHERE ${attemptEvidence(sql`os`)} AND ${attemptCandidates(sql`os.order_id`)} > 0
         AND NOT EXISTS (SELECT 1 FROM tracking_attempts t
                          WHERE t.shipment_id = ${attemptDestination(sql`os`)} AND ${attemptMatches(sql`t`, sql`os`)})
      UNION ALL
      SELECT 'notified order with no notification history', o.id FROM orders o
       WHERE ${NOTIFIED(sql`o`)}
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
    what: "residual census (Rev 7 B4): no published full census run; a row of the residual population the published run does not classify; one it admits with neither an approval nor a row disposition (any value: F-R5-2); or a row decided on a superseded run whose facts no longer equal that run's (Q11 A)",
    query: () => sql`
      SELECT 'no published census run' AS problem, NULL::integer AS id
       WHERE NOT EXISTS (SELECT 1 FROM residual_census_runs WHERE state = 'published')
      UNION ALL
      SELECT 'not classified', p.id FROM productsorder p
       WHERE ${residualPopulation(sql`p`)}
         AND NOT EXISTS (SELECT 1 FROM residual_census c JOIN residual_census_runs r ON r.id = c.run_id AND r.state = 'published'
                          WHERE c.productsorder_id = p.id)
      UNION ALL
      SELECT 'admitted residual undecided', c.productsorder_id FROM residual_census c
        JOIN residual_census_runs r ON r.id = c.run_id AND r.state = 'published'
       WHERE c.admits
         AND NOT EXISTS (SELECT 1 FROM settlement_approvals a
                          JOIN return_submissions s ON s.id = a.submission_id AND ${live(sql`s`)}
                         WHERE a.productsorder_id = c.productsorder_id)
         AND NOT ${rowDisposed(sql`c.productsorder_id`)}
      UNION ALL
      SELECT 'decided on a superseded run, facts changed', f.po FROM (${decidedRowsWithChangedFacts(
        (run) => sql`NOT EXISTS (SELECT 1 FROM residual_census_runs r WHERE r.id = ${run} AND r.state = 'published')`
      )}) f`,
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
    what: "notification history (Q4; Rev 4 A7, drizzle/0037): a mapped key neither bound to a registration nor disposed as unbindable (registration-ops dispose --decision, a notification target), or a row both bound and disposed",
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
  m: {
    what: "Rev 7.1 Q5 = A: a W4 approval (legacy_terms_approvals) exists — none is carried through the cutover",
    query: w4Approvals,
  },
  n: {
    what: "carrier drift (F-R4-1, plan 2026-12-24 M2): a physical disposition (never-shipped / closed-return-parcel) that an observation of its order now contradicts, or whose subject has a matched Correos read with other events than the read its observation interpreted",
    query: () => carrierDriftQuery(),
  },
};

/**
 * Which postconditions each phase gates on (D1-A): only those whose schema
 * exists at the phase's boundary and whose population that phase completes.
 *   record    b–h: the parcels, their links and lines, the shortfall binding
 *             0019 validates (f), snapshots, attempts and history — all
 *             drizzle/0018 schema. (a) and (i) wait for the residual
 *             decisions, which write admissions and holds (0029/0031).
 *   payments  j, k: payment ownership (0020) and its relation (0023).
 *   verify    n: carrier drift, after a fresh carrier read (F-R4-1).
 *   final     every one, before activation; (m) W4's freeze (Q5); (l) only here — an unbindable
 *             notification's disposition needs drizzle/0037.
 */
export const PHASE_POSTCONDITIONS = {
  // Rev 5 R5-4: the import CAPTURES (its gate is the capture itself: every
  // census order captured, none failed, no drift); the record phase gates b–h.
  import: [],
  // Rev 5 code review (P1-3): the cutoff check — its gate is the captured
  // population against the census now, both ways, and no drift.
  // F-R4-1: and carrier drift (n), after a fresh carrier read.
  verify: ["n"],
  record: ["b", "c", "d", "e", "f", "g", "h"],
  payments: ["j", "k"],
  final: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n"],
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
         WHERE ${selfLaneHolds}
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
  /** Import phase (Rev 5 R5-3a): orders captured now, orders already captured, and the orders that could not be. */
  capture: { captured: number; alreadyCaptured: number; failed: CaptureFailure[]; drift: Array<{ orderId: string; drift: string[] }> } | null;
  /** Record phase: each pending decision's outcome through the historical import writer. */
  decisions: DecisionOutcome[];
  /** Record phase: open shortfalls bound by their stored Amphora id, and the rest. */
  shortfalls: { bound: number; unmatched: string[] } | null;
  postconditions: Record<string, any[]>;
  /** Listed for a person; they never block the cutover. */
  opsItems: Record<string, any[]>;
  ok: boolean;
};

const verdict = (postconditions: Record<string, any[]>) => Object.values(postconditions).every((rows) => rows.length === 0);

/**
 * IMPORT phase (the runbook's `import-evidence`, and its `evidence-drift`
 * check) — after drizzle/0018, before 0019. Rev 5 R5-4: Amphora for the whole
 * census first (batched), then Shopify per order; `--write` captures each
 * order NOT yet captured in one transaction (R5-3a). A captured order is
 * compared, never rewritten: its drift is reported. `write: false` reads and
 * reports and writes nothing. ok = every census order captured (or, dry,
 * capturable), none failed, no drift.
 */
export async function runRegistrationImport(
  job: SystemTarget,
  providers: ImportProviders,
  opts: { write: boolean; order?: string }
): Promise<PhaseReport> {
  const orders = await censusOrders(opts.order);
  const amphora = await readAmphoraForCensus(providers, orders);
  const failed: CaptureFailure[] = [...amphora.failed];
  const failedIds = new Set(failed.map((f) => f.orderId));
  const drift: Array<{ orderId: string; drift: string[] }> = [];
  let evidenceRead = 0;
  let evidenceWritten = 0;
  let captured = 0;
  let alreadyCaptured = 0;
  for (const order of orders) {
    if (failedIds.has(order.id)) continue;
    const read = await readEvidence(providers, order, amphora.byOrder.get(order.id) ?? []);
    if (!read.ok) {
      failed.push(read.failure);
      continue;
    }
    evidenceRead += read.items.length;
    const [done] = rowsOf(await readQuery(sql`SELECT ${CAPTURED(sql`${order.id}`)} AS c`));
    if (done?.c) {
      alreadyCaptured += 1;
      const d = await evidenceDrift(order.id, read.items);
      if (d.length) drift.push({ orderId: order.id, drift: d });
      continue;
    }
    if (opts.write) {
      try {
        const written = await captureOrder(job, order.id, read.items);
        evidenceWritten += written;
        // 0: another pass published this very capture since the check above.
        if (written === 0) alreadyCaptured += 1;
        else captured += 1;
      } catch (error) {
        const conflict = captureConflictOf(order.id, error);
        if (!conflict) throw error;
        failed.push(conflict);
      }
    }
  }
  return {
    phase: "import", orders: orders.length, evidenceRead, evidenceWritten,
    capture: { captured, alreadyCaptured, failed, drift }, decisions: [], shortfalls: null, postconditions: {},
    opsItems: await importOpsItems(), ok: failed.length === 0 && drift.length === 0,
  };
}

/**
 * VERIFY phase (the runbook's `evidence-drift`, Rev 5 code review P1-3) —
 * after `record`, before 0019, read-only. Not the import's feasibility dry
 * run: here the population must already be captured. It compares the
 * CAPTURED population with the census now, in both directions — a census
 * order with no capture (`not-captured`) and a captured order no longer in
 * the census (`left-census`) both fail — and every captured order's evidence
 * with what the providers say now (`evidenceDrift`). ok = none of those.
 * A failure is resolved by a person (re-capture with `--phase import
 * --write`, or a decision about the drifted subject) and this check run again.
 */
export async function runEvidenceVerify(providers: ImportProviders, opts: { order?: string }): Promise<PhaseReport> {
  const orders = await censusOrders(opts.order);
  const census = new Set(orders.map((o) => o.id));
  const captured = new Set(
    rowsOf(
      await readQuery(sql`SELECT order_id FROM cutover_evidence WHERE subject_kind = 'order_returns' AND subject_id = order_id
                           ${opts.order ? sql`AND order_id = ${opts.order}` : sql``}`)
    ).map((r) => String(r.order_id))
  );
  const failed: CaptureFailure[] = [];
  for (const id of Array.from(captured).sort()) {
    if (!census.has(id)) failed.push({ orderId: id, reason: "left-census", detail: "captured, but no longer has return state" });
  }
  for (const o of orders) if (!captured.has(o.id)) failed.push({ orderId: o.id, reason: "not-captured", detail: "in the census now, never captured" });
  const toRead = orders.filter((o) => captured.has(o.id));
  const amphora = await readAmphoraForCensus(providers, toRead);
  failed.push(...amphora.failed);
  const failedIds = new Set(amphora.failed.map((f) => f.orderId));
  const drift: Array<{ orderId: string; drift: string[] }> = [];
  let evidenceRead = 0;
  for (const order of toRead) {
    if (failedIds.has(order.id)) continue;
    const read = await readEvidence(providers, order, amphora.byOrder.get(order.id) ?? []);
    if (!read.ok) {
      failed.push(read.failure);
      continue;
    }
    evidenceRead += read.items.length;
    const d = await evidenceDrift(order.id, read.items);
    if (d.length) drift.push({ orderId: order.id, drift: d });
  }
  const postconditions = await checkPostconditions("verify");
  return {
    phase: "verify", orders: orders.length, evidenceRead, evidenceWritten: 0,
    capture: { captured: 0, alreadyCaptured: toRead.length, failed, drift }, decisions: [], shortfalls: null, postconditions,
    opsItems: {}, ok: failed.length === 0 && drift.length === 0 && verdict(postconditions),
  };
}

/** The census orders with no capture (Rev 5 R5-3a): the record phase refuses to run while any exists. */
async function uncaptured(only?: string): Promise<string[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT o.id FROM orders o
       WHERE ${RETURN_STATE(sql`o`)} AND NOT ${CAPTURED(sql`o.id`)}
         ${only ? sql`AND o.id = ${only}` : sql``}
       ORDER BY o.id`)
  ).map((r) => String(r.id));
}

/**
 * RECORD phase (the runbook's `import-record`, Rev 5 R5-4) — after the
 * decisions, before drizzle/0019. No census re-discovery: it records from the
 * CAPTURED evidence (the writer reads the manifest and the Amphora record from
 * `cutover_evidence`; only each basket's Shopify return is read by id, typed,
 * and the pricing inputs once). It refuses to start while any census order
 * (in scope) is not captured. `--write`: every pending decision through the
 * HISTORICAL IMPORT writer, the legacy SELF attempts, the shortfall binding;
 * then b–h. ok = b–h empty and no decision held.
 */
export async function runRegistrationRecord(
  job: SystemTarget,
  opts: { write: boolean; order?: string }
): Promise<PhaseReport> {
  const orders = await censusOrders(opts.order);
  // Rev 5 code review (P2): coverage is GLOBAL even for `--order` — the
  // shortfall binding and postcondition g are global, so no scoped run may
  // write while any census order is uncaptured.
  const missing = await uncaptured();
  if (missing.length > 0) {
    return {
      phase: "record", orders: orders.length, evidenceRead: 0, evidenceWritten: 0,
      capture: { captured: 0, alreadyCaptured: orders.length - missing.length, failed: missing.map((orderId) => ({ orderId, reason: "not-captured" as const, detail: "run --phase import --write first" })), drift: [] },
      decisions: [], shortfalls: null, postconditions: {}, opsItems: {}, ok: false,
    };
  }
  let decisions: DecisionOutcome[] = [];
  let shortfalls = { bound: 0, unmatched: [] as string[] };
  if (opts.write) {
    decisions = await importPendingDecisions(job, opts.order);
    await recordSelfAttempts(job, orders.map((o) => o.id));
    shortfalls = await bindOpenShortfalls(job);
  } else {
    shortfalls.unmatched = rowsOf(
      await readQuery(sql`SELECT id FROM receipt_shortfalls WHERE registration_id IS NULL AND resolved_at IS NULL ORDER BY id`)
    ).map((r) => String(r.id));
  }
  const postconditions = await checkPostconditions("record");
  return {
    phase: "record", orders: orders.length, evidenceRead: 0, evidenceWritten: 0, capture: null, decisions, shortfalls, postconditions,
    opsItems: await importOpsItems(), ok: verdict(postconditions) && decisions.every((d) => d.kind === "recorded"),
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
    phase: "payments", orders: orders.length, evidenceRead: items.length, evidenceWritten, capture: null, decisions: [], shortfalls: null,
    postconditions, opsItems: await paymentOpsItems(), ok: verdict(postconditions),
  };
}

/** FINAL phase — read-only, after every migration, the residual decisions and the stock backfill. */
export async function checkFinal(): Promise<PhaseReport> {
  const postconditions = await checkPostconditions("final");
  return {
    phase: "final", orders: 0, evidenceRead: 0, evidenceWritten: 0, capture: null, decisions: [], shortfalls: null, postconditions,
    opsItems: { ...(await importOpsItems()), ...(await paymentOpsItems()) }, ok: verdict(postconditions),
  };
}
