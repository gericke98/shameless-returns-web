import "server-only";
// The F4 pre-arm report (plan 2026-12-16 R2-9, D9-A; read-only): what the
// order-based reconciliation engine was for, rebuilt PER SUBMISSION on the
// cron's own read paths — never a parallel engine:
//
//   candidates, stored vs fresh facts, reachability under the cap
//       the auto-approve run itself in manual-dry mode (lib/settlement/
//       autoApprove.ts with ONLY the read capabilities): the same evidence
//       fetch, observation projection, gate and REAL admission prepare;
//   the protected roster (R2-4)
//       every operator hold since ROSTER_SINCE, read on its own, set-compared
//       with the --protected list, each entry's submission, hold and lines
//       read, and the REAL prepare asked: it must refuse BY that hold;
//   outstanding operations and recovery exposure (R2-5)
//       every unfinished settlement operation with its dependency readiness
//       (lib/settlement/readiness.ts) and its execution eligibility under
//       `claim`'s own predicates (ledger.ts outstandingOperations) — kept
//       apart; and what each recovery cron would move on resume, through the
//       recovery crons' own selections.
//
// Completeness is per SOURCE: any source that did not give complete evidence
// makes the whole report INCOMPLETE (never silently partial). The script
// (scripts/f4-prearm-report.ts) renders it; nothing here sends, writes or
// starts anything.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { Budget } from "@/lib/budget";
import {
  judgeProtection,
  judgeRoster,
  ROSTER_SINCE,
  rosterProblems,
  type ProtectedEntry,
  type ProtectedEvidence,
  type ProtectedVerdict,
  type RosterHold,
  type RosterVerdict,
} from "@/lib/server/protectedSubmissions";
import type { AutoApproveConfig } from "@/lib/server/autoApproveConfig";
import { prepareAdmission, STORED_VIEW } from "@/lib/settlement/admission";
import { AmphoraUnreachable, runAutoApprove, ShopifyUnreachable, type AutoApproveReport } from "@/lib/settlement/autoApprove";
import { readCapabilities, type ReadCapabilities } from "@/lib/settlement/autoApproveCapabilities";
import { operationsOf, outstandingOperations, recoverableOperations, type OutstandingOperation } from "@/lib/settlement/ledger";
import { scheduleOf, type Readiness } from "@/lib/settlement/readiness";
import { recoverablePaymentRefunds } from "@/lib/payments/refundLedger";
import { openCancelCommands } from "@/lib/cancellation/recovery";
import { lifecycleCandidates, owedChangeWakes, unplannedEffectsToRecover } from "@/lib/lifecycle/recovery";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** How many rows a recovery selection is read with; reaching it makes that source INCOMPLETE. */
export const EXPOSURE_LIMIT = 1000;

export type SourceName =
  | "auto-approve-run"
  | "amphora-registrations"
  | "shopify-return-statuses"
  | "admission-prepare"
  | "decisions"
  | "budget"
  | "protected-roster"
  | "recovery-exposure";

/** One source's completeness: complete, or why not (typed by source; `detail` is presentation). */
export type SourceCompleteness = { source: SourceName; complete: boolean; detail: string | null };

export type Reachability = {
  cap: number;
  /** Submissions prepare would admit, in the run's candidate order, that fall within the cap. */
  reached: string[];
  /** The same past the cap: the run would not reach them. */
  beyondCap: string[];
};

export type OperationExposure = OutstandingOperation & { readiness: Readiness };

export type RecoveryExposure = {
  /** settlement-recovery: operations it would move (claim, take over, re-read). */
  settlementOperations: Array<{ id: string; submissionId: string; kind: string; state: string }>;
  /** settlement-recovery: refund obligations nobody finished. */
  paymentRefunds: string[];
  /** settlement-recovery: cancel commands not finished. */
  cancelCommands: Array<{ id: string; kind: string; state: string; sentPastFence: boolean; createdPastFence: boolean }>;
  /** lifecycle-recovery: submissions whose run has work. */
  lifecycleRuns: Array<{ submissionId: string; method: string; next: string | null; needsRun: boolean }>;
  /** lifecycle-recovery: unplanned effects (emails, approvals, stock-hold reserve/release, collection asks). */
  unplannedEffects: Array<{ effectId: string; kind: string; owner: string }>;
  /** lifecycle-recovery: method-change wakes not delivered. */
  changeWakes: Array<{ changeId: string; submissionId: string }>;
  /** Selections that reached EXPOSURE_LIMIT (their lists are not the whole population). */
  truncated: string[];
};

