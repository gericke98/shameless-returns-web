import "server-only";
// F4-4a §5 [F4] + rev 3 S1: the ONE writer of a legacy parcel.
//
// Which Shopify returns travel in which physical parcel is a HUMAN decision
// (`parcel_decisions`, written by `registration-ops decide` from the census
// sheet) — nothing auto-links. `recordLegacyParcel(decision)` records it in ONE
// transaction, under the row locks then the parcel lock:
//   - the registration (origin legacy, carrying the decision), if new;
//   - `parcel_lines` for the WHOLE manifest (the Shopify Return read by id at
//     cutover, `cutover_evidence`): a row a submission already owns is owned
//     (its link and shipment recorded), every other row unowned — so a
//     refunded sibling is never lost;
//   - NO submission (F4 merge Rev 6 R6-1, #63 D4 = A): an unsettled row no
//     submission owns is AWAITING TERMS. Under D1 = B (Rev 7, Q2 = A) no
//     writer gives such a row terms: it is a postcondition-a blocker until a
//     person disposes it (`registration-ops dispose`, line_dispositions). A
//     money approval for a SETTLED row is the one acceptance writer that links
//     to this parcel (lib/settlement/legacy.ts `recordApprovedLegacySubmission`).
//     Nothing here values a basket, reads a fee table, variant facts or SKUs,
//     or holds stock;
//   - a `historical` reservation for every settled manifest row (it consumed
//     its received unit before the ledger, R3-1);
//   - the decided label bound to the registration (R3-8).
// Membership is checked against the manifest both ways, by return line id:
// every manifest line has exactly one row with that id and quantity, and every
// row of the order claiming that return is in the manifest. Any mismatch
// refuses the whole decision.
//
// Idempotent: a second call finds the registration (one per decision) and the
// submissions already recorded, and writes nothing new.
import { randomUUID } from "node:crypto";
import { eq, sql, type SQL } from "drizzle-orm";
import db, { readQuery, writeDb } from "@/db/drizzle";
import { orders, productsOrder } from "@/db/schema";
import type { WriteCapability } from "@/lib/server/identity";
import { censusReadLock, cutoverNumberLock, orderLock, rowHolders, rowLocks, withFrozenMembers } from "./locks";
import { decisionTouched, parcelCensusRows } from "./cutover";
import { withFrozenReturnMethod } from "./frozenReturnMethod";
import { ownerOfRow, standingReconciliations } from "@/lib/settlement/ledger";
import { idListOf } from "@/lib/settlement/legacyTerms";
import { settledRow, settledRows } from "@/lib/settlement/settled";
import { holdsRow, isReconciled } from "@/lib/submissionStates";
import { orderRecordLanguage } from "@/lib/emailLanguage";
import type { WriterSchema } from "@/lib/cutover/writerSchema";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** What an operator decided for one physical parcel of an order. */
export type ParcelDecisionPayload = {
  /** The Shopify returns (gids) that travel in this parcel. */
  returns: string[];
  method: "CORREOS" | "AMPHORA" | "SELF";
  /** The Amphora record that travels with this parcel (its by-id read is in cutover_evidence). */
  amphoraReturnId: string | null;
  /** The Correos label of this parcel (return_labels.id). */
  labelId: number | null;
  // No locator / carrier / status here (Codex F16, R3-4): the registration's
  // physical facts come from the EVIDENCE the decision names, never from what
  // a sheet cell says — see physicalFacts.
};

export type PhysicalFacts = { locator: string | null; carrier: string | null; carrierUrl: string | null; status: string | null };

/**
 * The registration's physical facts, by field authority (R3-4):
 *   CORREOS  locator from the decided label (else the snapshot's order
 *            locator), carrier CORREOS; Amphora's carrier is ignored (it stays
 *            as read in cutover_evidence) — only its status is kept;
 *   AMPHORA  locator, carrier, URL and status from the Amphora by-id read;
 *   SELF     carrier from the Amphora read when there is a ticket, else the
 *            customer's own tracking as the snapshot holds it (the same source
 *            the legacy SELF attempt keeps).
 * A named label or Amphora record with no evidence refuses the decision.
 */
/** F-R4-2 (M4): the carrier numbers a parcel's subjects hold, beside the facts the writer resolves. */
export type ParcelNumbers = { label: string | null; amphora: string | null; amphoraCarrier: string | null };

