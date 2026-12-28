import "server-only";
// F4-4a §4 / R3-1 / R3-6: the receipt decision, per PARCEL (registration) and
// SKU, in aggregate — never per order, never by line order.
//
//   supply   = the registration's stored `received_items[sku]` (written only by
//              the refresh (lib/parcels/refresh.ts), from a by-id Amphora read whose count is
//              finished) − Σ units already reserved on (registration, sku) —
//              and ONLY while the latest authoritative read still carries a
//              count (`count_state = 'counted'`, R1-A1, drizzle/0034);
//   demand   = Σ quantity of the registration's parcel lines of that SKU with
//              no reservation yet;
//   covered  ⇔ supply ≥ demand — then EVERY unreserved line of that SKU is
//              covered; otherwise every one of them is short. No ordering
//              decides who is paid: a short SKU is split only by a human
//              (`registration-ops allocate`, an `allocation` reservation).
//
// A line that already holds a reservation is covered (a money-only obligation
// reuses it, R3-1). The SQL below is the ONE definition: the admission CAS
// (lib/settlement/ledger.ts insertAdmission) refuses on it under the
// registration lock, and the gate/sweep read it for their typed outcomes.
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { ListedReturn } from "@/lib/server/amphoraListing";
import type { SystemTarget, WriteCapability } from "@/lib/server/identity";
import { WAREHOUSE_STATUSES, parseAmphoraStamp } from "@/lib/autoApproveGate";
import { everVerified } from "@/lib/trackingAttemptStates";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/**
 * Every outcome a line's receipt can have (§4, exhaustive). `covered` settles;
 * `short` is a shortfall case; every other one is an investigation (R3-6).
 */
export type ReceiptOutcome =
  | "covered"
  | "short"
  | "not_counted"
  | "not_in_warehouse"
  | "awaiting_registration"
  | "no_registration_record"
  /** R1-A1: the latest authoritative read is FINISHED with no usable count — an older count never stands in. */
  | "unreadable_count"
  /**
   * R1-A4 (D6-A): an undecided provider identity conflict is recorded against
   * the parcel (drizzle/0032). Its facts may be another record's: nothing is
   * paid from them until an operator decides the conflict
   * (scripts/resolve-identity-conflict.ts). The conflict row is the
   * disposition — no investigation is opened for it.
   */
  | "identity_contested";

export const RECEIPT_OUTCOMES: readonly ReceiptOutcome[] = [
  "covered",
  "short",
  "not_counted",
  "not_in_warehouse",
  "awaiting_registration",
  "no_registration_record",
  "unreadable_count",
  "identity_contested",
];

/**
 * R1-A1 (drizzle/0034): the CURRENT validity of a parcel's count, as the
 * latest authoritative read (D6: one whose status was written) decided it —
 * recorded apart from `received_items`, the last count ever read. Only
 * `counted` makes the stored count authority for paying.
 */
export type CountState = CountObservation["kind"];
export type CountAuthority = { state: CountState; detail: string | null };

/** Pure: the count authority one observation records. */
export function countAuthority(o: CountObservation): CountAuthority {
  switch (o.kind) {
    case "counted":
      return { state: "counted", detail: null };
    case "not_counted":
      return { state: "not_counted", detail: "the warehouse count is not finished (no time_processed)" };
    case "not_in_warehouse":
      return { state: "not_in_warehouse", detail: `status ${o.status}` };
    case "unreadable_count":
      return { state: "unreadable_count", detail: o.reason };
  }
}

/**
 * F4 cutover R2-3 / D3-A: a registration's facts as an observation WOULD
 * write them (lib/parcels/refresh.ts `observe` → `projection`): the count,
 * its current validity (R1-A1) and the status, null where the write leaves
 * the stored value. A dry run decides coverage over this overlay with the
 * SAME definition below; the stored path passes none.
 */
export type CoverageOverlay = ReadonlyArray<{
  registrationId: string;
  receivedItems: Record<string, number> | null;
  countState: CountState | null;
  status: string | null;
}>;

/**
 * Per productsorder row in `pos`: its live parcel (if any), its SKU and its
 * outcome. One row per requested id. `overlay` replaces a registration's
 * stored count/status exactly as the observer's write would
 * (COALESCE(new, stored)).
 */