export type RosterSection =
  | { kind: "not-checked"; why: string }
  | { kind: "checked"; verdict: RosterVerdict; entries: ProtectedVerdict[]; problems: string[] };

export type PrearmReport = {
  generatedAt: string;
  /** R1-A11: the configuration this forecast was made under — the activation record's (lib/cutover/activationConfig.ts). */
  config: AutoApproveConfig;
  status: "COMPLETE" | "INCOMPLETE";
  sources: SourceCompleteness[];
  /** The manual-dry auto-approve run, or why it refused (a provider unreadable). */
  autoApprove: { kind: "ran"; report: AutoApproveReport } | { kind: "refused"; provider: "Amphora" | "Shopify"; detail: string };
  reachability: Reachability | null;
  roster: RosterSection;
  operations: OperationExposure[];
  recovery: RecoveryExposure;
};

export type PrearmDeps = {
  read: ReadCapabilities;
  roster(): Promise<RosterHold[]>;
  protectedEvidence(entry: ProtectedEntry, budget: Budget): Promise<ProtectedEvidence>;
  outstanding(): Promise<OutstandingOperation[]>;
  exposure(): Promise<RecoveryExposure>;
};

export function prearmDeps(): PrearmDeps {
  return { read: readCapabilities(), roster: readRoster, protectedEvidence: readProtectedEvidence, outstanding: outstandingOperations, exposure: readExposure };
}

export async function prearmReport(
  input: { budget: Budget; config: AutoApproveConfig; protectedList: ProtectedEntry[] | null; now?: Date },
  deps: PrearmDeps = prearmDeps()
): Promise<PrearmReport> {
  const now = input.now ?? new Date();

  // 1. The cron's own decision, read-only: a manual dry run holds no alert and no writer.
  let autoApprove: PrearmReport["autoApprove"];
  try {
    autoApprove = { kind: "ran", report: await runAutoApprove(input.budget, { mode: "manual-dry", read: deps.read }, input.config) };
  } catch (error) {
    if (!(error instanceof AmphoraUnreachable) && !(error instanceof ShopifyUnreachable)) throw error;
    autoApprove = { kind: "refused", provider: error instanceof AmphoraUnreachable ? "Amphora" : "Shopify", detail: error.message };
  }

  // 2. The protected roster (R2-4), read on its own.
  const roster = await rosterSection(input.protectedList, input.budget, deps);

  // 3. Outstanding operations: readiness and claim eligibility, apart.
  const operations = await withReadiness(await deps.outstanding(), now);

  // 4. What recovery would move on resume.
  const recovery = await deps.exposure();

  const report: Omit<PrearmReport, "status" | "sources"> = {
    generatedAt: now.toISOString(),
    config: input.config,
    autoApprove,
    reachability: autoApprove.kind === "ran" ? reachabilityOf(autoApprove.report, input.config.cap) : null,
    roster,
    operations,
    recovery,
  };
  const sources = sourcesOf(report);
  return { ...report, status: sources.every((s) => s.complete) ? "COMPLETE" : "INCOMPLETE", sources };
}

/** Within the cap, in the run's own candidate order (the dry run's `capReached`). */
export function reachabilityOf(report: AutoApproveReport, cap: number): Reachability {
  const ready = report.decisions.filter((d) => d.prepare.kind === "ready");
  return {
    cap,
    reached: ready.filter((d) => !d.capReached).map((d) => d.submission),
    beyondCap: ready.filter((d) => d.capReached).map((d) => d.submission),
  };
}