export async function physicalFacts(
  orderId: string,
  payload: ParcelDecisionPayload
): Promise<{ ok: true; facts: PhysicalFacts; numbers: ParcelNumbers } | { ok: false; held: string }> {
  let amphora: any = null;
  if (payload.amphoraReturnId) {
    const [row] = rowsOf(
      await readQuery(sql`SELECT payload FROM cutover_evidence
                           WHERE subject_kind = 'amphora_record' AND subject_id = ${payload.amphoraReturnId} AND order_id = ${orderId}`)
    );
    if (!row) return { ok: false, held: `no-amphora-evidence:${payload.amphoraReturnId}` };
    amphora = row.payload;
  }
  let label: { tracking_number: string } | null = null;
  if (payload.labelId !== null) {
    const [row] = rowsOf(
      await readQuery(sql`SELECT tracking_number FROM return_labels WHERE id = ${payload.labelId} AND order_id = ${orderId}`)
    );
    if (!row) return { ok: false, held: `no-label:${payload.labelId}` };
    label = row;
  }
  const [snap] = rowsOf(await readQuery(sql`SELECT order_columns FROM order_return_snapshots WHERE order_id = ${orderId}`));
  const order = (snap?.order_columns ?? {}) as Record<string, string | null>;
  const text = (v: unknown) => (v === null || v === undefined || String(v).trim() === "" ? null : String(v));
  const status = amphora ? text(amphora.internal_status) : null;
  const numbers: ParcelNumbers = {
    label: label ? text(label.tracking_number) : null,
    amphora: amphora ? text(amphora.carrier_number) : null,
    amphoraCarrier: amphora ? text(amphora.carrier) : null,
  };
  if (payload.method === "CORREOS") {
    const locator = label ? label.tracking_number : text(order.locator);
    return { ok: true, numbers, facts: { locator, carrier: "CORREOS", carrierUrl: null, status } };
  }
  if (payload.method === "AMPHORA" || amphora) {
    return {
      ok: true,
      numbers,
      facts: amphora
        ? { locator: text(amphora.carrier_number), carrier: text(amphora.carrier), carrierUrl: text(amphora.carrier_url), status }
        : { locator: null, carrier: null, carrierUrl: null, status: null },
    };
  }
  return { ok: true, numbers, facts: { locator: text(order.locator), carrier: text(order.carrier), carrierUrl: text(order.carrier_url), status: null } };
}