export function coverageSql(pos: readonly number[], overlay: CoverageOverlay = []): SQL {
  const ids = sql`${`{${pos.map((p) => Number(p)).join(",")}}`}::int[]`;
  const warehouse = sql.raw(
    `ARRAY[${Array.from(WAREHOUSE_STATUSES).map((s) => `'${s}'`).join(", ")}]::text[]`
  );
  const ov = JSON.stringify(
    overlay.map((o) => ({ registration_id: o.registrationId, received_items: o.receivedItems, count_state: o.countState, status: o.status }))
  );
  const items = sql`COALESCE(ov.received_items, r.received_items)`;
  // R1-A1: the CURRENT validity of the count — never the mere presence of an older one.
  const counted = sql`COALESCE(ov.count_state, r.count_state)`;
  const status = sql`COALESCE(ov.status, r.status)`;
  return sql`
    SELECT w.po AS productsorder_id, l.registration_id, l.sku, l.quantity,
           COALESCE((${items} ->> l.sku)::int, 0) AS received,
           CASE
             WHEN rv.productsorder_id IS NOT NULL THEN 'covered'
             WHEN l.registration_id IS NULL THEN 'no_registration_record'
             -- R1-A4: the parcel's identity is contested — its facts prove nothing.
             WHEN EXISTS (SELECT 1 FROM provider_identity_conflicts pic
                           WHERE pic.registration_id = l.registration_id AND pic.resolved_at IS NULL)
               THEN 'identity_contested'
             WHEN ${counted} IS NULL AND r.amphora_return_id IS NULL
                  AND r.awaiting_registration_since IS NOT NULL THEN 'awaiting_registration'
             WHEN ${counted} IS NULL AND r.amphora_return_id IS NULL THEN 'no_registration_record'
             WHEN ${counted} IS NULL AND ${status} IS NOT NULL
                  AND NOT (upper(${status}) = ANY (${warehouse})) THEN 'not_in_warehouse'
             WHEN ${counted} IS NULL THEN 'not_counted'
             -- the latest authoritative read carries no count: not_counted, not_in_warehouse or unreadable_count
             WHEN ${counted} <> 'counted' THEN ${counted}
             WHEN COALESCE((${items} ->> l.sku)::int, 0)
                  - (SELECT COALESCE(sum(x.units), 0) FROM receipt_reservations x
                      WHERE x.registration_id = l.registration_id AND x.sku = l.sku)
                  >= (SELECT COALESCE(sum(d.quantity), 0) FROM parcel_lines d
                       WHERE d.registration_id = l.registration_id AND d.sku = l.sku
                         AND d.registration_state = 'live'
                         AND NOT EXISTS (SELECT 1 FROM receipt_reservations y
                                          WHERE y.productsorder_id = d.productsorder_id))
               THEN 'covered'
             ELSE 'short'
           END AS outcome
      FROM unnest(${ids}) AS w(po)
      LEFT JOIN receipt_reservations rv ON rv.productsorder_id = w.po
      LEFT JOIN parcel_lines l ON l.productsorder_id = w.po AND l.registration_state = 'live'
      LEFT JOIN parcel_registrations r ON r.id = l.registration_id AND r.order_id = l.order_id
      LEFT JOIN jsonb_to_recordset(${ov}::jsonb) AS ov(registration_id uuid, received_items jsonb, count_state text, status text)
             ON ov.registration_id = r.id`;
}

export type LineCoverage = {
  productsorderId: number;
  registrationId: string | null;
  sku: string | null;
  quantity: number | null;
  received: number;
  outcome: ReceiptOutcome;
};

const toCoverage = (r: any): LineCoverage => ({
  productsorderId: Number(r.productsorder_id),
  registrationId: r.registration_id ? String(r.registration_id) : null,
  sku: r.sku ?? null,
  quantity: r.quantity === null || r.quantity === undefined ? null : Number(r.quantity),
  received: Number(r.received ?? 0),
  outcome: r.outcome as ReceiptOutcome,
});

/** The coverage of `pos` as of now (a read: the admission CAS re-decides under the lock). */
export async function receiptCoverage(pos: readonly number[]): Promise<LineCoverage[]> {
  if (pos.length === 0) return [];
  return rowsOf(await readQuery(coverageSql(pos))).map(toCoverage);
}

