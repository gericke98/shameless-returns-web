import "server-only";
// The cutover PREFLIGHT, runbook step `verify-0016b` (F4 merge R6-8; Rev 7.1
// change 1 and Q5 = A; Codex r2 B8). READ-ONLY, against the database as main
// left it, inside the pause, before main's stray command and drizzle/0017.
// Every check is SQL over the target itself — never a file name taken as
// proof that a migration ran:
//
//   f4-never-applied  drizzle/0018 is edited in place by Rev 7 (its census-run
//                     and disposition schema): it may run only on a database
//                     that never applied it — none of the tables it creates
//                     (parcel_dispositions, line_dispositions, residual_census,
//                     residual_census_runs)
//                     exists.
//   0016b-schema      main's drizzle/0016b is in force: every column (type,
//                     NOT NULL, default — `carried_cents` has none), every
//                     constraint with its definition, VALIDATED, and every
//                     index it declares, plus the composite key its ownership
//                     FKs reference — from the catalog, both ways.
//   0016b-backfill    every line carries its returned value, as 0016b
//                     backfilled it and the portal writes it; only a line with
//                     an approval (settlement_approvals / W4) may carry
//                     returned − pay instead.
//   no-w4-approval    Rev 7.1 Q5 = A: W4 is frozen and its writer retired, so
//                     no legacy_terms_approvals row enters the cutover (the
//                     final gate asserts it again: postcondition m).
//   no-command-without-request
//                     Codex r2 B6: drizzle/0030 stores a submit command only
//                     WITH its canonical request (its CHECK), and an earlier
//                     command's request cannot be reconstructed. The rows are
//                     read, not the schema: 0030 being absent proves nothing
//                     about commands already stored.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { w4Approvals } from "@/lib/parcels/cutover";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type PreflightCheck = { id: string; what: string; problems: string[] };
export type PreflightReport = { pass: boolean; checks: PreflightCheck[] };

/** The tables drizzle/0018 creates that Rev 7 changed: any of them present means 0018 already ran here. */
export const F4_0018_TABLES = ["parcel_dispositions", "line_dispositions", "residual_census", "residual_census_runs"] as const;