/** Every source's completeness. Any incomplete one makes the report INCOMPLETE. */
export function sourcesOf(r: Omit<PrearmReport, "status" | "sources">): SourceCompleteness[] {
  const out: SourceCompleteness[] = [];
  const add = (source: SourceName, complete: boolean, detail: string | null) => out.push({ source, complete, detail: complete ? null : detail });
  if (r.autoApprove.kind === "refused") {
    add("auto-approve-run", false, `${r.autoApprove.provider} unreadable: ${r.autoApprove.detail}`);
  } else {
    const a = r.autoApprove.report;
    const done = (s: string) => s === "complete" || s === "none";
    add("auto-approve-run", true, null);
    add("amphora-registrations", done(a.evidence.amphora.status), `${a.evidence.amphora.status}: ${a.evidence.amphora.missed.length} not read, ${a.evidence.amphora.unattempted.length} not reached`);
    add(
      "shopify-return-statuses",
      done(a.evidence.shopify.status) && a.evidence.shopify.absent.length === 0,
      `${a.evidence.shopify.status}${a.evidence.shopify.absent.length ? `, ${a.evidence.shopify.absent.length} return(s) absent from the answer` : ""}`
    );
    const prepares = a.evidenceCalls.filter((c) => c.source === "admission-prepare");
    const badPrepares = prepares.filter((c) => c.outcome !== "answered" || c.evidence !== "complete");
    add("admission-prepare", badPrepares.length === 0, `${badPrepares.length} of ${prepares.length} prepare call(s) without complete evidence: ${badPrepares.map((c) => c.callId).join(", ")}`);
    const incomplete = a.decisions.filter((d) => d.evidence.kind === "incomplete");
    add("decisions", incomplete.length === 0 && a.threw.length === 0, `${incomplete.length} decision(s) with missing evidence, ${a.threw.length} that threw`);
    add("budget", !a.budgetExhausted, "the work budget ran out before every candidate was decided");
  }
  add("protected-roster", r.roster.kind === "checked" && r.roster.problems.length === 0, r.roster.kind === "not-checked" ? r.roster.why : `${r.roster.kind === "checked" ? r.roster.problems.length : 0} problem(s)`);
  add("recovery-exposure", r.recovery.truncated.length === 0, `selections at the ${EXPOSURE_LIMIT}-row limit: ${r.recovery.truncated.join(", ")}`);
  return out;
}

async function rosterSection(list: ProtectedEntry[] | null, budget: Budget, deps: PrearmDeps): Promise<RosterSection> {
  if (list === null) return { kind: "not-checked", why: "no --protected list given: the roster gate cannot pass" };
  const verdict = judgeRoster(await deps.roster(), list);
  const entries: ProtectedVerdict[] = [];
  for (const entry of list) entries.push(judgeProtection(entry, await deps.protectedEvidence(entry, budget)));
  const problems = [...rosterProblems(verdict), ...entries.flatMap((e) => e.problems.map((p) => `protected ${e.submissionId}: ${p}`))];
  return { kind: "checked", verdict, entries, problems };
}

/** Dependency readiness per operation, from ALL of its submission's operations (a done predecessor included). */
async function withReadiness(ops: OutstandingOperation[], now: Date): Promise<OperationExposure[]> {
  const bySubmission = new Map<string, Map<string, Readiness>>();
  for (const submissionId of Array.from(new Set(ops.map((o) => o.submissionId)))) {
    const schedule = scheduleOf(await operationsOf(submissionId), now.getTime());
    bySubmission.set(submissionId, new Map(Array.from(schedule, ([id, s]) => [id, s.readiness])));
  }
  return ops.map((o) => ({ ...o, readiness: bySubmission.get(o.submissionId)?.get(o.id) ?? "dependency-blocked" }));
}

// ── readers (read-only; each by stable id) ─────────────────────────────────

