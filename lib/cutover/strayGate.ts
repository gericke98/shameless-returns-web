import "server-only";
// The STRAY GATE before drizzle/0017 (F4 cutover B6: plan 2026-12-16 M11,
// R2-11, Rev 3 D10-A). Runs on the F4 build against the database AS MAIN LEFT
// IT — schema through drizzle/0016a, nothing of F4 applied — after main's own
// stray command (scripts/cancel-stray-submission.ts at the cutover sha) has
// listed, dry-run and written per order inside the pause. READ-ONLY, raw SQL
// over main's schema only (lib/cutover/runbook.ts `stray-gate`).
//
// D10-A requires, all of:
//   census      main's COMPLETE census — EVERY accepted submission lacking
//               complete return identity, on every lane (main lib/operator/
//               strayEligibility.ts lacksReturnIdentity, reproduced
//               below), including those the command refuses to cancel. Each
//               remaining row has a named disposition in the signed stray
//               record (who, what, why). Restricting this to SELF is PATCH.
//   audit       every submission cancelled by hand (cancelled_by set — before
//               0017 only the stray command writes it) is `cancelled`, carries
//               both audit columns non-blank, and has its `stray-cancelled:<id>`
//               ops alert (main strayCancellation.ts).
//   duplicates  both checks 0017 depends on return zero rows: one holder per
//               productsorder line among the holding states (0017's
//               submission_lines_one_holder) and one productsorder row per
//               (order_id, line_item) (0017's productsorder_order_line_uq).
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { cancelledState, holdsItsLines, strayCensusState } from "@/lib/submissionStates";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/**
 * main lib/operator/strayEligibility.ts:149–151 `lacksReturnIdentity` (over
 * alias `s`); its state test is the named set in lib/submissionStates.ts.
 */
const LACKS_RETURN_IDENTITY = sql`${strayCensusState(sql`s`)}
  AND (NOT EXISTS (SELECT 1 FROM submission_lines sl WHERE sl.submission_id = s.id)
       OR EXISTS (SELECT 1 FROM submission_lines sl WHERE sl.submission_id = s.id AND sl.return_line_item_id IS NULL))`;


export type StrayRecord = {
  signedBy: string;
  evidence: string;
  /** One per census row that stays: what was decided, by whom, why. */
  dispositions: Array<{ submissionId: string; decision: string; by: string; evidence: string }>;
};

export type CensusRow = { submissionId: string; orderId: string; method: string; tender: string; chargeCents: number };

export type StrayGateReport = {
  census: CensusRow[];
  /** Census rows with no disposition in the record. */
  undisposed: CensusRow[];
  /** Dispositions naming a submission that is not in the census (stale or mistyped). */
  strayDispositions: string[];
  /** Audit problems: a hand-cancelled submission without its state, columns or alert. */
  audit: Array<{ submissionId: string; problem: string }>;
  duplicateHolders: Array<{ productsorderId: number; submissions: string[] }>;
  duplicateLines: Array<{ orderId: string; lineItem: string; rows: number[] }>;
  pass: boolean;
};

const blank = (v: unknown) => typeof v !== "string" || !/\S/.test(v);

export function parseStrayRecord(raw: unknown): { ok: true; record: StrayRecord } | { ok: false; problems: string[] } {
  const r = raw as StrayRecord;
  const problems: string[] = [];
  if (!r || typeof r !== "object") return { ok: false, problems: ["not an object"] };
  if (blank(r.signedBy)) problems.push("signedBy");
  if (blank(r.evidence)) problems.push("evidence");
  if (!Array.isArray(r.dispositions)) problems.push("dispositions must be a list");
  for (const [i, d] of (Array.isArray(r.dispositions) ? r.dispositions : []).entries()) {
    for (const k of ["submissionId", "decision", "by", "evidence"] as const) if (blank(d?.[k])) problems.push(`dispositions[${i}].${k}`);
  }
  return problems.length ? { ok: false, problems } : { ok: true, record: r };
}

