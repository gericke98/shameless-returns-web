// F-R4-1 (plan 2026-12-24 M1): what a carrier says about each captured parcel,
// stored append-only in `carrier_observations` (drizzle/0018) with a stable id.
//
// The runbook step `carrier-evidence` (`cutover-registrations --phase carriers`)
//   - reads Correos's localizador for every captured label (our labels are
//     Correos labels) and every captured Amphora record whose carrier is
//     exactly CORREOS, when it has a number, and stores the answer as read:
//     outcome 'unknown' always (no wording is classified), `read_status` the
//     number check (`correosVerdict`: 'matched', or why not);
//   - stores the people's observations from `--observations <file>`: the
//     outcome, either interpreting a MATCHED read of the same number
//     (`basis: interprets-read`, `based_on`) or independent of any read, with
//     where the carrier's own record was captured (`basis: independent`, `ref`).
// A physical disposition (never-shipped, closed-return-parcel) cites one
// observation by id (lib/parcels/dispositions.ts). Exit 1 when a read failed
// or a file entry was refused.
import "server-only";
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget } from "@/lib/server/identity";
import { correosVerdict } from "@/lib/trackingVerification";
import { CARRIER_OUTCOMES, carrierContradiction, type CarrierOutcome } from "./dispositions";
import { orderLock } from "./locks";
import { assertVerdict, subjectRegistrations } from "./cutover";

