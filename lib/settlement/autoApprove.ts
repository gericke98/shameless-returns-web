import { randomUUID } from "node:crypto";
import { BudgetExhausted, type Budget } from "@/lib/budget";
import { admissionHold, decideAutoApprove, type GateLine, type Hold } from "@/lib/autoApproveGate";
import { MEMBERSHIP_CHANGED } from "@/lib/parcels/locks";
import { observe, type Observation, type RefreshOutcome } from "@/lib/parcels/refresh";
import { projectStoredFacts, type CoverageOverlay, type LineCoverage, type StoredParcelFacts } from "@/lib/parcels/receipt";
import { describeError } from "@/lib/describeError";
import { AdmissionCommitUnknown, renderRefusal, STORED_VIEW, type AdmissionRefusal, type AdmissionView, type Prepared } from "./admission";
import type { SettlementCandidate, ShortfallDetail } from "./ledger";
import type { Capabilities, RecordedHold } from "./autoApproveCapabilities";

/**
 * F4-3 §8 (R2-2, R2-5, R2-9) and the F4 cutover's B3 (M2, M3-A, R2-2, R2-3,
 * D2-A, D3-A): the auto-approve run, per SUBMISSION, in one of three modes
 * whose powers are its capabilities (lib/settlement/autoApproveCapabilities.ts).
 *
 * Every mode runs the SAME decision:
 *   1. fetch the Amphora evidence of every candidate parcel (read);
 *   2. `observe` each read (pure) — armed PERSISTS it (version-checked) and
 *      decides from the facts read back; a dry run PROJECTS the same write
 *      onto the stored facts and the receipt coverage (nothing written);
 *   3. the gate, per parcel, from those facts;
 *   4. admission PREPARE (read) over the same view;
 *   5. armed only: the guarded COMMIT under an admission id and this run's
 *      id (the cap is counted there, from the admission records, before
 *      anything is dispatched), then the releases and the operations.
 *
 * Unit: an accepted submission with an uncovered admissible obligation
 * (`settlementCandidates`); existing operations are recovery's. Rotation:
 * least recently checked first; an armed run stamps every candidate it looks
 * at. Cap: submissions ADMITTED (committed) under this run.
 */
export type CommitDependence =
  /** The observation's own CAS may lose (stale, membership, number claim): a wait. */
  | "observation-write"
  /** The commit re-checks every approved parcel's fact_version. */
  | "observation-version"
  /** The submission's admission fence, holder, hold and dispositions. */
  | "submission-fence"
  /** The receipt is re-decided under the parcel lock. */
  | "receipt-under-lock"
  /** The run's cap is counted at commit. */
  | "run-cap";

export type MissingEvidence =
  | { source: "amphora"; registrationId: string; reason: "unreadable" | "absent" | "not-refreshable" | "observation-refused" }
  | { source: "shopify"; returnId: string };

export type SubmissionDecision = {
  order: string;
  submission: string;
  evidence: { kind: "complete" } | { kind: "incomplete"; missing: MissingEvidence[] };
  /** One verdict per parcel the uncovered lines travel in. */
  gate: Array<{ registrationId: string | null; verdict: "settle" | Hold["kind"]; reason: string | null }>;
  prepare:
    | { kind: "not-evaluated" }
    | { kind: "ready"; operations: Array<{ kind: string; amountCents: number; currency: string; members: number[] }> }
    | { kind: "short"; short: ShortfallDetail }
    | { kind: "refused"; refusal: AdmissionRefusal; reason: string };
  /** Whether this admission falls beyond the run's cap (dry: prospective; armed: refused at commit). */
  capReached: boolean;
  /** What only the guarded commit decides (dry: what this forecast depends on). */
  commitDependent: CommitDependence[];
  /** Armed: what the commit did. */
  commit?:
    | { kind: "admitted"; admissionId: string; operationIds: string[]; readBack: boolean }
    | { kind: "refused"; refusal: AdmissionRefusal; reason: string }
    | { kind: "not-committed"; admissionId: string; error: string };
};