/** R2-3: the coverage `pos` would have once these observations were written — a read, nothing written. */
export async function projectedCoverage(pos: readonly number[], overlay: CoverageOverlay): Promise<LineCoverage[]> {
  if (pos.length === 0) return [];
  return rowsOf(await readQuery(coverageSql(pos, overlay))).map(toCoverage);
}

/** The reservation a row holds (its received units, taken once), or null. */
export async function reservationOf(productsorderId: number): Promise<{ registrationId: string; units: number; source: string } | null> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT registration_id, units, source FROM receipt_reservations WHERE productsorder_id = ${productsorderId}`)
  );
  return row ? { registrationId: String(row.registration_id), units: Number(row.units), source: String(row.source) } : null;
}

/**
 * The receipt-only admission refusal, named by its first uncovered line —
 * `receipt:<outcome>:<registration>:<sku>:<row>`. Null when all are covered.
 */
export function receiptRefusal(coverage: readonly LineCoverage[]): string | null {
  const blocked = coverage.find((c) => c.outcome !== "covered");
  if (!blocked) return null;
  return `receipt:${blocked.outcome}:${blocked.registrationId ?? "-"}:${blocked.sku ?? "-"}:${blocked.productsorderId}`;
}

/** What one by-id Amphora read says about a registration's count. */
/** Amphora sends counts as strings — `"0"` is truthy, so never test one for
 *  truthiness. NaN for anything unparseable, AND for a missing or blank value:
 *  `Number("")` is 0, and an absent count is not evidence that nothing came. */
export function amphoraCount(value: unknown): number {
  const text = String(value ?? "").trim();
  return text === "" ? NaN : Number(text);
}

export type CountObservation =
  | { kind: "counted"; items: Record<string, number> }
  | { kind: "not_in_warehouse"; status: string }
  | { kind: "not_counted" }
  | { kind: "unreadable_count"; reason: string };

/**
 * Pure: the count an Amphora record carries, or why it carries none. Only a
 * record in a warehouse status whose count is FINISHED (`time_processed`) is a
 * count; every SKU's received units must parse, or the whole count is
 * unreadable (never a partial supply).
 *
 * M6 (plan 2026-12-16, main #62 R9): a FINISHED count whose `items` list is
 * empty names no SKU at all — it is not evidence that nothing came, so it is
 * `unreadable_count: "no-received-items"`, never "zero received". (A record
 * without `items` never gets here: the listing's read schema refuses it.)
 */
export function observeCount(ret: Pick<ListedReturn, "internal_status" | "time_processed" | "items">): CountObservation {
  const status = String(ret.internal_status ?? "").trim().toUpperCase();
  if (!WAREHOUSE_STATUSES.has(status)) return { kind: "not_in_warehouse", status: status || "(empty)" };
  if (parseAmphoraStamp(ret.time_processed) == null) return { kind: "not_counted" };
  if (!Array.isArray(ret.items) || ret.items.length === 0) return { kind: "unreadable_count", reason: "no-received-items" };
  const items: Record<string, number> = {};
  for (const item of ret.items) {
    const sku = String(item.sku ?? "").trim();
    if (!sku) return { kind: "unreadable_count", reason: "an item with no SKU" };
    const units = amphoraCount(item.quantity_received);
    if (!Number.isInteger(units) || units < 0) return { kind: "unreadable_count", reason: `unreadable count for ${sku}` };
    items[sku] = (items[sku] ?? 0) + units;
  }
  return { kind: "counted", items };
}

// The observer write is lib/parcels/refresh.ts (F4-3 §7, R1): the ONE writer
// of a registration's Amphora facts, its count included.

// ── investigations (R3-6) ────────────────────────────────────────────────────

export type InvestigationCause =
  | "unreadable_count"
  | "closed_in_shopify_with_payable_lines"
  | "non_open_shopify_return"
  | "no_registration_record"
  | "not_counted"
  | "not_in_warehouse"
  | "awaiting_registration"
  | "unreadable_shopify_read"
  | "missing_return_identity"
  | "admission_refused"
  /** F4-3 §7: Amphora said FINISHED and FINISHED_REJECTED for one parcel. */
  | "terminal_conflict"
  /** F4-3 §8: dispatched, and no receipt within RECEIPT_BOUND_DAYS. */
  | "stalled_before_receipt"
  /** D1: Amphora reported a non-exception status outside the rank (e.g. CANCELLED). */
  | "provider_status"
  /** D2: an AMPHORA collection booked (create confirmed) and no carrier assigned within 48 h. */
  | "no_carrier_assigned"
  /** T9: the stored status carries an EXCEPTION* (the refresh already alerted the incident). */
  | "status_exception"
  /** T9: the warehouse rejected the return (stored FINISHED_REJECTED). */
  | "rejected_by_warehouse"
  /** T9: the warehouse has the goods and counted them, and no receipt time is stored to measure grace from. */
  | "no_receipt_time"
  /** F2 (Codex F4-2/3 review): a live parcel with no Amphora return stored — nothing to observe, so nothing authorizes paying. */
  | "no_amphora_link";

/** Alerted at once; the rest (waiting on the warehouse) at 14 days, escalated at 21. */
export const IMMEDIATE_CAUSES = new Set<InvestigationCause>([
  "unreadable_count",
  "closed_in_shopify_with_payable_lines",
  "non_open_shopify_return",
  "no_registration_record",
  "unreadable_shopify_read",
  "missing_return_identity",
  "admission_refused",
  "terminal_conflict",
  "provider_status",
  "status_exception",
  "rejected_by_warehouse",
  "no_receipt_time",
  "no_amphora_link",
  // Opened only once their bound has passed (RECEIPT_BOUND_DAYS from the
  // dispatch evidence; 48 h from the confirmed create): the wait is over, so
  // the alert is owed at once.
  "stalled_before_receipt",
  "no_carrier_assigned",
]);
export const WAIT_ALERT_DAYS = 14;
export const WAIT_ESCALATE_DAYS = 21;

/**
 * What an investigation is about — always a real, stable id (Codex F11): a
 * parcel (optionally one submission in it), a submission, or — for a line in
 * no parcel and owned by no submission — the productsorder row itself. There
 * is no subjectless case; the table's CHECK refuses one too.
 */
export type InvestigationSubject =
  | { orderId: string; registrationId: string; submissionId: string | null; productsorderId?: undefined }
  | { orderId: string; registrationId: null; submissionId: string; productsorderId?: undefined }
  | { orderId: string; registrationId: null; submissionId: null; productsorderId: number };

export function subjectKey(s: InvestigationSubject): string {
  if (s.registrationId) return s.submissionId ? `reg:${s.registrationId}:sub:${s.submissionId}` : `reg:${s.registrationId}`;
  if (s.submissionId) return `sub:${s.submissionId}`;
  if (Number.isInteger(s.productsorderId) && (s.productsorderId as number) > 0) return `row:${s.productsorderId}`;
  throw new Error("an investigation needs a subject: a registration, a submission or a row");
}

/**
 * Open (or keep open) an investigation. `blocked_since` is set once, on the
 * first observation of this cause for this subject, and never moved (the
 * table's trigger refuses it): a re-observation only refreshes `detail`.
 */
export async function openInvestigation(
  job: SystemTarget,
  subject: InvestigationSubject,
  cause: InvestigationCause,
  detail: string,
  blockedSince: Date | null = null
): Promise<string> {
  const rows = rowsOf(await writeDb(job).execute(investigationStatement(subject, cause, detail, blockedSince)));
  return String(rows[0].id);
}

/** The same upsert as one statement, for a writer whose investigation must commit with its change (a CTE). */
export function investigationStatement(
  subject: InvestigationSubject,
  cause: InvestigationCause,
  detail: string,
  blockedSince: Date | null = null,
  /** Only if this holds (e.g. `EXISTS (SELECT 1 FROM up)` over the writer's CTE). */
  onlyIf: SQL = sql`true`
): SQL {
  return sql`
      INSERT INTO parcel_investigations (subject_key, registration_id, submission_id, productsorder_id, order_id, cause, detail, blocked_since)
      SELECT ${subjectKey(subject)}, ${subject.registrationId}::uuid, ${subject.submissionId}::uuid, ${subject.productsorderId ?? null}::int, ${subject.orderId},
             ${cause}, ${detail}, COALESCE(${blockedSince ? blockedSince.toISOString() : null}::timestamptz, now())
       WHERE ${onlyIf}
      ON CONFLICT (subject_key, cause) WHERE resolved_at IS NULL
        DO UPDATE SET detail = excluded.detail
      RETURNING id`;
}

/**
 * Close every open investigation whose subject's payable lines have all
 * COMPLETED settlement (Codex F12): each one's submission line carries
 * `settled_at`, which settlement stamps only once every operation it needs is
 * done. A reservation alone — an operator allocation, an admission still in
 * flight or rejected — is not settlement and closes nothing. A subject with no
 * owned line has nothing to settle and stays open for a human (a disposition
 * or a transfer, via `registration-ops resolve-investigation`). Nothing else
 * closes one automatically — a timeout never substitutes for receipt evidence.
 */
export async function resolveSettledInvestigations(job: SystemTarget): Promise<number> {
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      WITH subject_lines AS (
        -- A parcel subject is EVERY live line of the parcel (Codex verify
        -- F12): owned or not. A parcel-and-submission subject is that
        -- submission's lines in it.
        SELECT i.id, l.productsorder_id AS po, l.submission_id, (l.submission_id IS NULL) AS unowned
          FROM parcel_investigations i
          JOIN parcel_lines l ON l.registration_id = i.registration_id AND l.registration_state = 'live'
                             AND (i.submission_id IS NULL OR l.submission_id = i.submission_id)
         WHERE i.resolved_at IS NULL AND i.registration_id IS NOT NULL
        UNION ALL
        SELECT i.id, sl.productsorder_id, sl.submission_id, false
          FROM parcel_investigations i JOIN submission_lines sl ON sl.submission_id = i.submission_id
         WHERE i.resolved_at IS NULL AND i.registration_id IS NULL AND i.submission_id IS NOT NULL
        UNION ALL
        SELECT i.id, i.productsorder_id, sl.submission_id, false
          FROM parcel_investigations i
          LEFT JOIN submission_lines sl ON sl.productsorder_id = i.productsorder_id AND sl.settled_at IS NOT NULL
         WHERE i.resolved_at IS NULL AND i.productsorder_id IS NOT NULL
      ),
      done AS (
        -- Complete only on terminal EVIDENCE for every line of the subject
        -- (Codex verify 2), never on current selection state:
        --  (a) a settled submission line — the owner's for an owned line, any
        --      settling submission's for an unowned one;
        --  (b) a historical receipt reservation (a legacy sibling settled or
        --      refunded before the ledger: its unit was spent, legacyParcel);
        --  (c) an operator's line disposition.
        -- Anything else (an unconfirmed unowned line included) keeps the case
        -- open until an operator disposes of it.
        SELECT sj.id FROM subject_lines sj
         GROUP BY sj.id
        HAVING bool_and(
                 EXISTS (SELECT 1 FROM submission_lines sl
                          WHERE sl.productsorder_id = sj.po AND sl.settled_at IS NOT NULL
                            AND (sj.unowned OR sl.submission_id = sj.submission_id))
                 OR EXISTS (SELECT 1 FROM receipt_reservations rr
                             WHERE rr.productsorder_id = sj.po AND rr.source = 'historical')
                 OR EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = sj.po))
      )
      UPDATE parcel_investigations i
         SET resolved_at = now(), resolution = 'settled', resolved_by = 'receipt-sweep'
        FROM done WHERE i.id = done.id
      RETURNING i.id`)
  );
  return rows.length;
}