async function f4NeverApplied(): Promise<PreflightCheck> {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT coalesce(array_agg(t ORDER BY n), ARRAY[]::text[]) AS present
        FROM unnest(${`{${F4_0018_TABLES.join(",")}}`}::text[]) WITH ORDINALITY AS x(t, n)
       WHERE to_regclass('public.' || t) IS NOT NULL`)
  );
  const present: string[] = row?.present ?? [];
  return {
    id: "f4-never-applied",
    what: "drizzle/0018 was never applied to this database (none of its disposition / census tables exists)",
    problems: present.map((t) => `table ${t} exists: drizzle/0018 was applied here`),
  };
}

/** drizzle/0016b as the catalog describes it (PostgreSQL 16 and 17 agree: tests/cutoverPreflight.test.ts). */
export const SCHEMA_0016B: readonly string[] = [
  "column legacy_terms_approvals.submission_id uuid not null",
  "column legacy_terms_approvals.productsorder_id integer not null",
  "column legacy_terms_approvals.return_id text not null",
  "column legacy_terms_approvals.returned_cents integer not null",
  "column legacy_terms_approvals.pay_cents integer not null",
  "column legacy_terms_approvals.stripe_funded_cents integer not null default 0",
  "column legacy_terms_approvals.stripe_sessions text[] not null default '{}'::text[]",
  "column legacy_terms_approvals.approved_by text not null",
  "column legacy_terms_approvals.evidence text not null",
  "column legacy_terms_approvals.approved_at timestamp with time zone not null default now()",
  "column legacy_terms_funding.submission_id uuid not null",
  "column legacy_terms_funding.productsorder_id integer not null",
  "column legacy_terms_funding.stripe_session_id text not null",
  "column legacy_terms_funding.session_amount_cents integer not null",
  "column legacy_terms_funding.funded_cents integer not null",
  "column legacy_terms_funding.approved_by text not null",
  "column legacy_terms_funding.evidence text not null",
  "column legacy_terms_funding.created_at timestamp with time zone not null default now()",
  "column submission_lines.carried_cents integer not null",
  "constraint legacy_terms_approvals.legacy_terms_approvals_approved_by_check CHECK ((length(TRIM(BOTH FROM approved_by)) > 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_check CHECK (((pay_cents >= 0) AND (pay_cents <= returned_cents)))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_evidence_check CHECK ((length(TRIM(BOTH FROM evidence)) > 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_line_fk FOREIGN KEY (submission_id, productsorder_id) REFERENCES submission_lines(submission_id, productsorder_id)",
  "constraint legacy_terms_approvals.legacy_terms_approvals_pkey PRIMARY KEY (submission_id, productsorder_id)",
  "constraint legacy_terms_approvals.legacy_terms_approvals_return_id_check CHECK ((length(TRIM(BOTH FROM return_id)) > 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_returned_cents_check CHECK ((returned_cents >= 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_stripe_funded_cents_check CHECK ((stripe_funded_cents >= 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_submission_id_fkey FOREIGN KEY (submission_id) REFERENCES return_submissions(id)",
  "constraint legacy_terms_funding.legacy_terms_funding_approval_fk FOREIGN KEY (submission_id, productsorder_id) REFERENCES legacy_terms_approvals(submission_id, productsorder_id)",
  "constraint legacy_terms_funding.legacy_terms_funding_approved_by_check CHECK ((length(TRIM(BOTH FROM approved_by)) > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_evidence_check CHECK ((length(TRIM(BOTH FROM evidence)) > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_funded_cents_check CHECK ((funded_cents > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_session_amount_cents_check CHECK ((session_amount_cents > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_stripe_session_id_check CHECK ((length(TRIM(BOTH FROM stripe_session_id)) > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_unique UNIQUE (submission_id, productsorder_id, stripe_session_id)",
  "constraint submission_lines.submission_lines_carried_check CHECK (((carried_cents >= 0) AND (carried_cents <= returned_cents)))",
  "constraint submission_lines.submission_lines_pkey PRIMARY KEY (submission_id, productsorder_id)",
  "index CREATE INDEX legacy_terms_approvals_line_idx ON public.legacy_terms_approvals USING btree (productsorder_id)",
  "index CREATE UNIQUE INDEX legacy_terms_approvals_pkey ON public.legacy_terms_approvals USING btree (submission_id, productsorder_id)",
  "index CREATE INDEX legacy_terms_funding_session_idx ON public.legacy_terms_funding USING btree (stripe_session_id)",
  "index CREATE UNIQUE INDEX legacy_terms_funding_unique ON public.legacy_terms_funding USING btree (submission_id, productsorder_id, stripe_session_id)",
];

async function schema0016b(): Promise<PreflightCheck> {
  const rows = rowsOf(
    await readQuery(sql`
      WITH t AS (SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relkind = 'r'
                    AND c.relname IN ('submission_lines', 'legacy_terms_approvals', 'legacy_terms_funding'))
      SELECT 'column ' || t.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
             || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
             || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') AS fact
        FROM pg_attribute a JOIN t ON t.oid = a.attrelid
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attnum > 0 AND NOT a.attisdropped AND (t.relname <> 'submission_lines' OR a.attname = 'carried_cents')
      UNION ALL
      -- NOT NULL is the columns' fact above (PostgreSQL 18 also lists it as a constraint).
      SELECT 'constraint ' || t.relname || '.' || k.conname || ' ' || pg_get_constraintdef(k.oid)
             || CASE WHEN k.convalidated OR pg_get_constraintdef(k.oid) LIKE '%NOT VALID' THEN '' ELSE ' NOT VALID' END
        FROM pg_constraint k JOIN t ON t.oid = k.conrelid
       WHERE k.contype <> 'n'
         AND (t.relname <> 'submission_lines' OR k.contype = 'p' OR k.conname = 'submission_lines_carried_check')
      UNION ALL
      SELECT 'index ' || pg_get_indexdef(i.indexrelid)
        FROM pg_index i JOIN t ON t.oid = i.indrelid
       WHERE t.relname <> 'submission_lines' AND i.indisvalid`)
  );
  const found = new Set(rows.map((r) => String(r.fact)));
  const expected = new Set(SCHEMA_0016B);
  return {
    id: "0016b-schema",
    what: "drizzle/0016b's columns, validated constraints, keys and indexes are in force, exactly",
    problems: [
      ...SCHEMA_0016B.filter((f) => !found.has(f)).map((f) => `missing: ${f}`),
      ...Array.from(found).filter((f) => !expected.has(f)).sort().map((f) => `not 0016b's: ${f}`),
    ],
  };
}