export type AutoApproveReport = {
  mode: Capabilities["mode"];
  runId: string;
  scanned: number;
  /** Armed: submissions admitted under this run (the admission records). Dry: would be admitted, within the cap. */
  admitted: number;
  held: Array<{ order: string; submission: string; reason: string; kind: Hold["kind"] | "settlement-hold" }>;
  /** Admitted, not yet paid: in flight, goods pending, or unresolved (the ledger owns them). */
  unfinished: Array<{ order: string; row: number; status: string }>;
  capped: boolean;
  budgetExhausted: boolean;
  dry: boolean;
  decisions: SubmissionDecision[];
};

export type AutoApproveOptions = {
  cap: number;
  graceDays: number;
  now?: () => Date;
  runId?: string;
};

export class AmphoraUnreachable extends Error {}
export class ShopifyUnreachable extends Error {}

/** This run's observation of one parcel: armed's persisted outcome, or a dry projection. */
export type Observed = RefreshOutcome | { kind: "projected"; registrationId: string; observation: Observation };

export async function runAutoApprove(budget: Budget, caps: Capabilities, options: AutoApproveOptions): Promise<AutoApproveReport> {
  const now = options.now ?? (() => new Date());
  const report: AutoApproveReport = {
    mode: caps.mode,
    runId: options.runId ?? randomUUID(),
    scanned: 0,
    admitted: 0,
    held: [],
    unfinished: [],
    capped: false,
    budgetExhausted: false,
    dry: caps.mode !== "armed",
    decisions: [],
  };
  const candidates = await caps.read.candidates();
  if (candidates.length === 0) return report;

  const registrations = Array.from(
    new Set(candidates.flatMap((c) => c.lines.map((l) => l.registrationId)).filter((r): r is string => r !== null))
  );

  // 1–2. Evidence, then observation. Every mode reads Amphora; only armed
  // writes. D6: the gate decides from STORED facts (read back after the
  // write) or, dry, from the projection of the same write. F2: only a
  // refreshed (or projected) observation authorizes deciding from them.
  const observed = new Map<string, Observed>();
  const projections: Observation["projection"][] = [];
  if (registrations.length > 0) {
    const evidence = await caps.read.fetchEvidence(registrations, budget);
    if (evidence.length > 0 && evidence.every((e) => e.kind === "unreadable")) {
      throw new AmphoraUnreachable((evidence[0] as { error?: string }).error ?? "unreadable");
    }
    const refreshed: Array<{ orderId: string; effects: readonly string[] }> = [];
    for (const e of evidence) {
      if (e.kind !== "read") {
        observed.set(e.registrationId, e);
        continue;
      }
      const observation = observe(e.stored, e.record);
      if (caps.mode === "armed") {
        const outcome = await caps.settle.persistObservation(observation);
        observed.set(e.registrationId, outcome);
        if (outcome.kind === "refreshed") refreshed.push(outcome);
      } else {
        observed.set(e.registrationId, { kind: "projected", registrationId: e.registrationId, observation });
        projections.push(observation.projection);
      }
    }
    if (caps.mode === "armed") await caps.settle.startParcelEffects(refreshed);
  }

  const allLines = candidates.flatMap((c) => c.lines.map((l) => l.productsorderId));
  const overlay: CoverageOverlay = projections.map((p) => ({ registrationId: p.registrationId, receivedItems: p.receivedItems, status: p.status }));
  const view: AdmissionView =
    caps.mode === "armed" ? STORED_VIEW : { coverage: (pos) => caps.read.projectedCoverage(pos, overlay) };
  const coverage = new Map((await view.coverage(allLines)).map((c) => [c.productsorderId, c]));
  const facts = await caps.read.storedFacts(registrations);
  for (const p of projections) {
    const stored = facts.get(p.registrationId);
    if (stored) facts.set(p.registrationId, projectStoredFacts(stored, p));
  }

  // The Shopify returns of every line that needs one, paginated under the
  // Budget. A spent budget decides nothing (a wait); a failed read refuses
  // the run — without it paid cannot be told from unpaid. A gid absent from
  // the answer is unreadable for THAT line (an investigation).
  const returnIds = Array.from(
    new Set(candidates.flatMap((c) => c.lines.filter((l) => !l.approvedReserved && l.shopifyReturnId).map((l) => l.shopifyReturnId!)))
  );
  let statuses: Record<string, string | undefined>;
  try {
    statuses = await caps.read.returnStatuses(returnIds, budget);
  } catch (error) {
    if (error instanceof BudgetExhausted) {
      report.budgetExhausted = true;
      return report;
    }
    throw new ShopifyUnreachable(describeError(error));
  }

  const ctx: Context = { budget, caps, options, coverage, facts, statuses, observed, view, report, runAdmissions: 0, prospective: 0 };
  for (const candidate of candidates) {
    if (caps.mode === "armed" && (ctx.runAdmissions >= options.cap || report.capped)) {
      report.capped = true;
      break;
    }
    if (budget.exhausted()) {
      report.budgetExhausted = true;
      break;
    }
    report.scanned += 1;
    const step = { enteredCommit: false };
    try {
      await decideCandidate(candidate, ctx, now(), step);
    } catch (error) {
      // D2-A: a commit whose outcome cannot be established stops the run —
      // the cap could not be counted, so nothing more is admitted.
      if (error instanceof AdmissionCommitUnknown) throw error;
      // One bad submission must not stop the sweep — the rest are still owed.
      // Say only what is true: a throw before the commit moved nothing.
      const label = candidate.orderNumber ?? candidate.orderId;
      console.error(`[auto-approve] ${label} / submission ${candidate.submissionId} failed:`, describeError(error));
      report.held.push({ order: label, submission: candidate.submissionId, reason: "threw", kind: "wait" });
      if (caps.mode !== "manual-dry") {
        await caps.alert.alertOps(
          step.enteredCommit ? `[returns] AUTO-APPROVE FAILED — order ${label}` : `[returns] AUTO-APPROVE HELD — order ${label}`,
          (step.enteredCommit
            ? [
                `The auto-approve run threw while settling submission ${candidate.submissionId} of ${label}.`,
                `Every effect is an operation in the settlement ledger, so nothing is paid twice: anything dispatched is judged from Shopify's evidence by the recovery cron.`,
              ]
            : [
                `The auto-approve run threw while EVALUATING submission ${candidate.submissionId} of ${label}, before any payout was attempted.`,
                `NO MONEY MOVED. It is looked at again next run.`,
              ]
          )
            .concat(`Mode: ${caps.mode}`, `Error: ${describeError(error)}`)
            .join("\n")
        );
      }
    }
  }
  report.admitted = caps.mode === "armed" ? ctx.runAdmissions : Math.min(ctx.prospective, options.cap);
  if (caps.mode !== "armed" && ctx.prospective > options.cap) report.capped = true;
  return report;
}