/** R2-4 step 1: the operator roster, on its own — every operator hold opened at or after ROSTER_SINCE. */
export async function readRoster(): Promise<RosterHold[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT id, submission_id, created_at, resolution, resolved_at FROM settlement_holds
       WHERE cause = 'operator' AND created_at >= ${ROSTER_SINCE}::timestamptz
       ORDER BY created_at, id`)
  ).map((r) => ({
    holdId: String(r.id),
    submissionId: String(r.submission_id),
    createdAt: new Date(r.created_at).toISOString(),
    resolution: r.resolution === "release" || r.resolution === "manual" ? r.resolution : null,
    resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
  }));
}

/** R2-4 steps 3–4: the entry's submission, expected hold and lines, then the REAL prepare on those lines. */
export async function readProtectedEvidence(entry: ProtectedEntry, budget: Budget): Promise<ProtectedEvidence> {
  const [sub] = rowsOf(await readQuery(sql`SELECT id, order_id, state, holder FROM return_submissions WHERE id = ${entry.submissionId}::uuid`));
  const [hold] = entry.expectedHoldId
    ? rowsOf(
        await readQuery(sql`
          SELECT id, submission_id, cause, resolution, resolved_at, taken_at FROM settlement_holds WHERE id = ${entry.expectedHoldId}::uuid`)
      )
    : [];
  const lines = rowsOf(
    await readQuery(sql`
      SELECT sl.productsorder_id, p.refunded FROM submission_lines sl
        LEFT JOIN productsorder p ON p.id = sl.productsorder_id
       WHERE sl.submission_id = ${entry.submissionId}::uuid
       ORDER BY sl.productsorder_id`)
  ).map((r) => ({ productsorderId: Number(r.productsorder_id), refunded: r.refunded == null ? null : r.refunded === true || r.refunded === "t" }));
  let admission: ProtectedEvidence["admission"] = null;
  if (sub && lines.length > 0) {
    const prepared = await prepareAdmission(entry.submissionId, lines.map((l) => l.productsorderId), STORED_VIEW, budget);
    admission = prepared.kind === "refused" ? { kind: "refused", refusal: prepared.refusal } : { kind: prepared.kind };
  }
  return {
    submission: sub ? { id: String(sub.id), orderId: String(sub.order_id), state: String(sub.state), holder: sub.holder ?? null } : null,
    hold: hold
      ? {
          id: String(hold.id),
          submissionId: String(hold.submission_id),
          cause: String(hold.cause),
          resolution: hold.resolution === "release" || hold.resolution === "manual" ? hold.resolution : null,
          resolvedAt: hold.resolved_at ? new Date(hold.resolved_at).toISOString() : null,
          takenAt: hold.taken_at ? new Date(hold.taken_at).toISOString() : null,
        }
      : null,
    lines,
    admission,
  };
}

/** R2-5: what each recovery cron would move on resume — through the crons' OWN selections. */
export async function readExposure(): Promise<RecoveryExposure> {
  const truncated: string[] = [];
  const capped = <T>(name: string, rows: T[]): T[] => {
    if (rows.length >= EXPOSURE_LIMIT) truncated.push(name);
    return rows;
  };
  const settlementOperations = capped("settlement-operations", await recoverableOperations(EXPOSURE_LIMIT)).map((o) => ({
    id: o.id,
    submissionId: o.submissionId,
    kind: o.kind,
    state: o.state,
  }));
  const paymentRefunds = capped("payment-refunds", await recoverablePaymentRefunds(EXPOSURE_LIMIT));
  const cancelCommands = (await openCancelCommands()).map((c) => ({
    id: String(c.id),
    kind: String(c.kind),
    state: String(c.state),
    sentPastFence: c.sent_past_fence === true || c.sent_past_fence === "t",
    createdPastFence: c.created_past_fence === true || c.created_past_fence === "t",
  }));
  const lifecycleRuns = capped("lifecycle-runs", await lifecycleCandidates(EXPOSURE_LIMIT)).map((c) => ({
    submissionId: c.submissionId,
    method: c.method,
    next: c.next ? `${c.next.kind}:${c.next.commandKey}` : null,
    needsRun: c.needsRun,
  }));
  const unplannedEffects = capped("unplanned-effects", await unplannedEffectsToRecover(EXPOSURE_LIMIT)).map((e) => ({
    effectId: e.effectId,
    kind: e.kind,
    owner: e.submissionId,
  }));
  const changeWakes = capped("change-wakes", await owedChangeWakes(EXPOSURE_LIMIT)).map((w) => ({ changeId: w.changeId, submissionId: w.submissionId }));
  return { settlementOperations, paymentRefunds, cancelCommands, lifecycleRuns, unplannedEffects, changeWakes, truncated };
}

/** The report as an operator reads it: one line per source, then the sections. Presentation only. */
export function renderPrearm(r: PrearmReport): string {
  const lines: string[] = [`F4 PRE-ARM REPORT ${r.generatedAt}: ${r.status}`, ``, `Sources:`];
  for (const s of r.sources) lines.push(`  ${s.complete ? "ok  " : "MISS"} ${s.source}${s.detail ? ` — ${s.detail}` : ""}`);
  if (r.autoApprove.kind === "ran") {
    const a = r.autoApprove.report;
    lines.push(``, `Candidates: ${a.scanned} decided (run ${a.runId}), ${a.decisions.filter((d) => d.prepare.kind === "ready").length} prepare-ready.`);
    for (const d of a.decisions) {
      const prep = d.prepare.kind === "refused" ? `refused ${d.prepare.reason}` : d.prepare.kind;
      lines.push(`  ${d.order} / ${d.submission}: gate ${d.gate.map((g) => g.verdict).join(",") || "-"}; prepare ${prep}; evidence ${d.evidence.kind}${d.capReached ? "; BEYOND CAP" : ""}`);
    }
    const changed = a.observations.filter((o) => o.changed.length > 0);
    lines.push(``, `Stored vs fresh facts: ${a.observations.length} parcel(s), ${changed.length} would change.`);
    for (const o of changed) lines.push(`  ${o.registrationId}: ${o.changed.join(", ")}`);
  } else {
    lines.push(``, `Auto-approve dry run REFUSED: ${r.autoApprove.provider} unreadable (${r.autoApprove.detail}).`);
  }
  if (r.reachability) {
    lines.push(``, `Reachability under cap ${r.reachability.cap}: ${r.reachability.reached.length} reached, ${r.reachability.beyondCap.length} beyond.`);
  }
  lines.push(``, r.roster.kind === "checked" ? `Protected roster (since ${ROSTER_SINCE}): ${r.roster.problems.length} problem(s).` : `Protected roster: NOT CHECKED (${r.roster.why}).`);
  if (r.roster.kind === "checked") for (const p of r.roster.problems) lines.push(`  ${p}`);
  const claimable = r.operations.filter((o) => o.eligibility.claimable);
  lines.push(``, `Outstanding operations: ${r.operations.length} (${claimable.length} claimable now).`);
  for (const o of r.operations) {
    const e = o.eligibility;
    const blocks = [
      !e.claimableState && `state ${o.state}`,
      e.reconciliationRecord && "reconciliation record",
      !e.dependencyDone && "predecessor not done",
      e.blockingHolds.length > 0 && `held (${e.blockingHolds.map((h) => h.id).join(", ")})`,
      e.takenByHand && "taken by hand",
      e.unreleasedStockHolds.length > 0 && `stock holds not released (${e.unreleasedStockHolds.join(", ")})`,
      e.legacyShape && "legacy shape",
    ].filter(Boolean);
    lines.push(`  ${o.id} ${o.kind} ${o.state} [${o.readiness}] ${e.claimable ? "CLAIMABLE" : `blocked: ${blocks.join("; ")}`}`);
  }
  const x = r.recovery;
  lines.push(
    ``,
    `Recovery exposure on resume: ${x.settlementOperations.length} settlement op(s), ${x.paymentRefunds.length} refund obligation(s), ` +
      `${x.cancelCommands.length} cancel command(s), ${x.lifecycleRuns.length} lifecycle run(s), ${x.unplannedEffects.length} unplanned effect(s), ` +
      `${x.changeWakes.length} change wake(s).`
  );
  return lines.join("\n");
}