/** drizzle/0021's canonical carrier number (letters and digits, upper case), or null. */
export const numberKey = (x: string | null | undefined): string | null => {
  const s = (x ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return s === "" ? null : s;
};

/**
 * F-R4-2 (M4): what a parcel's reviewed method and its subjects' physical
 * facts must agree on before anything immutable is written — or null.
 *   parcel-method-mismatch:…   AMPHORA names its Amphora record; a label is a
 *                              Correos label (its parcel is CORREOS, or AMPHORA
 *                              through a record Correos carries); a CORREOS
 *                              parcel's Amphora record is carried by Correos;
 *                              a SELF parcel names no label.
 *   parcel-numbers-disagree:…  the label's and the record's numbers differ, or
 *                              the number the writer would register is neither.
 */
export function parcelPhysicalProblem(payload: ParcelDecisionPayload, numbers: ParcelNumbers, facts: PhysicalFacts): string | null {
  const recordCarrier = numberKey(numbers.amphoraCarrier);
  if (payload.method === "AMPHORA" && !payload.amphoraReturnId) return "parcel-method-mismatch:AMPHORA-without-amphora-record";
  if (payload.method === "SELF" && payload.labelId !== null) return "parcel-method-mismatch:SELF-with-label";
  if (payload.method === "CORREOS" && payload.amphoraReturnId && recordCarrier !== "CORREOS") {
    return `parcel-method-mismatch:CORREOS-record-carried-by-${numbers.amphoraCarrier ?? "nobody"}`;
  }
  if (payload.method === "AMPHORA" && payload.labelId !== null && recordCarrier !== "CORREOS") {
    return `parcel-method-mismatch:label-with-record-carried-by-${numbers.amphoraCarrier ?? "nobody"}`;
  }
  const held = Array.from(new Set([numberKey(numbers.label), numberKey(numbers.amphora)].filter((x): x is string => x !== null)));
  if (held.length > 1) return `parcel-numbers-disagree:${held.join("/")}`;
  const resolved = numberKey(facts.locator);
  if (held.length === 1 && resolved !== held[0]) return `parcel-numbers-disagree:${held[0]}/${resolved ?? "none"}`;
  return null;
}

/**
 * F-R5-3: THE physical verdict of a parcel — the facts the writer would
 * register (`physicalFacts`, the same reads) judged by `parcelPhysicalProblem`,
 * with the canonical number the decision claims. One function for every
 * reader: decide (`ops.ts` planOrder), the sheet's suggestion (through
 * planOrder), `recordParcelDecision` and the registration writer.
 */
export async function parcelPhysicalVerdict(
  orderId: string,
  payload: ParcelDecisionPayload
): Promise<{ ok: true; facts: PhysicalFacts; numbers: ParcelNumbers; numberKey: string | null } | { ok: false; held: string }> {
  const physical = await physicalFacts(orderId, payload);
  if (!physical.ok) return physical;
  const held = parcelPhysicalProblem(payload, physical.numbers, physical.facts);
  if (held) return { ok: false, held };
  return { ok: true, facts: physical.facts, numbers: physical.numbers, numberKey: numberKey(physical.facts.locator) };
}

/** The manifest of one Shopify return as the cutover read it by id (`cutover_evidence`). */
export type ManifestLine = { returnLineItemId: string; quantity: number; sku: string };
export type ReturnEvidence = { orderGid: string; status: string; lines: ManifestLine[] };

export type LegacyParcelResult =
  | {
      ok: true;
      registrationId: string;
      /** The submissions that already owned rows of this parcel, now linked to it. */
      submissions: string[];
      /** Rev 6 R6-1 / Rev 7 B1: the unsettled rows no submission owns, in this parcel — postcondition-a blockers until a person disposes them. */
      awaitingTerms: number[];
    }
  | { ok: false; held: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Rev 7 B5: the first reason the decided returns cannot travel in a parcel of
 * this order, read from the CAPTURE under the order — or NULL. Checked inside
 * both writers' transactions (the decision writer and the registration
 * writer), each on its own:
 *   return-not-of-order:<gid>     not captured under this order;
 *   return-status-missing:<gid>   the capture holds no status (never guessed);
 *   return-not-open:<status>      CANCELED or DECLINED in Shopify (a historical
 *                                 CLOSED return stays decidable);
 *   manifest-mismatch:<gid>:…     the manifest and the order's rows disagree:
 *                                 each line one row of this return, its
 *                                 quantity, a SKU; no row of the return
 *                                 outside the manifest.
 */
export const parcelCaptureProblem = (orderId: string, returns: readonly string[]) => sql`(
  WITH v AS (SELECT jsonb_array_elements_text(${JSON.stringify(returns)}::jsonb) AS gid),
       e AS (SELECT v.gid, c.payload FROM v
               LEFT JOIN cutover_evidence c ON c.subject_kind = 'shopify_return' AND c.subject_id = v.gid AND c.order_id = ${orderId}),
       m AS (SELECT e.gid, l.value AS l FROM e, jsonb_array_elements(coalesce(e.payload -> 'lines', '[]'::jsonb)) l WHERE e.payload IS NOT NULL)
  SELECT x.problem FROM (
    SELECT 1 AS k, e.gid AS g, 'return-not-of-order:' || e.gid AS problem FROM e WHERE e.payload IS NULL
    UNION ALL
    SELECT 2, e.gid, 'return-status-missing:' || e.gid FROM e WHERE e.payload IS NOT NULL AND coalesce(e.payload ->> 'status', '') = ''
    UNION ALL
    SELECT 3, e.gid, 'return-not-open:' || (e.payload ->> 'status') FROM e WHERE e.payload ->> 'status' IN ('CANCELED', 'DECLINED')
    UNION ALL
    SELECT 4, m.gid, 'manifest-mismatch:' || m.gid || ':' || coalesce(m.l ->> 'returnLineItemId', '?') FROM m
     WHERE coalesce(m.l ->> 'sku', '') = ''
        OR (SELECT count(*) FROM productsorder p WHERE p.order_id = ${orderId} AND p.return_line_item_id = m.l ->> 'returnLineItemId') <> 1
        OR NOT EXISTS (SELECT 1 FROM productsorder p
                        WHERE p.order_id = ${orderId} AND p.return_line_item_id = m.l ->> 'returnLineItemId'
                          AND p.return_id = m.gid AND p.quantity::text = m.l ->> 'quantity')
    UNION ALL
    SELECT 5, e.gid, 'manifest-mismatch:' || e.gid || ':row-' || p.id || '-not-in-manifest'
      FROM e JOIN productsorder p ON p.order_id = ${orderId} AND p.return_id = e.gid
     WHERE e.payload IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM m WHERE m.gid = e.gid AND m.l ->> 'returnLineItemId' = p.return_line_item_id)
  ) x ORDER BY x.k, x.g, x.problem LIMIT 1)`;

const assertCaptured = (orderId: string, returns: readonly string[]) =>
  sql`SELECT assert_true(x.problem IS NULL, coalesce(x.problem, '')) FROM (SELECT ${parcelCaptureProblem(orderId, returns)} AS problem) x`;

/**
 * Record an operator's decision (the census sheet row) under the STABLE id
 * the decision carries (Rev 7 B5, rule 4: the sheet's decision_id — a replay
 * names it, never found again by payload or label). Nothing links without one.
 */
export async function recordParcelDecision(
  cap: WriteCapability,
  input: { decisionId: string; orderId: string; payload: ParcelDecisionPayload; decidedBy: string; censusRunId: string; evidence: unknown }
): Promise<string> {
  if (!input.decidedBy.trim()) throw new Error("a parcel decision names who took it");
  if (!UUID.test(input.decisionId)) throw new Error("a parcel decision carries its stable id (a uuid)");
  if (!UUID.test(input.censusRunId)) {
    throw new Error("a parcel decision names the published census run it was reviewed on");
  }
  if (input.payload.returns.length === 0) throw new Error("a parcel decision names the Shopify returns that travel in it");
  const id = input.decisionId;
  // Rev 5 code review (P1-4): the decision proves its subjects at the write —
  // each was captured under THIS order (cutover_evidence; a label is the
  // order's return_labels row) and none is disposed. Checked in the same
  // transaction as the insert (RG001 refuses it whole).
  const subjects: Array<{ kind: string; id: string }> = [
    ...input.payload.returns.map((r) => ({ kind: "shopify_return", id: r })),
    ...(input.payload.amphoraReturnId ? [{ kind: "amphora_record", id: input.payload.amphoraReturnId }] : []),
    ...(input.payload.labelId !== null && input.payload.labelId !== undefined ? [{ kind: "label", id: String(input.payload.labelId) }] : []),
  ];
  const named = sql`(VALUES ${sql.join(subjects.map((x) => sql`(${x.kind}, ${x.id})`), sql`, `)}) AS v(kind, id)`;
  // Codex code review 9: like decide, the decision keeps the carrier number it
  // was reviewed with (evidence.number_key), which the registration writer requires.
  const physical = await parcelPhysicalVerdict(input.orderId, input.payload);
  if (!physical.ok) throw new Error(`a parcel decision's physical facts: ${physical.held}`);
  const evidence = { ...((input.evidence ?? {}) as Record<string, unknown>), number_key: physical.numberKey };
  await writeDb(cap).transact([
    // Rev 7.1 change 4: the order row lock first — the one every subject
    // decision writer (dispositions.ts, link, the record writers) takes — so
    // this check and a disposition of the same subject are serialized.
    orderLock(input.orderId),
    sql`SELECT assert_true(NOT EXISTS (
          SELECT 1 FROM ${named}
           WHERE NOT (CASE WHEN v.kind = 'label'
                           THEN EXISTS (SELECT 1 FROM return_labels l WHERE l.id::text = v.id AND l.order_id = ${input.orderId})
                           ELSE EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = v.kind AND e.subject_id = v.id AND e.order_id = ${input.orderId}) END)),
          ${`decision-subject-not-of-order:${input.orderId}`})`,
    sql`SELECT assert_true(NOT EXISTS (
          SELECT 1 FROM ${named} JOIN parcel_dispositions x ON x.subject_kind = v.kind AND x.subject_id = v.id),
          ${`decision-subject-disposed:${input.orderId}`})`,
    // Rev 7 B5: each return captured under this order, its status known and
    // open or historically closed, its manifest equal to the order's rows.
    assertCaptured(input.orderId, input.payload.returns),
    sql`SELECT assert_true(NOT EXISTS (SELECT 1 FROM parcel_decisions WHERE id = ${id}::uuid), ${`decision-id-reused:${id}`})`,
    // Rev 7 B4: decided on the PUBLISHED census run the person reviewed; the
    // decision keeps that run's classification of its rows (the run is
    // immutable, so this is the reviewed snapshot, never a fresh read), and
    // the registration writer revalidates it.
    censusReadLock(),
    sql`SELECT assert_true(EXISTS (SELECT 1 FROM residual_census_runs WHERE id = ${input.censusRunId}::uuid AND state = 'published'),
                           ${`census-run-not-published:${input.censusRunId}`})`,
    sql`
      INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
      VALUES (${id}, ${input.orderId}, ${JSON.stringify(input.payload)}::jsonb, ${input.decidedBy},
              ${JSON.stringify(evidence)}::jsonb || jsonb_build_object('census', jsonb_build_object(
                'run_id', ${input.censusRunId}::text,
                'rows', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.productsorder_id), '[]'::jsonb)
                           FROM (${parcelCensusRows(sql`${input.censusRunId}::uuid`, input.orderId, input.payload.returns)}) x))))`,
  ]);
  return id;
}

async function evidenceOf(orderId: string, gid: string): Promise<ReturnEvidence | null> {
  // Rev 7 B5: the return as captured under THIS order.
  const [row] = rowsOf(
    await readQuery(sql`SELECT payload FROM cutover_evidence WHERE subject_kind = 'shopify_return' AND subject_id = ${gid} AND order_id = ${orderId}`)
  );
  return row ? (row.payload as ReturnEvidence) : null;
}

/**
 * The LIVE writer (final schema): an operator's decision recorded after the
 * cutover (`registration-ops record`). The parcel records its email language.
 */
export async function recordLegacyParcel(cap: WriteCapability, decisionId: string): Promise<LegacyParcelResult> {
  return legacyParcel(cap, decisionId, "final");
}

/**
 * The HISTORICAL IMPORT (F4 cutover B6, D1-A): the same decision recorded by
 * the registration import, between drizzle/0018 and 0019 (lib/cutover/
 * runbook.ts). It writes only what exists at that boundary — no language
 * (0030's census assigns the same rule), no stock hold (the backfill after
 * 0029 is the one owner of historical stock initialization). See
 * lib/cutover/writerSchema.ts.
 */
export async function importLegacyParcel(cap: WriteCapability, decisionId: string): Promise<LegacyParcelResult> {
  return legacyParcel(cap, decisionId, "historical-import");
}

async function legacyParcel(cap: WriteCapability, decisionId: string, schema: WriterSchema): Promise<LegacyParcelResult> {
  const [decision] = rowsOf(
    await readQuery(sql`SELECT id, order_id, payload, decided_by FROM parcel_decisions WHERE id = ${decisionId}`)
  );
  if (!decision) return { ok: false, held: "no-such-decision" };
  const orderId = String(decision.order_id);
  const payload = decision.payload as ParcelDecisionPayload;
  const [orderRow] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!orderRow) return { ok: false, held: "no-order" };
  const order = await withFrozenReturnMethod(orderRow);
  const all = await db.select().from(productsOrder).where(eq(productsOrder.orderId, orderId));

  // Membership: the manifest of every decided return, both ways.
  const manifest = new Map<number, { line: ManifestLine; returnId: string }>();
  for (const gid of payload.returns) {
    const evidence = await evidenceOf(orderId, gid);
    if (!evidence) return { ok: false, held: `no-manifest:${gid}` };
    if (!evidence.status) return { ok: false, held: `return-status-missing:${gid}` };
    if (evidence.status === "CANCELED" || evidence.status === "DECLINED") return { ok: false, held: `return-not-open:${evidence.status}` };
    for (const line of evidence.lines) {
      const rows = all.filter((r) => r.return_line_item_id === line.returnLineItemId);
      if (rows.length !== 1) return { ok: false, held: `manifest-mismatch:${gid}:${line.returnLineItemId}:${rows.length}-rows` };
      if (Number(rows[0].quantity) !== Number(line.quantity) || rows[0].return_id !== gid) {
        return { ok: false, held: `manifest-mismatch:${gid}:${line.returnLineItemId}:quantity-or-return` };
      }
      if (!line.sku) return { ok: false, held: `manifest-mismatch:${gid}:${line.returnLineItemId}:no-sku` };
      manifest.set(rows[0].id, { line, returnId: gid });
    }
    const claiming = all.filter((r) => r.return_id === gid);
    for (const r of claiming) {
      if (!manifest.has(r.id)) return { ok: false, held: `manifest-mismatch:${gid}:row-${r.id}-not-in-manifest` };
    }
  }
  const ids = Array.from(manifest.keys()).sort((a, b) => a - b);
  if (ids.length === 0) return { ok: false, held: "decision-names-no-rows" };
  // F-R4-2 (M4) / F-R5-3: the method and the subjects' numbers agree — the one verdict decide reads.
  const physical = await parcelPhysicalVerdict(orderId, payload);
  if (!physical.ok) return physical;
  const facts = physical.facts;
  const key = physical.numberKey;
  const settled = await settledRows(ids);

  // The registration (one per decision): found again on a rerun.
  const [existing] = rowsOf(await readQuery(sql`SELECT id FROM parcel_registrations WHERE decision_id = ${decisionId}`));
  const registrationId = existing ? String(existing.id) : randomUUID();

  // Reads first (what an earlier call already recorded), then every write in
  // ONE transaction. Rev 6 R6-1: no submission is created here.
  const disposed = await disposedRows(ids);
  const reconciled = await standingReconciliations(ids);
  const ownerOf = new Map<number, string>();
  for (const po of ids) {
    // Rev 7.1 change 7: ownership (R2 OWN), not settlement eligibility.
    const owner = await ownerOfRow(po);
    if (owner) ownerOf.set(po, owner);
  }
  const priorOwner = new Set(ownerOf.keys());
  // AWAITING TERMS (data, not an exemption — Rev 7 B1): unsettled, a
  // confirmed return line with an action, no disposition, no standing
  // reconciliation, no owner — admissionBasketOf's population, now in a
  // parcel. Postcondition a lists each until a person disposes it.
  const awaitingTerms = all
    .filter(
      (r) =>
        manifest.has(r.id) && !settled.has(r.id) && r.confirmed === true && !!r.action &&
        !disposed.has(r.id) && !reconciled.has(r.id) && !priorOwner.has(r.id)
    )
    .map((r) => r.id)
    .sort((a, b) => a - b);

  // Every manifest row travels in the parcel (the WHOLE manifest): a row a
  // submission owns is in owned (below); every other row is in unowned — a
  // settled sibling with its units spent (historical), a row awaiting terms,
  // and an inadmissible row (disposed, reconciled, no action), nothing reserved.
  const asLine = (po: number) => ({
    productsorder_id: po,
    return_line_item_id: manifest.get(po)!.line.returnLineItemId,
    sku: manifest.get(po)!.line.sku,
    quantity: manifest.get(po)!.line.quantity,
  });
  const unowned = ids.filter((po) => !priorOwner.has(po)).map(asLine);
  // A row a submission already owns (an accepted legacy submission recorded
  // before parcels existed, or by an earlier call): the decision links that
  // submission to this parcel — its link, its shipment if it has none, and its
  // rows' parcel lines, owned. Idempotent on a rerun; a row already in ANOTHER
  // live parcel refuses the decision (parcel_lines_one_live_parcel).
  const owned = ids
    .filter((po) => priorOwner.has(po))
    .map((po) => ({ ...asLine(po), submission_id: ownerOf.get(po)!, shopify_return_id: manifest.get(po)!.returnId }));
  const spent = ids.filter((po) => settled.has(po)).map(asLine);

  const legacyLanguage = orderRecordLanguage(sql`${orderId}`);
  // Review P1-7: the per-row state read above decides what is written (owned
  // or unowned lines, which owner is linked, which units are spent). Under the
  // locks it must still be exactly that state — owner, settled, disposed,
  // standing reconciliation — or nothing is written (the decision stays held).
  const expected = JSON.stringify(
    ids.map((po) => ({
      po,
      owner: ownerOf.get(po) ?? null,
      settled: settled.has(po),
      disposed: disposed.has(po),
      reconciled: reconciled.has(po),
    }))
  );
  const stateUnchanged = sql`SELECT assert_true(NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset(${expected}::jsonb) AS x(po integer, owner text, settled boolean, disposed boolean, reconciled boolean)
          JOIN productsorder p ON p.id = x.po
         WHERE (SELECT string_agg(DISTINCT sl.submission_id::text, ',') FROM submission_lines sl
                  JOIN return_submissions s ON s.id = sl.submission_id
                 WHERE sl.productsorder_id = p.id AND ${holdsRow(sql`s`, sql`sl`, sql`p`)}) IS DISTINCT FROM x.owner
            OR ${settledRow(sql`p`)} <> x.settled
            OR EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = p.id) <> x.disposed
            OR EXISTS (SELECT 1 FROM settlement_operations o JOIN return_submissions s ON s.id = o.submission_id AND ${isReconciled(sql`s`)}
                        WHERE o.state <> 'rejected' AND p.id = ANY (o.members)) <> x.reconciled),
        ${`row-state-changed:${orderId}`})`;
  try {
    const results = await withFrozenMembers(() => rowHolders(ids), (holders) => writeDb(cap).transact([
      // Rev 7.1 change 4: the order row first (the common first lock of every
      // subject-decision writer); then R3-5 (Codex F6): every submission that
      // already holds one of the rows (an existing owner this decision links),
      // their shipments, the parcels (the rows' live ones and this
      // decision's), then the rows themselves.
      orderLock(orderId),
      // F-R4-2 (M4): one carrier number, one live registration — claims of a
      // number serialize across orders; checked again under the lock.
      cutoverNumberLock(),
      // Codex code review 9: every decision carries the number it was reviewed
      // with (decide and recordParcelDecision write it); none is recorded without it.
      sql`SELECT assert_true(d.evidence ? 'number_key' AND d.evidence ->> 'number_key' IS NOT DISTINCT FROM ${key},
                             ${`physical-facts-changed:decision:${decisionId}`})
            FROM parcel_decisions d WHERE d.id = ${decisionId}`,
      // The registration's identity, under the lock: the one this call found
      // (or chose) is the decision's only registration — a concurrent call
      // that registered it first holds this one, and the next run finds it.
      sql`SELECT assert_true(NOT EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.decision_id = ${decisionId} AND r.id <> ${registrationId}::uuid),
                             ${`decision-registered-meanwhile:${decisionId}`})`,
      sql`SELECT assert_true(${key}::text IS NULL OR NOT EXISTS (
            SELECT 1 FROM parcel_registrations r
             WHERE r.state = 'live' AND r.id <> ${registrationId}::uuid
               AND nullif(upper(regexp_replace(coalesce(r.locator, ''), '[^A-Za-z0-9]', '', 'g')), '') = ${key}),
            ${`locator-registered:${key}`})`,
      ...rowLocks(ids, holders, [registrationId]),
      // Rev 7.1 change 4: under the order lock, no subject this decision names
      // is disposed (a disposition and a registration exclude each other —
      // dispositions.ts checks the reverse under the same lock).
      sql`SELECT assert_true(NOT ${decisionTouched(sql`d`)}, ${`decision-subject-disposed:${orderId}`})
            FROM parcel_decisions d WHERE d.id = ${decisionId}`,
      // Rev 7 B5: the capture still holds under the locks (ownership, status, manifest).
      assertCaptured(orderId, payload.returns),
      // Rev 7 B4: the census the decision was reviewed on still holds — its
      // rows, as the PUBLISHED run classifies them now, equal the decision's
      // snapshot both ways (a re-published census that changed any material
      // fact of them refuses: decide again).
      censusReadLock(),
      sql`SELECT assert_true(d.evidence ? 'census' AND NOT EXISTS (
            (SELECT x.productsorder_id, x.admits, x.basis, x.cap_cents, x.class, x.facts
               FROM jsonb_to_recordset(d.evidence -> 'census' -> 'rows')
                    AS x(productsorder_id integer, admits boolean, basis text, cap_cents integer, class text, facts jsonb)
             EXCEPT ${parcelCensusRows(sql`(SELECT r.id FROM residual_census_runs r WHERE r.state = 'published')`, orderId, payload.returns)})
            UNION ALL
            (${parcelCensusRows(sql`(SELECT r.id FROM residual_census_runs r WHERE r.state = 'published')`, orderId, payload.returns)}
             EXCEPT SELECT x.productsorder_id, x.admits, x.basis, x.cap_cents, x.class, x.facts
               FROM jsonb_to_recordset(d.evidence -> 'census' -> 'rows')
                    AS x(productsorder_id integer, admits boolean, basis text, cap_cents integer, class text, facts jsonb))),
            ${`census-changed:decision:${decisionId}`})
            FROM parcel_decisions d WHERE d.id = ${decisionId}`,
      stateUnchanged,
      sql`
        INSERT INTO parcel_registrations (id, order_id, origin, decision_id, amphora_return_id, locator, carrier, carrier_url, status
                                          ${schema === "final" ? sql`, email_locale, email_locale_basis` : sql``})
        VALUES (${registrationId}, ${orderId}, 'legacy', ${decisionId}, ${payload.amphoraReturnId}, ${facts.locator},
                ${facts.carrier}, ${facts.carrierUrl}, ${facts.status}
                -- D11-A (drizzle/0030): a legacy parcel's language is the census rule's
                -- (the historical import leaves it to 0030's census: the same rule).
                ${schema === "final" ? sql`, ${legacyLanguage.locale}, ${legacyLanguage.basis}` : sql``})
        ON CONFLICT (id) DO NOTHING`,
      sql`SELECT id FROM parcel_registrations WHERE id = ${registrationId} AND decision_id = ${decisionId} FOR UPDATE`,
      sql`
        INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                                  shopify_return_line_item_id, sku, quantity, source)
        SELECT ${registrationId}::uuid, 'live', ${orderId}, v.productsorder_id, NULL, v.return_line_item_id, v.sku, v.quantity,
               'shopify_return_manifest'
          FROM jsonb_to_recordset(${JSON.stringify(unowned)}::jsonb)
               AS v(productsorder_id integer, return_line_item_id text, sku text, quantity integer)
        ON CONFLICT (registration_id, productsorder_id) DO NOTHING`,
      sql`
        WITH v AS (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(owned)}::jsonb)
                 AS v(productsorder_id integer, return_line_item_id text, sku text, quantity integer,
                      submission_id uuid, shopify_return_id text)
        ),
        link AS (
          INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
          SELECT DISTINCT ON (v.submission_id) ${registrationId}::uuid, v.submission_id, ${orderId}, v.shopify_return_id,
                 ${String(decision.decided_by)}, ${decisionId}::uuid
            FROM v ORDER BY v.submission_id
          ON CONFLICT (registration_id, submission_id) DO NOTHING
          RETURNING 1
        ),
        sh AS (
          INSERT INTO return_shipments (submission_id, order_id, method, registration_id)
          SELECT DISTINCT v.submission_id, ${orderId}, ${payload.method}, ${registrationId}::uuid FROM v
          ON CONFLICT (submission_id) DO NOTHING
          RETURNING 1
        )
        INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                                  shopify_return_line_item_id, sku, quantity, source)
        SELECT ${registrationId}::uuid, 'live', ${orderId}, v.productsorder_id, v.submission_id, v.return_line_item_id,
               v.sku, v.quantity, 'shopify_return_manifest'
          FROM v
        -- A rerun after an unowned row got its owner: the manifest line is the
        -- same line, now owned (Codex F13). An owner already there never changes.
        ON CONFLICT (registration_id, productsorder_id) DO UPDATE SET submission_id = EXCLUDED.submission_id
          WHERE parcel_lines.submission_id IS NULL`,
      sql`
        INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
        SELECT v.productsorder_id, ${registrationId}::uuid, ${orderId}, v.sku, v.quantity, 'historical', ${String(decision.decided_by)}
          FROM jsonb_to_recordset(${JSON.stringify(spent)}::jsonb)
               AS v(productsorder_id integer, sku text, quantity integer)
        ON CONFLICT (productsorder_id) DO NOTHING`,
      payload.labelId !== null
        ? sql`UPDATE return_labels SET registration_id = ${registrationId}
               WHERE id = ${payload.labelId} AND order_id = ${orderId} AND registration_id IS NULL`
        : sql`SELECT 1`,
      // F-R4-2 (M4): the decided label ends bound to THIS registration.
      payload.labelId !== null
        ? sql`SELECT assert_true(EXISTS (SELECT 1 FROM return_labels WHERE id = ${payload.labelId} AND order_id = ${orderId}
                                                                    AND registration_id = ${registrationId}::uuid),
                                 ${`label-registered-elsewhere:${payload.labelId}`})`
        : sql`SELECT 1`,
    ]));
    // A submission came to hold one of the rows after the freeze: nothing
    // written; the decision stays held and is recorded on its next run.
    if (!results.ok) return { ok: false, held: results.refused };
  } catch (error: any) {
    // A guard refused (a row in another live parcel meanwhile): the statement
    // raised, so NOTHING of this decision was written.
    const pg = error?.cause?.code ? error.cause : error;
    if (pg?.code === "RG001") return { ok: false, held: String(pg.message) };
    const code = error?.code ?? error?.cause?.code;
    const constraint = error?.constraint ?? error?.cause?.constraint;
    if (code === "23505" && constraint === "submission_lines_one_holder") return { ok: false, held: "line-held-by-another-submission" };
    if (code === "23505" && constraint === "parcel_lines_one_live_parcel") return { ok: false, held: "row-in-another-live-parcel" };
    // Rev 5 R5-2a: only the NAMED domain constraints are a decision's
    // refusal; any other unique / foreign-key violation is a defect and ends
    // the pass (nothing of this decision was written: one transaction).
    throw error;
  }
  const linked = rowsOf(
    await readQuery(sql`SELECT submission_id FROM registration_links WHERE registration_id = ${registrationId} ORDER BY submission_id`)
  ).map((r) => String(r.submission_id));
  return { ok: true, registrationId, submissions: linked, awaitingTerms };
}

async function disposedRows(ids: number[]): Promise<Set<number>> {
  const rows = rowsOf(await readQuery(sql`SELECT productsorder_id FROM line_dispositions WHERE productsorder_id IN ${idListOf(ids)}`));
  return new Set(rows.map((r) => Number(r.productsorder_id)));
}

/** The live parcel a row travels in, and the decision behind it (null: none). */
export async function liveParcelOfRow(productsorderId: number): Promise<{ registrationId: string; decisionId: string | null } | null> {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT r.id, r.decision_id FROM parcel_lines l
        JOIN parcel_registrations r ON r.id = l.registration_id
       WHERE l.productsorder_id = ${productsorderId} AND l.registration_state = 'live'`)
  );
  return row ? { registrationId: String(row.id), decisionId: row.decision_id ? String(row.decision_id) : null } : null;
}
