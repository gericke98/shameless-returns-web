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
//                     (parcel_dispositions, line_dispositions, residual_census)
//                     exists.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type PreflightCheck = { id: string; what: string; problems: string[] };
export type PreflightReport = { pass: boolean; checks: PreflightCheck[] };

/** The tables drizzle/0018 creates that Rev 7 changed: any of them present means 0018 already ran here. */
export const F4_0018_TABLES = ["parcel_dispositions", "line_dispositions", "residual_census"] as const;

async function f4NeverApplied(): Promise<PreflightCheck> {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT array_remove(ARRAY[
               CASE WHEN to_regclass('public.parcel_dispositions') IS NOT NULL THEN 'parcel_dispositions' END,
               CASE WHEN to_regclass('public.line_dispositions') IS NOT NULL THEN 'line_dispositions' END,
               CASE WHEN to_regclass('public.residual_census') IS NOT NULL THEN 'residual_census' END], NULL) AS present`)
  );
  const present: string[] = row?.present ?? [];
  return {
    id: "f4-never-applied",
    what: "drizzle/0018 was never applied to this database (none of its disposition / census tables exists)",
    problems: present.map((t) => `table ${t} exists: drizzle/0018 was applied here`),
  };
}

export async function preflight(): Promise<PreflightReport> {
  const checks = [await f4NeverApplied()];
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