async function backfill0016b(): Promise<PreflightCheck> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT l.submission_id::text AS submission_id, l.productsorder_id AS po, l.carried_cents AS carried, l.returned_cents AS returned
        FROM submission_lines l
       WHERE l.carried_cents <> l.returned_cents
         AND NOT (l.carried_cents = l.returned_cents - l.pay_cents
                  AND (EXISTS (SELECT 1 FROM settlement_approvals a
                                WHERE a.submission_id = l.submission_id AND a.productsorder_id = l.productsorder_id)
                       OR EXISTS (SELECT 1 FROM legacy_terms_approvals t
                                   WHERE t.submission_id = l.submission_id AND t.productsorder_id = l.productsorder_id)))
       ORDER BY 1, 2`)
  );
  return {
    id: "0016b-backfill",
    what: "every line carries its returned value, or returned − pay under an approval of that line",
    problems: rows.map((r) => `submission ${r.submission_id} row ${r.po}: carries ${r.carried} of ${r.returned} returned`),
  };
}

async function noW4Approval(): Promise<PreflightCheck> {
  const what = "no legacy_terms_approvals row exists (Q5 = A: W4 is frozen; the cutover carries none)";
  const rows = rowsOf(await readQuery(w4Approvals()));
  return {
    id: "no-w4-approval",
    what,
    problems: rows.map((r) => `W4 approval on submission ${r.submission_id} row ${r.productsorder_id} (by ${r.approved_by}): Santi decides it before the cutover`),
  };
}

async function noCommandWithoutRequest(): Promise<PreflightCheck> {
  // As JSON: before drizzle/0017 the table has neither column, between 0017
  // and 0030 only the id — the same question is asked of every shape.
  const rows = rowsOf(
    await readQuery(sql`
      SELECT s.id::text AS id, s.j ->> 'command_id' AS command_id
        FROM (SELECT x.id, to_jsonb(x) AS j FROM return_submissions x) s
       WHERE s.j ->> 'command_id' IS NOT NULL AND s.j ->> 'command_payload' IS NULL
       ORDER BY s.id`)
  );
  return {
    id: "no-command-without-request",
    what: "every submission holding a submit command id also holds its canonical request (drizzle/0030 refuses any other)",
    problems: rows.map((r) => `submission ${r.id}: command ${r.command_id} has no stored request`),
  };
}

export async function preflight(): Promise<PreflightReport> {
  const schema = await schema0016b();
  const checks = [await f4NeverApplied(), schema, await noCommandWithoutRequest()];
  // The rows 0016b holds are read only from a database that has it: without
  // its schema the report already blocks, and there is nothing to read.
  if (schema.problems.length === 0) checks.push(await backfill0016b(), await noW4Approval());
  return { pass: checks.every((c) => c.problems.length === 0), checks };
}

export function renderPreflight(report: PreflightReport): string {
  const lines = [`preflight: ${report.pass ? "PASS" : "BLOCKED"}`];
  for (const c of report.checks) {
    lines.push(`  ${c.problems.length === 0 ? "ok  " : "FAIL"} ${c.id}: ${c.what}`);
    for (const p of c.problems) lines.push(`         - ${p}`);
  }
  return lines.join("\n");
}