export async function strayGate(record: StrayRecord): Promise<StrayGateReport> {
  const census: CensusRow[] = rowsOf(
    await readQuery(sql`
      SELECT s.id::text AS id, s.order_id, s.return_method, s.tender, s.stripe_charge_cents
        FROM return_submissions s
       WHERE ${LACKS_RETURN_IDENTITY}
       ORDER BY s.order_id, s.accepted_at, s.id`)
  ).map((r) => ({
    submissionId: String(r.id),
    orderId: String(r.order_id),
    method: String(r.return_method),
    tender: String(r.tender),
    chargeCents: Number(r.stripe_charge_cents ?? 0),
  }));
  const named = new Set(record.dispositions.map((d) => d.submissionId));
  const inCensus = new Set(census.map((c) => c.submissionId));
  const undisposed = census.filter((c) => !named.has(c.submissionId));
  const strayDispositions = Array.from(named).filter((id) => !inCensus.has(id));

  const audit = rowsOf(
    await readQuery(sql`
      SELECT s.id::text AS id, s.state, ${cancelledState(sql`s`)} AS cancelled, s.cancelled_by, s.cancel_evidence,
             EXISTS (SELECT 1 FROM ops_alerts a WHERE a.dedupe_key = 'stray-cancelled:' || s.id::text) AS alerted
        FROM return_submissions s
       WHERE s.cancelled_by IS NOT NULL OR s.cancel_evidence IS NOT NULL
       ORDER BY s.id`)
  ).flatMap((r) => {
    const problems: string[] = [];
    if (!(r.cancelled === true || r.cancelled === "t")) problems.push(`state ${r.state}, not cancelled`);
    if (blank(r.cancelled_by) || blank(r.cancel_evidence)) problems.push("an audit column is blank");
    if (!(r.alerted === true || r.alerted === "t")) problems.push("no stray-cancelled ops alert");
    return problems.map((problem) => ({ submissionId: String(r.id), problem }));
  });

  const duplicateHolders = rowsOf(
    await readQuery(sql`
      SELECT sl.productsorder_id, array_agg(s.id::text ORDER BY s.id) AS submissions
        FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id
       WHERE ${holdsItsLines(sql`s`)}
       GROUP BY sl.productsorder_id HAVING count(*) > 1
       ORDER BY sl.productsorder_id`)
  ).map((r) => ({ productsorderId: Number(r.productsorder_id), submissions: (r.submissions ?? []).map(String) }));
  const duplicateLines = rowsOf(
    await readQuery(sql`
      SELECT order_id, line_item, array_agg(id ORDER BY id) AS rows FROM productsorder
       GROUP BY order_id, line_item HAVING count(*) > 1
       ORDER BY order_id, line_item`)
  ).map((r) => ({ orderId: String(r.order_id), lineItem: String(r.line_item), rows: (r.rows ?? []).map(Number) }));

  const pass = undisposed.length === 0 && strayDispositions.length === 0 && audit.length === 0 && duplicateHolders.length === 0 && duplicateLines.length === 0;
  return { census, undisposed, strayDispositions, audit, duplicateHolders, duplicateLines, pass };
}

/** Presentation only. */
export function renderStrayGate(r: StrayGateReport): string {
  const lines = [`F4 STRAY GATE (before drizzle/0017): ${r.pass ? "PASS" : "BLOCKED"}`, ""];
  lines.push(`Census (every lane): ${r.census.length} accepted submission(s) lacking return identity; ${r.undisposed.length} without a disposition.`);
  for (const c of r.undisposed) lines.push(`  UNDISPOSED ${c.submissionId} order ${c.orderId} ${c.method} ${c.tender} charged ${c.chargeCents}`);
  for (const id of r.strayDispositions) lines.push(`  disposition for ${id}, which is not in the census`);
  lines.push(``, `Audit: ${r.audit.length} problem(s).`);
  for (const a of r.audit) lines.push(`  ${a.submissionId}: ${a.problem}`);
  lines.push(``, `0017 one-holder duplicates: ${r.duplicateHolders.length}; (order_id, line_item) duplicates: ${r.duplicateLines.length}.`);
  for (const d of r.duplicateHolders) lines.push(`  row ${d.productsorderId}: ${d.submissions.join(", ")}`);
  for (const d of r.duplicateLines) lines.push(`  order ${d.orderId} line ${d.lineItem}: rows ${d.rows.join(", ")}`);
  return lines.join("\n");
}