type Context = {
  budget: Budget;
  caps: Capabilities;
  options: AutoApproveOptions;
  coverage: Map<number, LineCoverage>;
  facts: Map<string, StoredParcelFacts>;
  statuses: Record<string, string | undefined>;
  observed: Map<string, Observed>;
  view: AdmissionView;
  report: AutoApproveReport;
  /** Armed: admissions committed under this run — from the commits' own count (the admission records). */
  runAdmissions: number;
  /** Dry: submissions prepare would admit, in candidate order. */
  prospective: number;
};

type CandidateHold = { registrationId: string | null; hold: Hold | { kind: "settlement-hold"; reason: string } };

async function decideCandidate(candidate: SettlementCandidate, ctx: Context, now: Date, step: { enteredCommit: boolean }): Promise<void> {
  const label = candidate.orderNumber ?? candidate.orderId;
  const holds: CandidateHold[] = [];
  const eligible: number[] = [];
  const decision: SubmissionDecision = {
    order: label,
    submission: candidate.submissionId,
    evidence: { kind: "complete" },
    gate: [],
    prepare: { kind: "not-evaluated" },
    capReached: false,
    commitDependent: [],
  };
  const missing: MissingEvidence[] = [];

  // One verdict per parcel the submission's uncovered lines travel in.
  const byParcel = new Map<string | null, GateLine[]>();
  for (const line of candidate.lines) {
    const c = ctx.coverage.get(line.productsorderId);
    const key = line.registrationId;
    byParcel.set(key, [
      ...(byParcel.get(key) ?? []),
      {
        id: String(line.productsorderId),
        shopify_return_id: line.shopifyReturnId,
        receipt: key && c?.registrationId === key ? c.outcome : null,
        approvedReserved: line.approvedReserved,
      },
    ]);
    if (!line.approvedReserved && line.shopifyReturnId && ctx.statuses[line.shopifyReturnId] === undefined) {
      missing.push({ source: "shopify", returnId: line.shopifyReturnId });
    }
  }
  // F1: the facts each approved parcel was decided from — the commit
  // re-checks them under the registration lock.
  const authority: Array<{ registrationId: string; factVersion: number }> = [];
  let projected = false;
  for (const [registrationId, lines] of Array.from(byParcel)) {
    if (registrationId) {
      const outcome = ctx.observed.get(registrationId);
      if (!outcome) throw new Error(`auto-approve: parcel ${registrationId} has no observation outcome this run`);
      if (outcome.kind === "projected") projected = true;
      const blocked = observationHold(outcome);
      if (blocked) {
        missing.push({ source: "amphora", registrationId, reason: evidenceGap(outcome) });
        holds.push({ registrationId, hold: blocked });
        decision.gate.push({ registrationId, verdict: blocked.kind, reason: blocked.reason });
        continue;
      }
    }
    const facts = registrationId ? ctx.facts.get(registrationId) ?? null : null;
    const verdict = decideAutoApprove({ lines, facts, shopifyReturnStatus: ctx.statuses, now, graceDays: ctx.options.graceDays });
    if (verdict.settle) {
      eligible.push(...verdict.lines.map((l) => Number(l.id)));
      if (registrationId && facts) authority.push({ registrationId, factVersion: facts.factVersion });
      decision.gate.push({ registrationId, verdict: "settle", reason: null });
    } else {
      holds.push({ registrationId, hold: verdict.hold });
      decision.gate.push({ registrationId, verdict: verdict.hold.kind, reason: verdict.hold.reason });
    }
  }
  if (missing.length > 0) decision.evidence = { kind: "incomplete", missing };

  if (eligible.length > 0) {
    const prepared = await ctx.caps.read.prepare(candidate.submissionId, eligible, ctx.view, ctx.budget);
    decision.prepare = prepareVerdict(prepared);
    if (prepared.kind === "refused") {
      holds.push({ registrationId: null, hold: refusalHold(prepared.refusal, ctx) });
    } else if (ctx.caps.mode !== "armed") {
      // Dry: what armed would commit, and what only the commit decides.
      const dependent: CommitDependence[] = [];
      if (projected) dependent.push("observation-write");
      if (prepared.kind === "ready" && authority.length > 0) dependent.push("observation-version");
      dependent.push("submission-fence");
      if (prepared.kind === "ready") {
        dependent.push("receipt-under-lock", "run-cap");
        decision.capReached = ctx.prospective >= ctx.options.cap;
        ctx.prospective += 1;
        console.log(`[auto-approve] WOULD admit ${label} / submission ${candidate.submissionId}: rows ${prepared.admitted.join(", ")}`);
      }
      decision.commitDependent = dependent;
    } else {
      step.enteredCommit = true;
      const committed = await ctx.caps.settle.commit(prepared, {
        admissionId: randomUUID(),
        runId: ctx.report.runId,
        runCap: ctx.options.cap,
        authority,
      });
      if (committed.kind === "admitted") {
        // D2-A: counted from the commit (the admission records), BEFORE any dispatch.
        ctx.runAdmissions = committed.runAdmissions;
        decision.commit = { kind: "admitted", admissionId: committed.admissionId, operationIds: committed.operationIds, readBack: committed.readBack };
        ctx.report.decisions.push(decision);
        await ctx.caps.settle.recordCheck(candidate, holds.map(recorded));
        await ctx.caps.settle.startReleases(committed);
        const settled = await ctx.caps.settle.execute(candidate.submissionId, committed.admitted, ctx.budget);
        for (const line of settled.lines) {
          if (line.status !== "paid") ctx.report.unfinished.push({ order: label, row: line.productsorderId, status: line.status });
          console.log(`[auto-approve] ${label} / row ${line.productsorderId}: ${line.status}`);
        }
        reportHolds(ctx, label, candidate, holds);
        return;
      }
      if (committed.kind === "refused") {
        if (committed.runAdmissions !== null) ctx.runAdmissions = committed.runAdmissions;
        decision.commit = { kind: "refused", refusal: committed.refusal, reason: renderRefusal(committed.refusal) };
        if (committed.refusal.kind === "cap-reached") {
          decision.capReached = true;
          ctx.report.capped = true;
        }
        holds.push({ registrationId: null, hold: refusalHold(committed.refusal, ctx) });
      } else {
        decision.commit = { kind: "not-committed", admissionId: committed.admissionId, error: committed.error };
        ctx.report.decisions.push(decision);
        throw new Error(`admission ${committed.admissionId} did not commit (read back: no record): ${committed.error}`);
      }
    }
  }

  ctx.report.decisions.push(decision);
  reportHolds(ctx, label, candidate, holds);
  if (ctx.caps.mode === "armed") await ctx.caps.settle.recordCheck(candidate, holds.map(recorded));
}

