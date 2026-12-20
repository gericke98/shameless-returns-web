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

async function noW4Approval(): Promise<PreflightCheck> {
  const what = "no legacy_terms_approvals row exists (Q5 = A: W4 is frozen; the cutover carries none)";
  const [t] = rowsOf(await readQuery(sql`SELECT to_regclass('public.legacy_terms_approvals') IS NOT NULL AS present`));
  if (!t?.present) return { id: "no-w4-approval", what, problems: ["table legacy_terms_approvals does not exist: apply drizzle/0016b first"] };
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
  const checks = [await f4NeverApplied(), await noW4Approval(), await noCommandWithoutRequest()];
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
