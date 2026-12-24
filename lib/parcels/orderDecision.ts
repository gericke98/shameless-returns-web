import "server-only";
// F-R4-2 (plan 2026-12-24 M3 + M4): an ORDER's parcel decisions, decided whole
// or not at all.
//
// One order verdict (SQL: the dry run reads it, the write asserts it after its
// locks) — the first problem, or NULL:
//   per decision  its id unused; every subject it names captured under the
//                 order, none disposed, none registered; its returns' capture
//                 (parcelCaptureProblem); its census run published; its carrier
//                 number claimed by no live registration and no pending
//                 decision (number-claimed:<key>);
//   per order     every captured subject (Shopify return, Amphora record,
//                 label) placed EXACTLY once: in one of the sheet's parcels, or
//                 disposed, or registered (each live registration counts), or
//                 in a pending decision
//                 (subject-unplaced / subject-placed-twice).
// The write is ONE transaction: the order row lock, the cutover number lock,
// the census read lock, the verdict, then every decision's insert (each keeps
// its canonical number in evidence.number_key, which the registration writer
// re-checks under the same locks).
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import { censusReadLock, cutoverNumberLock, orderLock } from "./locks";
import { decisionTerminal, parcelCensusRows, subjectRegistrations } from "./cutover";
import { parcelCaptureProblem, type ParcelDecisionPayload } from "./legacyParcel";

const rowsOf = (r: any): any[] => r?.rows ?? r ?? [];

export type OrderParcelDecision = {
  decisionId: string;
  payload: ParcelDecisionPayload;
  censusRunId: string;
  /** Its canonical carrier number (drizzle/0021), or null: it claims none. */
  numberKey: string | null;
  evidence: Record<string, unknown>;
};

/** The subjects a decision names, by kind and id. */
const subjectsOf = (p: ParcelDecisionPayload) => [
  ...p.returns.map((r) => ({ kind: "shopify_return", id: r })),
  ...(p.amphoraReturnId ? [{ kind: "amphora_record", id: p.amphoraReturnId }] : []),
  ...(p.labelId !== null && p.labelId !== undefined ? [{ kind: "label", id: String(p.labelId) }] : []),
];

const canonical = (x: SQL) => sql`nullif(upper(regexp_replace(coalesce(${x}, ''), '[^A-Za-z0-9]', '', 'g')), '')`;

/** A pending decision (recorded, not registered, not terminal) — the writer's own definition (cutover.ts pendingDecisions). */
const pending = (d: SQL) => sql`(NOT EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.decision_id = ${d}.id)
                                 AND ${d}.payload ? 'method' AND NOT ${decisionTerminal(d)})`;

/** One refusal: when `refuses` is true, `why` (text) is the verdict. */
type Rule = { refuses: SQL; why: SQL };
const verdictOf = (rules: readonly Rule[]): SQL =>
  rules.length === 0 ? sql`(SELECT NULL::text)` : sql`(SELECT CASE ${sql.join(rules.map((r) => sql`WHEN (${r.refuses}) IS NOT FALSE THEN ${r.why}`), sql` `)} END)`;
const text = (s: string) => sql`${s}::text`;

export function orderDecisionVerdict(orderId: string, decisions: readonly OrderParcelDecision[]): SQL {
  const rules: Rule[] = [];
  for (const d of decisions) {
    const subjects = subjectsOf(d.payload);
    rules.push({ refuses: sql`EXISTS (SELECT 1 FROM parcel_decisions WHERE id = ${d.decisionId}::uuid)`, why: text(`decision-id-reused:${d.decisionId}`) });
    for (const s of subjects) {
      rules.push({
        refuses: s.kind === "label"
          ? sql`NOT EXISTS (SELECT 1 FROM return_labels l WHERE l.id::text = ${s.id} AND l.order_id = ${orderId})
                OR NOT EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = 'label' AND e.subject_id = ${s.id} AND e.order_id = ${orderId})`
          : sql`NOT EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = ${s.kind} AND e.subject_id = ${s.id} AND e.order_id = ${orderId})`,
        why: text(`decision-subject-not-of-order:${s.kind}:${s.id}`),
      });
      rules.push({
        refuses: sql`EXISTS (SELECT 1 FROM parcel_dispositions x WHERE x.subject_kind = ${s.kind} AND x.subject_id = ${s.id})`,
        why: text(`decision-subject-disposed:${s.kind}:${s.id}`),
      });
      rules.push({
        refuses: sql`${subjectRegistrations(sql`${s.kind}::text`, sql`${s.id}::text`, sql`${orderId}::text`)} > 0`,
        why: text(`subject-registered:${s.kind}:${s.id}`),
      });
    }
    rules.push({ refuses: sql`${parcelCaptureProblem(orderId, d.payload.returns)} IS NOT NULL`, why: parcelCaptureProblem(orderId, d.payload.returns) });
    rules.push({
      refuses: sql`NOT EXISTS (SELECT 1 FROM residual_census_runs WHERE id = ${d.censusRunId}::uuid AND state = 'published')`,
      why: text(`census-run-not-published:${d.censusRunId}`),
    });
    if (d.numberKey) {
      rules.push({
        refuses: sql`EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.state = 'live' AND ${canonical(sql`r.locator`)} = ${d.numberKey})
                     OR EXISTS (SELECT 1 FROM parcel_decisions pd WHERE pd.evidence ->> 'number_key' = ${d.numberKey} AND ${pending(sql`pd`)})`,
        why: text(`number-claimed:${d.numberKey}`),
      });
    }
  }
  // Placement: every captured subject of the order exactly once.
  const named = decisions.flatMap((d) => subjectsOf(d.payload));
  const sheet = named.length
    ? sql`(VALUES ${sql.join(named.map((s) => sql`(${s.kind}::text, ${s.id}::text)`), sql`, `)}) AS v(kind, id)`
    : sql`(SELECT NULL::text AS kind, NULL::text AS id WHERE false) AS v`;
  const placements = sql`(
    SELECT e.subject_kind, e.subject_id,
           (SELECT count(*) FROM ${sheet} WHERE v.kind = e.subject_kind AND v.id = e.subject_id)
         + (SELECT count(*) FROM parcel_dispositions xd WHERE xd.subject_kind = e.subject_kind AND xd.subject_id = e.subject_id AND xd.order_id = e.order_id)
         + ${subjectRegistrations(sql`e.subject_kind`, sql`e.subject_id`, sql`e.order_id`)}
         + (SELECT count(*) FROM parcel_decisions pd
             WHERE pd.order_id = e.order_id AND ${pending(sql`pd`)}
               AND CASE e.subject_kind WHEN 'shopify_return' THEN (pd.payload -> 'returns') ? e.subject_id
                                       WHEN 'amphora_record' THEN pd.payload ->> 'amphoraReturnId' = e.subject_id
                                       ELSE pd.payload ->> 'labelId' = e.subject_id END) AS n
      FROM cutover_evidence e
     WHERE e.order_id = ${orderId} AND e.subject_kind IN ('shopify_return', 'amphora_record', 'label'))`;
  const firstMisplaced = sql`(SELECT CASE WHEN m.n = 0 THEN 'subject-unplaced:' ELSE 'subject-placed-twice:' END || m.subject_kind || ':' || m.subject_id
                                 FROM ${placements} m WHERE m.n <> 1 ORDER BY m.subject_kind, m.subject_id LIMIT 1)`;
  rules.push({ refuses: sql`${firstMisplaced} IS NOT NULL`, why: firstMisplaced });
  return verdictOf(rules);
}