// ── reads the gate and the sweep share ───────────────────────────────────────

export type ParcelRef = { id: string; orderId: string; amphoraReturnId: string | null; state: string };

export async function registrationsByIds(ids: readonly string[]): Promise<ParcelRef[]> {
  if (ids.length === 0) return [];
  const list = sql`${`{${ids.join(",")}}`}::uuid[]`;
  return rowsOf(
    await readQuery(sql`SELECT id, order_id, amphora_return_id, state FROM parcel_registrations WHERE id = ANY (${list}) ORDER BY id`)
  ).map((r) => ({
    id: String(r.id),
    orderId: String(r.order_id),
    amphoraReturnId: r.amphora_return_id ? String(r.amphora_return_id) : null,
    state: String(r.state),
  }));
}

/**
 * D6: a parcel's Amphora facts AS STORED by the one writer (refresh.ts) — the
 * only Amphora input settlement decides from, never a raw provider record.
 * `disputed` names an open investigation that says the stored facts are not a
 * basis for paying (FINISHED vs FINISHED_REJECTED, a status outside the rank).
 */
export type StoredParcelFacts = {
  id: string;
  /**
   * F1: the version of these facts (refresh.ts's CAS counter). An automatic
   * admission carries it as its observation authority; the locked admission
   * refuses when it moved (lib/settlement/ledger.ts insertAdmission).
   */
  factVersion: number;
  status: string | null;
  statusException: string | null;
  receivedAt: Date | null;
  disputed: InvestigationCause | null;
  /** The method of the parcel's live shipments (null: none, or mixed). */
  lane: string | null;
  /** The parcel's carrier number (null: no carrier assigned yet). */
  locator: string | null;
  /**
   * T9 / §8: the parcel's dispatch evidence, earliest of — a label created
   * for it, an approval confirmed, an attempt ever verified (the customer's
   * posted SELF parcel; legacy ones have no approval effect), and for the
   * AMPHORA lane its create confirmed (Amphora's own label/collection).
   */
  dispatchedAt: Date | null;
  /** D2: when its amphora_create was confirmed (provider or applied operator resolution). */
  createConfirmedAt: Date | null;
};