function reportHolds(ctx: Context, label: string, candidate: SettlementCandidate, holds: readonly CandidateHold[]) {
  for (const h of holds) {
    ctx.report.held.push({ order: label, submission: candidate.submissionId, reason: h.hold.reason, kind: h.hold.kind });
  }
}

function refusalHold(refusal: AdmissionRefusal, ctx: Context): CandidateHold["hold"] {
  if (refusal.kind === "budget-exhausted") ctx.report.budgetExhausted = true;
  return admissionHold(refusal, `held:${renderRefusal(refusal)}`);
}

function prepareVerdict(p: Prepared): SubmissionDecision["prepare"] {
  switch (p.kind) {
    case "refused":
      return { kind: "refused", refusal: p.refusal, reason: renderRefusal(p.refusal) };
    case "short":
      return { kind: "short", short: p.short };
    case "ready":
      return {
        kind: "ready",
        operations: p.ops.map((o) => ({ kind: o.kind, amountCents: o.amount_cents, currency: o.currency, members: o.members })),
      };
  }
}

function recorded({ registrationId, hold }: CandidateHold): RecordedHold {
  if (hold.kind !== "investigate") return { registrationId, kind: hold.kind };
  return {
    registrationId,
    kind: hold.kind,
    investigate: { cause: hold.cause, reason: hold.reason, blockedSince: hold.blockedSince, about: hold.about },
  };
}