const rowsOf = (r: any): any[] => r?.rows ?? r ?? [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** drizzle/0021's canonical carrier number: letters and digits, upper case. */
export const canonicalNumber = (x: unknown): string | null => {
  const s = x === null || x === undefined ? "" : String(x).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return s === "" ? null : s;
};
/** The same key in SQL (drizzle/0021). */
export const canonicalSql = (x: SQL) => sql`nullif(upper(regexp_replace(coalesce(${x}, ''), '[^A-Za-z0-9]', '', 'g')), '')`;

export type CorreosRead = { ok: true; payload: unknown } | { ok: false; error: string };
export type CarrierProviders = { readCorreos: (locator: string) => Promise<CorreosRead> };

/** A captured physical subject and its own carrier number (a label's tracking number, a record's carrier number). */
export type CarrierSubject = {
  orderId: string;
  kind: "label" | "amphora_record";
  subjectId: string;
  number: string | null;
  carrier: string | null;
  /** Correos answers for it: a label, or a record whose carrier is exactly CORREOS. */
  correos: boolean;
  /** Disposed already: still read (carrier drift, postcondition n), needs no new observation. */
  disposed: boolean;
};

/** Every captured label / Amphora record not registered (in scope): the ones a physical disposition needs, or holds, evidence for. */
export async function carrierSubjects(order?: string): Promise<CarrierSubject[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT e.order_id, e.subject_kind, e.subject_id,
             CASE WHEN e.subject_kind = 'label'
                  THEN (SELECT l.tracking_number FROM return_labels l WHERE l.id::text = e.subject_id AND l.order_id = e.order_id)
                  ELSE e.payload ->> 'carrier_number' END AS number,
             CASE WHEN e.subject_kind = 'label' THEN 'CORREOS' ELSE e.payload ->> 'carrier' END AS carrier,
             EXISTS (SELECT 1 FROM parcel_dispositions d WHERE d.subject_kind = e.subject_kind AND d.subject_id = e.subject_id) AS disposed
        FROM cutover_evidence e
       WHERE e.subject_kind IN ('label', 'amphora_record')
         AND ${subjectRegistrations(sql`e.subject_kind`, sql`e.subject_id`, sql`e.order_id`)} = 0
         ${order ? sql`AND e.order_id = ${order}` : sql``}
       ORDER BY e.order_id, e.subject_kind, e.subject_id`)
  );
  return rows.map((r) => ({
    orderId: String(r.order_id),
    kind: r.subject_kind,
    subjectId: String(r.subject_id),
    number: canonicalNumber(r.number),
    carrier: r.carrier === null || r.carrier === undefined ? null : String(r.carrier),
    correos: r.subject_kind === "label" || canonicalNumber(r.carrier) === "CORREOS",
    disposed: r.disposed === true,
  }));
}

/** A person's observation, as the file states it. */
export type OperatorObservation = {
  id: string;
  order_id: string;
  subject_kind: "label" | "amphora_record";
  subject_id: string;
  locator: string;
  carrier: string;
  outcome: CarrierOutcome;
  events: string[];
  observed_by: string;
  observed_at: string;
  basis: "interprets-read" | "independent";
  based_on: string | null;
  ref: string | null;
};

const FIELDS = ["id", "order_id", "subject_kind", "subject_id", "locator", "carrier", "outcome", "events", "observed_by", "observed_at", "basis", "based_on", "ref"];

/** The observations file: a JSON array of observations, each typed; any problem refuses the whole file. */
export function parseObservations(text: string): { ok: true; observations: OperatorObservation[] } | { ok: false; problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e: any) {
    return { ok: false, problems: [`not JSON: ${e?.message ?? e}`] };
  }
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, problems: ["the file must be a non-empty JSON array of observations"] };
  const problems: string[] = [];
  const out: OperatorObservation[] = [];
  const str = (v: unknown) => typeof v === "string" && v.trim() !== "";
  raw.forEach((o: any, n) => {
    const p = (m: string) => problems.push(`observation ${n + 1}: ${m}`);
    if (!o || typeof o !== "object" || Array.isArray(o)) return p("must be an object");
    for (const k of Object.keys(o)) if (!FIELDS.includes(k)) p(`unknown field ${k}`);
    if (!str(o.id) || !UUID.test(o.id)) p("id must be a uuid");
    for (const k of ["order_id", "subject_id", "locator", "carrier", "observed_by"]) if (!str(o[k])) p(`${k} is required`);
    if (o.subject_kind !== "label" && o.subject_kind !== "amphora_record") p("subject_kind must be label or amphora_record");
    if (!(CARRIER_OUTCOMES as readonly string[]).includes(o.outcome)) p(`outcome must be one of ${CARRIER_OUTCOMES.join(", ")}`);
    if (!Array.isArray(o.events) || o.events.length === 0 || !o.events.every(str)) p("events must name the carrier's events (at least one)");
    if (!str(o.observed_at) || Number.isNaN(Date.parse(o.observed_at))) p("observed_at must be a time");
    if (o.basis === "interprets-read") {
      if (!str(o.based_on) || !UUID.test(o.based_on)) p("an interprets-read observation names the Correos read it interprets (based_on)");
    } else if (o.basis === "independent") {
      if (o.based_on !== undefined && o.based_on !== null) p("an independent observation interprets no read (based_on must be absent)");
      if (!str(o.ref)) p("an independent observation says where the carrier's own record was captured (ref)");
    } else p("basis must be interprets-read or independent");
    if (str(o.locator) && !canonicalNumber(o.locator)) p("locator holds no carrier number");
    out.push({ ...o, based_on: o.based_on ?? null, ref: o.ref ?? null });
  });
  const ids = out.map((o) => o.id);
  if (new Set(ids).size !== ids.length) problems.push("an observation id appears twice in the file");
  return problems.length ? { ok: false, problems } : { ok: true, observations: out };
}

/** The number check of a Correos answer: 'matched', or why it says nothing about this number. */
export function correosReadStatus(payload: unknown, number: string): string {
  const v = correosVerdict(payload, number);
  return v === "verified" ? "matched" : v === "unknown" ? "no-trace-or-other-number" : "unreadable";
}

const eventsOf = (payload: unknown): unknown[] => {
  const first = Array.isArray(payload) ? (payload[0] as any) : null;
  return Array.isArray(first?.eventos) ? first.eventos : [];
};

/**
 * One person's observation: stored when its subject is captured under its
 * order, its locator is the subject's own number, and — when a MATCHED Correos
 * read of that subject exists — it interprets one (the key enforces that
 * `based_on` is a matched read of the same subject and number). Same id and
 * same content: already stored; same id, other content: refused.
 */
export function observationVerdict(o: OperatorObservation): SQL {
  const locator = canonicalNumber(o.locator);
  const carrier = canonicalNumber(o.carrier);
  const subject = sql`FROM cutover_evidence e
                    WHERE e.subject_kind = ${o.subject_kind} AND e.subject_id = ${o.subject_id} AND e.order_id = ${o.order_id}`;
  const own = sql`(SELECT CASE WHEN e.subject_kind = 'label'
                               THEN ${canonicalSql(sql`(SELECT l.tracking_number FROM return_labels l WHERE l.id::text = e.subject_id AND l.order_id = e.order_id)`)}
                               ELSE ${canonicalSql(sql`e.payload ->> 'carrier_number'`)} END
                     ${subject})`;
  // The subject's own carrier: our labels are Correos labels; a record's is Amphora's `carrier` code.
  const ownCarrier = sql`(SELECT CASE WHEN e.subject_kind = 'label' THEN 'CORREOS' ELSE ${canonicalSql(sql`e.payload ->> 'carrier'`)} END ${subject})`;
  return sql`(
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM carrier_observations x WHERE x.id = ${o.id}::uuid AND NOT ${sameObservation(sql`x`, o)})
        THEN ${`observation-id-reused:${o.id}`}
      WHEN EXISTS (SELECT 1 FROM carrier_observations x WHERE x.id = ${o.id}::uuid) THEN NULL
      WHEN NOT EXISTS (SELECT 1 ${subject})
        THEN ${`subject-not-captured:${o.subject_kind}:${o.subject_id}`}
      WHEN ${own} IS DISTINCT FROM ${locator} THEN ${`observation-not-for-subject-number:${o.subject_kind}:${o.subject_id}`}
      WHEN ${ownCarrier} IS DISTINCT FROM ${carrier} THEN ${`observation-not-for-subject-carrier:${o.subject_kind}:${o.subject_id}`}
      WHEN ${o.basis} = 'independent' AND EXISTS (
             SELECT 1 FROM carrier_observations r WHERE r.order_id = ${o.order_id} AND r.subject_kind = ${o.subject_kind}
                AND r.subject_id = ${o.subject_id} AND r.locator = ${locator} AND r.interpretable)
        THEN ${`matched-read-exists:${o.subject_kind}:${o.subject_id}`}
      WHEN ${o.basis} = 'interprets-read' AND NOT EXISTS (
             SELECT 1 FROM carrier_observations r WHERE r.id = ${o.based_on}::uuid AND r.order_id = ${o.order_id}
                AND r.subject_kind = ${o.subject_kind} AND r.subject_id = ${o.subject_id} AND r.locator = ${locator} AND r.interpretable)
        THEN ${`based-on-not-a-matched-read:${o.based_on}`}
      ELSE NULL END)`;
}

/** The stored row `x` is this observation, field for field (the carrier as its canonical code). */
const sameObservation = (x: SQL, o: OperatorObservation): SQL => sql`(
  ${x}.source = 'operator' AND ${x}.order_id = ${o.order_id} AND ${x}.subject_kind = ${o.subject_kind}
  AND ${x}.subject_id = ${o.subject_id} AND ${x}.locator = ${canonicalNumber(o.locator)} AND ${x}.carrier = ${canonicalNumber(o.carrier)}
  AND ${x}.outcome = ${o.outcome} AND ${x}.events = ${JSON.stringify(o.events)}::jsonb
  AND ${x}.basis = ${o.basis} AND ${x}.based_on IS NOT DISTINCT FROM ${o.based_on}::uuid
  AND ${x}.ref IS NOT DISTINCT FROM ${o.ref} AND ${x}.observed_by = ${o.observed_by}
  AND ${x}.read_at = ${o.observed_at}::timestamptz)`;

export type CarrierReport = {
  phase: "carriers";
  write: boolean;
  reads: Array<{ subject: string; number: string; readStatus: string | null; error: string | null; id: string | null }>;
  observations: Array<{ id: string; result: string; refused: string | null }>;
  /** Subjects (not registered, not disposed) with no affirmative observation yet. */
  withoutOutcome: string[];
  ok: boolean;
};

const nameOf = (s: { kind: string; subjectId: string; orderId: string }) => `${s.orderId} ${s.kind} ${s.subjectId}`;

export async function runCarrierEvidence(
  job: SystemTarget,
  providers: CarrierProviders,
  opts: { write: boolean; order?: string; observations?: OperatorObservation[] }
): Promise<CarrierReport> {
  const subjects = await carrierSubjects(opts.order);
  const reads: CarrierReport["reads"] = [];
  for (const s of subjects) {
    if (!s.correos || !s.number) continue;
    const read = await providers.readCorreos(s.number);
    if (!read.ok) {
      // A transport failure is no answer: nothing stored for this subject.
      reads.push({ subject: nameOf(s), number: s.number, readStatus: null, error: read.error, id: null });
      continue;
    }
    const readStatus = correosReadStatus(read.payload, s.number);
    let id: string | null = null;
    if (opts.write) {
      id = randomUUID();
      await writeDb(job).transact([
        orderLock(s.orderId),
        sql`
          INSERT INTO carrier_observations (id, order_id, subject_kind, subject_id, locator, carrier, source, read_status, outcome, events, observed_by, payload, read_at)
          VALUES (${id}::uuid, ${s.orderId}, ${s.kind}, ${s.subjectId}, ${s.number}, 'CORREOS', 'correos', ${readStatus}, 'unknown',
                  ${JSON.stringify(eventsOf(read.payload))}::jsonb, 'correos-localizador', ${JSON.stringify(read.payload)}::jsonb, now())`,
      ]);
    }
    reads.push({ subject: nameOf(s), number: s.number, readStatus, error: null, id });
  }
  // The file, validated whole against the evidence this run has (its own reads
  // included, stored or not), then stored in ONE transaction or not at all.
  const byName = new Map(reads.map((r) => [r.subject, r]));
  const given = (opts.observations ?? []).map((g) => ({ ...g, based_on: g.based_on ?? null, ref: g.ref ?? null }));
  const observations: CarrierReport["observations"] = [];
  for (const o of given) {
    const read = byName.get(`${o.order_id} ${o.subject_kind} ${o.subject_id}`);
    const pre =
      opts.order && o.order_id !== opts.order
        ? `observation-outside-order:${o.order_id}`
        : read?.error
          ? `carrier-read-failed:${o.subject_kind}:${o.subject_id}`
          : o.basis === "independent" && read?.readStatus === "matched"
            ? `matched-read-exists:${o.subject_kind}:${o.subject_id}`
            : null;
    const [row] = pre
      ? [{ refused: pre, stored: false }]
      : rowsOf(await readQuery(sql`SELECT ${observationVerdict(o)} AS refused,
                                          EXISTS (SELECT 1 FROM carrier_observations WHERE id = ${o.id}::uuid) AS stored`));
    observations.push(
      row?.refused
        ? { id: o.id, result: "refused", refused: String(row.refused) }
        : { id: o.id, result: row?.stored ? "already stored" : opts.write ? "stored" : "would store", refused: null }
    );
  }
  if (observations.some((o) => o.refused !== null)) {
    for (const o of observations) if (o.refused === null) o.result = "not stored (the file was refused)";
  } else if (opts.write && given.length) {
    const orders = [...new Set(given.map((o) => o.order_id))].sort();
    try {
      await writeDb(job).transact([
        ...orders.map((id) => orderLock(id)),
        ...given.flatMap((o) => [
          assertVerdict(observationVerdict(o)),
          sql`
            INSERT INTO carrier_observations (id, order_id, subject_kind, subject_id, locator, carrier, source, basis, based_on, outcome, events, ref, observed_by, payload, read_at)
            VALUES (${o.id}::uuid, ${o.order_id}, ${o.subject_kind}, ${o.subject_id}, ${canonicalNumber(o.locator)}, ${canonicalNumber(o.carrier)}, 'operator',
                    ${o.basis}, ${o.based_on}::uuid, ${o.outcome}, ${JSON.stringify(o.events)}::jsonb, ${o.ref}, ${o.observed_by},
                    ${JSON.stringify(o)}::jsonb, ${o.observed_at}::timestamptz)
            ON CONFLICT (id) DO NOTHING`,
          // A concurrent writer of the same id (another order's lock) committed first: the
          // row that won must be this observation, or the whole file is refused.
          sql`SELECT assert_true(EXISTS (SELECT 1 FROM carrier_observations x WHERE x.id = ${o.id}::uuid AND ${sameObservation(sql`x`, o)}),
                                 ${`observation-id-reused:${o.id}`})`,
        ]),
      ]);
    } catch (error: any) {
      const pg = error?.cause?.code ? error.cause : error;
      if (pg?.code !== "RG001") throw error;
      // The file is refused whole, for the reason its transaction gave.
      for (const o of observations) Object.assign(o, { result: "refused", refused: String(pg.message) });
    }
  }
  const affirmed = new Set(
    rowsOf(
      await readQuery(sql`SELECT DISTINCT order_id, subject_kind, subject_id FROM carrier_observations
                           WHERE source = 'operator' AND outcome <> 'unknown' ${opts.order ? sql`AND order_id = ${opts.order}` : sql``}`)
    ).map((r) => `${r.order_id} ${r.subject_kind} ${r.subject_id}`)
  );
  const withoutOutcome = subjects.filter((s) => !s.disposed).map(nameOf).filter((n) => !affirmed.has(n));
  return {
    phase: "carriers",
    write: opts.write,
    reads,
    observations,
    withoutOutcome,
    ok: reads.every((r) => r.error === null) && observations.every((o) => o.refused === null),
  };
}

/**
 * Postcondition n (F-R4-1 M2, carrier drift): every physical disposition whose
 * carrier evidence no longer holds — an observation of its order contradicts it
 * (`carrierContradiction`, the same check its write made), or its subject has a
 * newest MATCHED Correos read whose events differ from those of the read the cited
 * observation interpreted (an independent observation interpreted none: any
 * matched read of the subject is new evidence). Change detection, no wording.
 */
export function carrierDriftQuery(): SQL {
  const own = sql`(CASE WHEN d.subject_kind = 'label'
                        THEN (SELECT l.tracking_number FROM return_labels l WHERE l.id::text = d.subject_id AND l.order_id = d.order_id)
                        ELSE (SELECT e.payload ->> 'carrier_number' FROM cutover_evidence e
                               WHERE e.subject_kind = d.subject_kind AND e.subject_id = d.subject_id AND e.order_id = d.order_id) END)`;
  const basedOn = sql`(SELECT o.based_on FROM carrier_observations o WHERE o.id = (d.decision -> 'facts' ->> 'carrier_observation_id')::uuid)`;
  return sql`
    SELECT d.order_id, d.subject_kind, d.subject_id, d.disposition, d.decision_id,
           CASE WHEN (d.disposition = 'never-shipped' AND ${carrierContradiction(sql`d.order_id`, sql`d.subject_kind`, sql`d.subject_id`, own, ["not-shipped"])})
                  OR (d.disposition = 'closed-return-parcel' AND ${carrierContradiction(sql`d.order_id`, sql`d.subject_kind`, sql`d.subject_id`, own, ["shipped", "delivered", "aged-out"])})
                THEN 'carrier-evidence-contradicted' ELSE 'carrier-evidence-changed' END AS problem
      FROM parcel_dispositions d
     WHERE d.subject_kind IN ('label', 'amphora_record') AND d.disposition IN ('never-shipped', 'closed-return-parcel')
       AND ((d.disposition = 'never-shipped' AND ${carrierContradiction(sql`d.order_id`, sql`d.subject_kind`, sql`d.subject_id`, own, ["not-shipped"])})
         OR (d.disposition = 'closed-return-parcel' AND ${carrierContradiction(sql`d.order_id`, sql`d.subject_kind`, sql`d.subject_id`, own, ["shipped", "delivered", "aged-out"])})
         OR EXISTS (
              SELECT 1 FROM (SELECT r.events FROM carrier_observations r
                              WHERE r.order_id = d.order_id AND r.subject_kind = d.subject_kind AND r.subject_id = d.subject_id AND r.interpretable
                              ORDER BY r.read_at DESC, r.recorded_at DESC LIMIT 1) newest
               WHERE newest.events IS DISTINCT FROM (SELECT b.events FROM carrier_observations b WHERE b.id = ${basedOn})))
     ORDER BY d.order_id, d.subject_kind, d.subject_id`;
}