/**
 * R1-A13: THE admission dispute set — an open investigation of one of these
 * causes says the parcel's stored facts are no basis for paying. One list,
 * read by the gate (`storedFactsByIds`, dry and armed alike) and by the
 * locked admission CAS (lib/settlement/ledger.ts `observationStillHolds`),
 * so a dry forecast and an armed commit decide from the same authority.
 */
export const FACT_DISPUTE_CAUSES: readonly InvestigationCause[] = ["provider_status", "status_exception", "terminal_conflict"];
export const factDisputeCausesSql = () => sql`${`{${FACT_DISPUTE_CAUSES.join(",")}}`}::text[]`;

export async function storedFactsByIds(ids: readonly string[]): Promise<Map<string, StoredParcelFacts>> {
  if (ids.length === 0) return new Map();
  const list = sql`${`{${ids.join(",")}}`}::uuid[]`;
  const causes = factDisputeCausesSql();
  const rows = rowsOf(
    await readQuery(sql`
      WITH confirmed AS (
        SELECT sh.registration_id, e.kind, min(e.outcome_at) AS at
          FROM shipment_effects e JOIN return_shipments sh ON sh.id = e.shipment_id
         WHERE sh.registration_id = ANY (${list}) AND e.kind IN ('amphora_create', 'amphora_approve')
           AND (e.state = 'confirmed' OR (e.state = 'resolved' AND e.resolution = 'confirmed' AND e.applied_at IS NOT NULL))
         GROUP BY sh.registration_id, e.kind
      )
      SELECT r.id, r.fact_version, r.status, r.status_exception, r.received_at, r.locator,
             (SELECT i.cause FROM parcel_investigations i
               WHERE i.registration_id = r.id AND i.resolved_at IS NULL AND i.cause = ANY (${causes})
               ORDER BY i.cause LIMIT 1) AS disputed,
             (SELECT CASE WHEN count(DISTINCT sh.method) = 1 THEN min(sh.method) END FROM return_shipments sh
               WHERE sh.registration_id = r.id AND sh.cancelled_at IS NULL) AS lane,
             (SELECT at FROM confirmed c WHERE c.registration_id = r.id AND c.kind = 'amphora_create') AS create_at,
             (SELECT at FROM confirmed c WHERE c.registration_id = r.id AND c.kind = 'amphora_approve') AS approve_at,
             (SELECT min(l.created_at) FROM return_labels l WHERE l.registration_id = r.id) AS label_at,
             (SELECT min(t.decided_at) FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id
               WHERE sh.registration_id = r.id AND ${everVerified(sql`t`)}) AS verified_at
        FROM parcel_registrations r WHERE r.id = ANY (${list})`)
  );
  return new Map(
    rows.map((r) => [
      String(r.id),
      {
        id: String(r.id),
        factVersion: Number(r.fact_version),
        status: r.status ?? null,
        statusException: r.status_exception ?? null,
        receivedAt: r.received_at ? new Date(r.received_at) : null,
        disputed: (r.disputed ?? null) as InvestigationCause | null,
        lane: r.lane ?? null,
        locator: r.locator ?? null,
        dispatchedAt: earliest([r.label_at, r.approve_at, r.verified_at, r.lane === "AMPHORA" ? r.create_at : null]),
        createConfirmedAt: r.create_at ? new Date(r.create_at) : null,
      },
    ])
  );
}