function evidenceGap(o: Observed): Extract<MissingEvidence, { source: "amphora" }>["reason"] {
  switch (o.kind) {
    case "unreadable":
      return "unreadable";
    case "absent":
      return "absent";
    case "not-refreshable":
      return "not-refreshable";
    default:
      return "observation-refused";
  }
}

/**
 * F2: what this run's observation of a parcel means for paying from its
 * facts — exhaustive. Only `refreshed` (armed) or `projected` (dry: the same
 * read, not written) authorizes:
 *   - absent: Amphora has no record under the stored id → investigation
 *     `no_registration_record` (immediate);
 *   - not-refreshable, no Amphora id stored → investigation `no_amphora_link`;
 *   - not-refreshable because the parcel left `live` or vanished since the
 *     candidates were read, and every refused write (a newer read, a member
 *     joined, the number claim lost, unreadable, the budget) → a wait: the
 *     parcel is observed again next run.
 */
export function observationHold(o: Observed): Hold | null {
  switch (o.kind) {
    case "refreshed":
    case "projected":
      return null;
    case "absent":
      return {
        kind: "investigate",
        cause: "no_registration_record",
        reason: `observation:absent:${o.amphoraReturnId}`,
        blockedSince: null,
        about: "parcel",
      };
    case "not-refreshable":
      switch (o.reason) {
        case "no-amphora-id":
          return { kind: "investigate", cause: "no_amphora_link", reason: "observation:no-amphora-link", blockedSince: null, about: "parcel" };
        case "missing":
        case "not-live":
          return { kind: "wait", wait: "observation-refused", reason: `receipt:observation-refused:${o.reason}` };
        default:
          return unreachable(o.reason);
      }
    case "stale-observation":
    case "number-claim-lost":
    case MEMBERSHIP_CHANGED:
    case "unreadable":
      console.warn(`[auto-approve] parcel ${o.registrationId}: observation refused (${o.kind}) — a wait, observed again next run`);
      return { kind: "wait", wait: "observation-refused", reason: "receipt:observation-refused" };
    default:
      return unreachable(o);
  }
}

function unreachable(x: never): never {
  throw new Error(`auto-approve: unhandled observation ${JSON.stringify(x)}`);
}