/** The dry run's answer: the order verdict now. */
export async function orderDecisionProblem(orderId: string, decisions: readonly OrderParcelDecision[]): Promise<string | null> {
  const [row] = rowsOf(await readQuery(sql`SELECT ${orderDecisionVerdict(orderId, decisions)} AS v`));
  return row?.v ? String(row.v) : null;
}

/** The order's decisions in ONE transaction, after the same verdict under the locks. */
export async function recordOrderDecisions(cap: WriteCapability, orderId: string, decidedBy: string, decisions: readonly OrderParcelDecision[]): Promise<void> {
  if (!decidedBy.trim()) throw new Error("a parcel decision names who took it");
  await writeDb(cap).transact([
    orderLock(orderId),
    cutoverNumberLock(),
    censusReadLock(),
    sql`SELECT assert_true(x.v IS NULL, coalesce(x.v, '')) FROM (SELECT ${orderDecisionVerdict(orderId, decisions)} AS v) x`,
    ...decisions.map(
      (d) => sql`
        INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
        VALUES (${d.decisionId}, ${orderId}, ${JSON.stringify(d.payload)}::jsonb, ${decidedBy},
                ${JSON.stringify({ ...d.evidence, number_key: d.numberKey })}::jsonb || jsonb_build_object('census', jsonb_build_object(
                  'run_id', ${d.censusRunId}::text,
                  'rows', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.productsorder_id), '[]'::jsonb)
                             FROM (${parcelCensusRows(sql`${d.censusRunId}::uuid`, orderId, d.payload.returns)}) x))))`
    ),
  ]);
}

/** Every captured order with a subject that is neither disposed, registered, nor in a pending decision (in scope). */
export async function ordersWithUnplacedSubjects(only?: string): Promise<string[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT DISTINCT e.order_id FROM cutover_evidence e
       WHERE e.subject_kind IN ('shopify_return', 'amphora_record', 'label')
         ${only ? sql`AND e.order_id = ${only}` : sql``}
         AND NOT EXISTS (SELECT 1 FROM parcel_dispositions x WHERE x.subject_kind = e.subject_kind AND x.subject_id = e.subject_id AND x.order_id = e.order_id)
         AND ${subjectRegistrations(sql`e.subject_kind`, sql`e.subject_id`, sql`e.order_id`)} = 0
         AND NOT EXISTS (SELECT 1 FROM parcel_decisions pd
                          WHERE pd.order_id = e.order_id AND ${pending(sql`pd`)}
                            AND CASE e.subject_kind WHEN 'shopify_return' THEN (pd.payload -> 'returns') ? e.subject_id
                                                    WHEN 'amphora_record' THEN pd.payload ->> 'amphoraReturnId' = e.subject_id
                                                    ELSE pd.payload ->> 'labelId' = e.subject_id END)
       ORDER BY e.order_id`)
  ).map((r) => String(r.order_id));
}

/** The order's recorded decisions that are still pending (not registered, not terminal). */
export async function pendingDecisionIds(orderId: string): Promise<string[]> {
  return rowsOf(await readQuery(sql`SELECT d.id FROM parcel_decisions d WHERE d.order_id = ${orderId} AND ${pending(sql`d`)} ORDER BY d.id`)).map((r) =>
    String(r.id)
  );
}