/**
 * F4 cutover R2-3 / D3-A: the stored facts as an observation's write would
 * leave them — the same rules as the observer's statement (lib/parcels/
 * refresh.ts persistObservation): COALESCE for status, receipt time and
 * count; the exception and the locator as decided; the disputes it opens
 * join the open ones (the lowest cause is the one reported, as
 * `storedFactsByIds` orders them). Pure.
 */
export type FactProjection = {
  registrationId: string;
  factVersion: number;
  status: string | null;
  statusException: { value: string | null } | null;
  receivedAt: Date | null;
  locator: string | null;
  disputes: readonly InvestigationCause[];
};

export function projectStoredFacts(stored: StoredParcelFacts, p: FactProjection): StoredParcelFacts {
  const disputes = [...(stored.disputed ? [stored.disputed] : []), ...p.disputes].sort();
  return {
    ...stored,
    factVersion: p.factVersion,
    status: p.status ?? stored.status,
    statusException: p.statusException ? p.statusException.value : stored.statusException,
    receivedAt: p.receivedAt ?? stored.receivedAt,
    locator: p.locator,
    disputed: disputes[0] ?? null,
  };
}

const earliest = (stamps: unknown[]): Date | null => {
  const ms = stamps.filter((s) => s !== null && s !== undefined).map((s) => new Date(s as string).getTime()).filter(Number.isFinite);
  return ms.length ? new Date(Math.min(...ms)) : null;
};

