// F4 merge Rev 7.1 change 6 + Rev 7.2 Q9 (Santi: A): the residual approvals of
// an `--approve-file` (scripts/reconcile-legacy.ts, runbook residual-decisions),
// RESUMED BEFORE fresh eligibility, by persisted GROUP.
//
// An approval already recorded (`settlement_approvals`, drizzle/0010) names its
// submission: that submission is the group's identity — explicit data, never a
// grouping recomputed from today's population. A re-run after a crash between
// the acceptance's commit and its admission therefore finds each persisted
// group by its submission, hands the WHOLE group to
// `recordApprovedLegacySubmission` (whose resume validates the stored
// approval, its submission and its parcel link) and admits it. A file that
// names only part of a persisted group is refused: a group is never resumed
// per row. Only rows with no persisted approval need this run's population
// and `approvalBasisOf` (`fresh`). The acceptance writes no payment (A6b = B:
// `residual-payments` binds it).
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import { approvalProblem, recordApprovedLegacySubmission, type ApprovalInput } from "./legacy";
import { idListOf } from "./legacyTerms";
import type { ApprovalBasis } from "./ledger";

export type ApprovalFileRow = { productsorderId: number; amountCents: number; approvedBy: string };

export type ResidualApprovalDeps = {
  /**
   * A row with NO persisted approval: its basis, cap and group from this
   * run's population, or why it cannot be approved.
   */
  fresh: (row: ApprovalFileRow) => { ok: true; basis: ApprovalBasis; capCents: number; group: string } | { ok: false; reason: string };
  admit: (submissionId: string, ids: number[]) => Promise<{ ok: true; admitted: number[] } | { ok: false; held: string }>;
};

export type ResidualGroupOutcome = {
  rows: number[];
  source: "persisted" | "fresh";
  result: string;
  submissionId: string | null;
  refused: string[];
};

export type ResidualApprovalsRun =
  | { ok: false; refused: string[] }
  | { ok: true; groups: ResidualGroupOutcome[] };

type Persisted = { productsorder_id: number; submission_id: string; basis: ApprovalBasis; cap_cents: number };

async function persistedApprovals(ids: number[]): Promise<Persisted[]> {
  if (ids.length === 0) return [];
  const result: any = await readQuery(sql`
    SELECT a.productsorder_id, a.submission_id::text AS submission_id, a.basis, a.cap_cents
      FROM settlement_approvals a
     WHERE a.submission_id IN (SELECT submission_id FROM settlement_approvals WHERE productsorder_id IN ${idListOf(ids)})
     ORDER BY a.submission_id, a.productsorder_id`);
  return (result?.rows ?? result ?? []).map((r: any) => ({
    productsorder_id: Number(r.productsorder_id),
    submission_id: String(r.submission_id),
    basis: r.basis as ApprovalBasis,
    cap_cents: Number(r.cap_cents),
  }));
}

/**
 * Decide the whole file first (nothing written on any refusal), then write:
 * persisted groups (resume + admit) before fresh groups (record + admit).
 */
export async function runResidualApprovals(
  job: WriteCapability,
  rows: readonly ApprovalFileRow[],
  deps: ResidualApprovalDeps,
  opts: { write: boolean }
): Promise<ResidualApprovalsRun> {
  const refused: string[] = [];
  const ids = rows.map((r) => r.productsorderId);
  if (new Set(ids).size !== ids.length) return { ok: false, refused: ["a row appears twice in the approval file"] };
  const byRow = new Map(rows.map((r) => [r.productsorderId, r]));
  const persisted = await persistedApprovals(ids);
  const groups: Array<{ source: "persisted" | "fresh"; approvals: ApprovalInput[] }> = [];

  // Persisted groups, by submission identity: the file must name the WHOLE group.
  const bySubmission = new Map<string, Persisted[]>();
  for (const p of persisted) (bySubmission.get(p.submission_id) ?? bySubmission.set(p.submission_id, []).get(p.submission_id)!).push(p);
  // A row with a persisted approval is never decided fresh, whether its group resumes or is refused.
  const resumed = new Set<number>(persisted.map((p) => p.productsorder_id));
  for (const [submissionId, members] of Array.from(bySubmission)) {
    const missing = members.filter((m) => !byRow.has(m.productsorder_id)).map((m) => m.productsorder_id);
    if (missing.length > 0) {
      refused.push(`approval group of submission ${submissionId} is recorded with rows ${members.map((m) => m.productsorder_id).join(",")}: the file lacks ${missing.join(",")}`);
      continue;
    }
    const approvals = members.map((m) => {
      const r = byRow.get(m.productsorder_id)!;
      return { productsorderId: m.productsorder_id, basis: m.basis, capCents: m.cap_cents, amountCents: r.amountCents, approvedBy: r.approvedBy };
    });
    groups.push({ source: "persisted", approvals });
  }

  // Fresh rows: this run's population decides them, grouped as the census groups them.
  const fresh = new Map<string, ApprovalInput[]>();
  for (const r of rows) {
    if (resumed.has(r.productsorderId)) continue;
    const decided = deps.fresh(r);
    if (!decided.ok) {
      refused.push(`${r.productsorderId}: ${decided.reason}`);
      continue;
    }
    const approval: ApprovalInput = { ...r, basis: decided.basis, capCents: decided.capCents };
    const problem = approvalProblem(approval);
    if (problem) {
      refused.push(`${r.productsorderId}: ${problem}`);
      continue;
    }
    (fresh.get(decided.group) ?? fresh.set(decided.group, []).get(decided.group)!).push(approval);
  }
  for (const approvals of Array.from(fresh.values())) groups.push({ source: "fresh", approvals });
  if (refused.length > 0) return { ok: false, refused };

  const out: ResidualGroupOutcome[] = [];
  for (const g of groups) {
    const groupIds = g.approvals.map((a) => a.productsorderId).sort((a, b) => a - b);
    const label = g.approvals.map((a) => `${a.productsorderId}=${a.amountCents} (${a.basis}, by ${a.approvedBy})`).join(", ");
    if (!opts.write) {
      out.push({ rows: groupIds, source: g.source, result: `would ${g.source === "persisted" ? "resume" : "record"} and admit ${label}`, submissionId: null, refused: [] });
      continue;
    }
    const sub = await recordApprovedLegacySubmission(job, g.approvals);
    if (!sub.ok) {
      out.push({ rows: groupIds, source: g.source, result: `approved ${label} NOT recorded: ${sub.held}`, submissionId: null, refused: [sub.held] });
      continue;
    }
    // A recorded group whose admission is held is durable state recovery owns, not a refusal.
    const admitted = await deps.admit(sub.submissionId, groupIds);
    out.push({
      rows: groupIds,
      source: g.source,
      submissionId: sub.submissionId,
      result: `approved ${label}: submission ${sub.submissionId}, ` + (admitted.ok ? `admitted ${admitted.admitted.join(",")}` : `held: ${admitted.held}`),
      refused: [],
    });
  }
  return { ok: true, groups: out };
}