/** One SKU of one parcel: what was counted, reserved, still owed, and in total declared. */
export type SkuBalance = { sku: string; received: number; reserved: number; unreserved: number; declared: number };

/** Per SKU of a live registration's lines (the aggregate §4 decides on). */
export async function skuBalances(registrationId: string): Promise<SkuBalance[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT l.sku,
             COALESCE((r.received_items ->> l.sku)::int, 0) AS received,
             (SELECT COALESCE(sum(x.units), 0) FROM receipt_reservations x
               WHERE x.registration_id = r.id AND x.sku = l.sku)::int AS reserved,
             COALESCE(sum(l.quantity) FILTER (WHERE NOT EXISTS (
               SELECT 1 FROM receipt_reservations y WHERE y.productsorder_id = l.productsorder_id)), 0)::int AS unreserved,
             sum(l.quantity)::int AS declared
        FROM parcel_lines l JOIN parcel_registrations r ON r.id = l.registration_id
       WHERE l.registration_id = ${registrationId} AND l.registration_state = 'live'
       GROUP BY l.sku, r.id, r.received_items
       ORDER BY l.sku`)
  ).map((r) => ({
    sku: String(r.sku),
    received: Number(r.received),
    reserved: Number(r.reserved),
    unreserved: Number(r.unreserved),
    declared: Number(r.declared),
  }));
}

/** The live registrations the sweep looks at: any with an unreserved line, plus `extra`. */
export async function registrationsToObserve(extra: readonly string[]): Promise<string[]> {
  const list = sql`${`{${extra.join(",")}}`}::uuid[]`;
  return rowsOf(
    await readQuery(sql`
      SELECT r.id FROM parcel_registrations r
       WHERE r.state = 'live'
         AND (r.id = ANY (${list})
              OR EXISTS (SELECT 1 FROM parcel_lines l
                          WHERE l.registration_id = r.id AND l.registration_state = 'live'
                            AND NOT EXISTS (SELECT 1 FROM receipt_reservations x WHERE x.productsorder_id = l.productsorder_id)))
       ORDER BY r.id`)
  ).map((r) => String(r.id));
}

/** A parcel's unreserved lines with their owner and Shopify return (for the Shopify half of the sweep). */
/**
 * The live lines of each parcel that hold no receipt reservation, read in ONE
 * statement (R1-A10: the sweep reads them before its per-parcel loop, so the
 * read is bounded by one query, never one per parcel). Every requested id is
 * a key; a parcel with no such line maps to [].
 */
export async function unreservedLinesOf(
  registrationIds: readonly string[]
): Promise<Map<string, Array<{ productsorderId: number; submissionId: string | null; returnId: string | null; sku: string }>>> {
  const out = new Map<string, Array<{ productsorderId: number; submissionId: string | null; returnId: string | null; sku: string }>>(
    registrationIds.map((id) => [id, []])
  );
  if (registrationIds.length === 0) return out;
  for (const r of rowsOf(
    await readQuery(sql`
      SELECT l.registration_id, l.productsorder_id, l.submission_id, p.return_id, l.sku
        FROM parcel_lines l JOIN productsorder p ON p.id = l.productsorder_id AND p.order_id = l.order_id
       WHERE l.registration_id IN (${sql.join(registrationIds.map((id) => sql`${id}::uuid`), sql`, `)})
         AND l.registration_state = 'live'
         AND NOT EXISTS (SELECT 1 FROM receipt_reservations x WHERE x.productsorder_id = l.productsorder_id)
       ORDER BY l.registration_id, l.productsorder_id`)
  )) {
    out.get(String(r.registration_id))?.push({
      productsorderId: Number(r.productsorder_id),
      submissionId: r.submission_id ? String(r.submission_id) : null,
      returnId: r.return_id ? String(r.return_id) : null,
      sku: String(r.sku),
    });
  }
  return out;
}

export type InvestigationRow = {
  id: string;
  subjectKey: string;
  registrationId: string | null;
  submissionId: string | null;
  orderId: string;
  cause: InvestigationCause;
  detail: string | null;
  blockedSince: Date;
  alertStage: number;
  firstAlertAcceptedAt: Date | null;
};

export async function listOpenInvestigations(): Promise<InvestigationRow[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT id, subject_key, registration_id, submission_id, order_id, cause, detail, blocked_since,
             alert_stage, first_alert_accepted_at
        FROM parcel_investigations WHERE resolved_at IS NULL ORDER BY blocked_since, id`)
  ).map((r) => ({
    id: String(r.id),
    subjectKey: String(r.subject_key),
    registrationId: r.registration_id ? String(r.registration_id) : null,
    submissionId: r.submission_id ? String(r.submission_id) : null,
    orderId: String(r.order_id),
    cause: r.cause as InvestigationCause,
    detail: r.detail ?? null,
    blockedSince: new Date(r.blocked_since),
    alertStage: Number(r.alert_stage),
    firstAlertAcceptedAt: r.first_alert_accepted_at ? new Date(r.first_alert_accepted_at) : null,
  }));
}

export const investigationAlertKey = (row: Pick<InvestigationRow, "id">, stage: 1 | 2) => `investigation:${row.id}:stage${stage}`;

/** Advance open investigations whose current-stage alert Postmark ACCEPTED (the outbox's own accepted_at). */
export async function advanceInvestigationStages(job: SystemTarget): Promise<void> {
  await writeDb(job).execute(sql`
    UPDATE parcel_investigations i
       SET alert_stage = 1, first_alert_accepted_at = a.accepted_at
      FROM ops_alerts a
     WHERE a.dedupe_key = 'investigation:' || i.id || ':stage1' AND a.accepted_at IS NOT NULL
       AND i.alert_stage = 0 AND i.resolved_at IS NULL`);
  await writeDb(job).execute(sql`
    UPDATE parcel_investigations i
       SET alert_stage = 2
      FROM ops_alerts a
     WHERE a.dedupe_key = 'investigation:' || i.id || ':stage2' AND a.accepted_at IS NOT NULL
       AND i.alert_stage = 1 AND i.resolved_at IS NULL`);
}

/**
 * Which alert an open investigation is owed now. A cause a human must look at
 * (IMMEDIATE_CAUSES) alerts at once and escalates 7 days after the first alert
 * was accepted; a parcel waiting on the warehouse alerts 14 days after it was
 * first blocked and escalates at 21 (R3-6: every clock runs from blocked_since).
 */
export function dueInvestigationStage(
  row: Pick<InvestigationRow, "cause" | "alertStage" | "blockedSince" | "firstAlertAcceptedAt">,
  now: Date
): 1 | 2 | null {
  const DAY = 86_400_000;
  const age = now.getTime() - row.blockedSince.getTime();
  if (IMMEDIATE_CAUSES.has(row.cause)) {
    if (row.alertStage === 0) return 1;
    if (row.alertStage === 1 && row.firstAlertAcceptedAt && now.getTime() - row.firstAlertAcceptedAt.getTime() >= 7 * DAY) return 2;
    return null;
  }
  if (row.alertStage === 0 && age >= WAIT_ALERT_DAYS * DAY) return 1;
  if (row.alertStage === 1 && age >= WAIT_ESCALATE_DAYS * DAY) return 2;
  return null;
}
