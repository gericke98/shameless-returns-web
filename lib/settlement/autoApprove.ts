import { randomUUID } from "node:crypto";
import type { Budget } from "@/lib/budget";
import { admissionHold, decideAutoApprove, type GateLine, type Hold } from "@/lib/autoApproveGate";
import { MEMBERSHIP_CHANGED } from "@/lib/parcels/locks";
import { observe, type Observation, type RefreshOutcome } from "@/lib/parcels/refresh";
import { projectStoredFacts, type CoverageOverlay, type LineCoverage, type StoredParcelFacts } from "@/lib/parcels/receipt";
import { renderLineStatus } from "./settle";
import { describeError } from "@/lib/describeError";
import {
  healthAlert,
  readStatuses,
  registrationReadHealth,
  shopifyStatusHealth,
  type HealthAlert,
  type RegistrationReadHealth,
  type ShopifyStatusHealth,
  utcDay,
} from "@/lib/evidenceHealth";
import type { StockFailure } from "@/lib/stockCoverage";
import type { LineStatus } from "./types";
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

/**
 * One piece of evidence a decision lacks (D9-A), by source and stable id, and
 * the evidence call that tried to obtain it (`callId`, the journal's). A
 * PROVEN fact (an `exchange_of` cycle, a return that answered CLOSED) is a
 * decision, never a gap.
 */
export type MissingEvidence =
  | { source: "amphora"; registrationId: string; reason: "unreadable" | "absent" | "not-refreshable" | "observation-refused"; callId: string }
  | { source: "shopify"; returnId: string; callId: string }
  /** Admission's own reads (prepare): a Shopify return, the paying order, the payment root, Amphora's stock, the budget. */
  | { source: "shopify-return"; subject: string; callId: string }
  | { source: "shopify-paying-order"; orderId: string; callId: string }
  | { source: "db-payment-root"; callId: string }
  | { source: "amphora-stock"; failure: StockFailure; callId: string }
  | { source: "budget"; callId: string };

/** Which source an evidence call reads. */
export type EvidenceSource = "amphora-registrations" | "shopify-return-statuses" | "admission-prepare";

/**
 * D9-A: every evidence call of the run, with an id minted when it STARTS and
 * recorded when it ends (answered or threw) — so a decision names the call its
 * evidence came from, and a serialized report still correlates (ids, never
 * object identity). How a call ended (`outcome`) is kept apart from whether
 * it obtained its evidence (`evidence`).
 */
export type EvidenceCall = {
  callId: string;
  source: EvidenceSource;
  /** The stable ids it asked about (registrations, return gids, the submission). */
  subjects: string[];
  startedAt: string;
  endedAt: string;
  outcome: "answered" | "threw";
  evidence: "complete" | "incomplete";
};

/** The facts a decision reads, before (stored) and after (fresh) this run's observation. */
export type FactsSummary = {
  factVersion: number;
  status: string | null;
  statusException: string | null;
  receivedAt: string | null;
  disputed: string | null;
  locator: string | null;
};

/** R2-9 / R2-3: one parcel's stored facts against this run's fresh read. */
export type ParcelObservation = {
  registrationId: string;
  callId: string;
  outcome: Observed["kind"];
  stored: FactsSummary | null;
  /** Armed: the facts read back after the write; dry: the projection of the same write. Null when nothing was observed. */
  fresh: FactsSummary | null;
  changed: Array<keyof FactsSummary>;
};

export type SubmissionDecision = {
  order: string;
  submission: string;
  /** D9-A correlation: the evidence call of this decision's admission prepare (null: not prepared). */
  prepareCallId: string | null;
  evidence: { kind: "complete" } | { kind: "incomplete"; missing: MissingEvidence[] };
  /** One verdict per parcel the uncovered lines travel in. */
  gate: Array<{ registrationId: string | null; verdict: "settle" | Hold["kind"]; reason: string | null }>;
  prepare:
    | { kind: "not-evaluated" }
    /** `id`: the operation id prepare chose — the id the commit writes (correlation: commit.operationIds). */
    | { kind: "ready"; operations: Array<{ id: string; kind: string; amountCents: number; currency: string; members: number[] }> }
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
    /** R1-A2: no record visible after a lost answer — it may still commit; its slot stays spent. */
    | { kind: "commit-unknown"; admissionId: string; slot: number; error: string };
};

export type AutoApproveReport = {
  mode: Capabilities["mode"];
  runId: string;
  scanned: number;
  /** Armed: submissions admitted under this run (the admission records). Dry: would be admitted, within the cap. */
  admitted: number;
  held: Array<{ order: string; submission: string; reason: string; kind: Hold["kind"] | "settlement-hold" }>;
  /** Admitted, not yet paid: in flight, goods pending, or unresolved (the ledger owns them). */
  unfinished: Array<{ order: string; row: number; status: LineStatus }>;
  capped: boolean;
  budgetExhausted: boolean;
  dry: boolean;
  decisions: SubmissionDecision[];
  /** D8-A / R2-8: each source's completeness this run. */
  evidence: { amphora: RegistrationReadHealth; shopify: ShopifyStatusHealth };
  /** D9-A: every evidence call, by its id. */
  evidenceCalls: EvidenceCall[];
  /** R2-3: stored vs fresh facts, per parcel. */
  observations: ParcelObservation[];
  /** D8-A: the candidates whose evaluation threw (one aggregated alert per run). */
  threw: Array<{ order: string; submission: string; enteredCommit: boolean; error: string }>;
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
    evidence: {
      amphora: registrationReadHealth([]),
      shopify: shopifyStatusHealth([], { kind: "answered", statuses: {} }),
    },
    evidenceCalls: [],
    observations: [],
    threw: [],
  };
  const journal = new Journal(report.evidenceCalls, now);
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
  let amphoraCallId = "";
  const storedBefore = registrations.length > 0 ? await caps.read.storedFacts(registrations) : new Map<string, StoredParcelFacts>();
  if (registrations.length > 0) {
    const { callId, value: evidence } = await journal.call(
      "amphora-registrations",
      registrations,
      () => caps.read.fetchEvidence(registrations, budget),
      (ev) => ev.every((e) => e.kind === "read" || e.kind === "absent" || e.kind === "not-refreshable")
    );
    amphoraCallId = callId;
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
    if (caps.mode === "armed") await caps.settle.startParcelEffects(refreshed, budget);
  }
  // R2-8 / D8-A: the reads' completeness, typed. Every read failing at the
  // PROVIDER refuses the run (paid cannot be told from unpaid); a spent budget
  // is not the provider's fault — the run decides nothing more and says so.
  report.evidence.amphora = registrationReadHealth(Array.from(observed.values()));
  if (report.evidence.amphora.status === "unreadable") {
    const first = Array.from(observed.values()).find((o) => o.kind === "unreadable") as Extract<Observed, { kind: "unreadable" }> | undefined;
    throw new AmphoraUnreachable(first?.error ?? "unreadable");
  }

  const allLines = candidates.flatMap((c) => c.lines.map((l) => l.productsorderId));
  const overlay: CoverageOverlay = projections.map((p) => ({
    registrationId: p.registrationId,
    receivedItems: p.receivedItems,
    countState: p.countState,
    status: p.status,
  }));
  const view: AdmissionView =
    caps.mode === "armed" ? STORED_VIEW : { coverage: (pos) => caps.read.projectedCoverage(pos, overlay) };
  const coverage = new Map((await view.coverage(allLines)).map((c) => [c.productsorderId, c]));
  const facts = caps.mode === "armed" ? await caps.read.storedFacts(registrations) : new Map(storedBefore);
  for (const p of projections) {
    const stored = facts.get(p.registrationId);
    if (stored) facts.set(p.registrationId, projectStoredFacts(stored, p));
  }
  report.observations = registrations.map((id) => parcelObservation(id, amphoraCallId, observed.get(id), storedBefore.get(id) ?? null, facts.get(id) ?? null));

  // The Shopify returns of every line that needs one, paginated under the
  // Budget. A spent budget decides nothing (a wait); a failed read refuses
  // the run — without it paid cannot be told from unpaid. A gid absent from
  // the answer is unreadable for THAT line (an investigation).
  const returnIds = Array.from(
    new Set(candidates.flatMap((c) => c.lines.filter((l) => !l.approvedReserved && l.shopifyReturnId).map((l) => l.shopifyReturnId!)))
  );
  const { callId: shopifyCallId, value: statusRead } = await journal.call(
    "shopify-return-statuses",
    returnIds,
    () => readStatuses(caps.read.returnStatuses, returnIds, budget),
    (r) => r.kind === "answered"
  );
  report.evidence.shopify = shopifyStatusHealth(returnIds, statusRead);
  if (statusRead.kind === "budget-exhausted") {
    report.budgetExhausted = true;
    await reportHealth(caps, report, now());
    return report;
  }
  if (statusRead.kind === "unreadable") throw new ShopifyUnreachable(statusRead.detail);
  const statuses = statusRead.statuses;

  const ctx: Context = {
    budget, caps, options, coverage, facts, statuses, observed, view, report, journal, amphoraCallId, shopifyCallId,
    runAdmissions: 0, slotsSpent: 0, prospective: 0,
  };
  for (const candidate of candidates) {
    // R1-A2: capacity is the run's slots — spent by every committed admission
    // AND every commit whose outcome is unknown (it may still commit).
    if (caps.mode === "armed" && (ctx.slotsSpent >= options.cap || report.capped)) {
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
      // Say only what is true: a throw before the commit moved nothing. D8-A:
      // collected, and alerted ONCE for the run (below), not one alert each.
      const label = candidate.orderNumber ?? candidate.orderId;
      console.error(`[auto-approve] ${label} / submission ${candidate.submissionId} failed:`, describeError(error));
      report.held.push({ order: label, submission: candidate.submissionId, reason: "threw", kind: "wait" });
      report.threw.push({ order: label, submission: candidate.submissionId, enteredCommit: step.enteredCommit, error: describeError(error) });
    }
  }
  report.admitted = caps.mode === "armed" ? ctx.runAdmissions : Math.min(ctx.prospective, options.cap);
  if (caps.mode !== "armed" && ctx.prospective > options.cap) report.capped = true;
  await reportHealth(caps, report, now());
  return report;
}

/**
 * D8-A: the run's aggregate health, durably — each incomplete source once per
 * UTC day, and every candidate that threw in ONE alert for the run. A manual
 * dry run holds no alert capability: it reports, and sends nothing.
 */
async function reportHealth(caps: Capabilities, report: AutoApproveReport, now: Date): Promise<void> {
  if (caps.mode === "manual-dry") return;
  const alerts: HealthAlert[] = [healthAlert("auto-approve", report.evidence.amphora, utcDay(now)), healthAlert("auto-approve", report.evidence.shopify, utcDay(now))].filter(
    (a): a is HealthAlert => a !== null
  );
  if (report.threw.length > 0) alerts.push(threwAlert(report));
  if (alerts.length > 0) await caps.alert.enqueue(alerts);
}

export function threwAlert(report: Pick<AutoApproveReport, "runId" | "mode" | "threw">): HealthAlert {
  const moved = report.threw.filter((t) => t.enteredCommit);
  return {
    dedupeKey: `auto-approve-threw:${report.runId}`,
    subject: moved.length
      ? `[returns] AUTO-APPROVE FAILED — ${report.threw.length} submission(s), ${moved.length} after admission`
      : `[returns] AUTO-APPROVE HELD — ${report.threw.length} submission(s) failed before any payout`,
    body: [
      `The auto-approve run ${report.runId} (${report.mode}) threw on ${report.threw.length} submission(s).`,
      moved.length
        ? `Every effect is an operation in the settlement ledger, so nothing is paid twice: anything dispatched is judged from Shopify's evidence by the recovery cron.`
        : `NO MONEY MOVED: every one failed while being EVALUATED. They are looked at again next run.`,
      ``,
      ...report.threw.map((t) => `${t.order} / submission ${t.submission}: ${t.enteredCommit ? "after admission" : "before any payout"} — ${t.error}`),
    ].join("\n"),
  };
}

const summary = (f: StoredParcelFacts | null): FactsSummary | null =>
  f
    ? {
        factVersion: f.factVersion,
        status: f.status,
        statusException: f.statusException,
        receivedAt: f.receivedAt ? f.receivedAt.toISOString() : null,
        disputed: f.disputed,
        locator: f.locator,
      }
    : null;

function parcelObservation(
  registrationId: string,
  callId: string,
  outcome: Observed | undefined,
  before: StoredParcelFacts | null,
  after: StoredParcelFacts | null
): ParcelObservation {
  if (!outcome) throw new Error(`auto-approve: parcel ${registrationId} has no observation outcome this run`);
  const stored = summary(before);
  const fresh = outcome.kind === "refreshed" || outcome.kind === "projected" ? summary(after) : null;
  const changed = stored && fresh ? (Object.keys(stored) as Array<keyof FactsSummary>).filter((k) => stored[k] !== fresh[k]) : [];
  return { registrationId, callId, outcome: outcome.kind, stored, fresh, changed };
}

/** The run's evidence journal: an id minted when a call starts, its end recorded whatever happens. */
class Journal {
  constructor(private readonly calls: EvidenceCall[], private readonly now: () => Date) {}

  async call<T>(source: EvidenceSource, subjects: readonly string[], fn: () => Promise<T>, complete: (value: T) => boolean): Promise<{ callId: string; value: T }> {
    const callId = randomUUID();
    const startedAt = this.now().toISOString();
    try {
      const value = await fn();
      this.calls.push({ callId, source, subjects: [...subjects], startedAt, endedAt: this.now().toISOString(), outcome: "answered", evidence: complete(value) ? "complete" : "incomplete" });
      return { callId, value };
    } catch (error) {
      this.calls.push({ callId, source, subjects: [...subjects], startedAt, endedAt: this.now().toISOString(), outcome: "threw", evidence: "incomplete" });
      throw error;
    }
  }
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
  /**
   * Armed, R1-A2: the run's slots spent — every committed admission and every
   * commit whose outcome is unknown. A slot is never given to a second
   * admission, so an in-flight commit can never be overtaken past the cap.
   */
  slotsSpent: number;
  /** Dry: submissions prepare would admit, in candidate order. */
  prospective: number;
  journal: Journal;
  amphoraCallId: string;
  shopifyCallId: string;
};

type CandidateHold = { registrationId: string | null; hold: Hold | { kind: "settlement-hold"; reason: string } };

async function decideCandidate(candidate: SettlementCandidate, ctx: Context, now: Date, step: { enteredCommit: boolean }): Promise<void> {
  const label = candidate.orderNumber ?? candidate.orderId;
  const holds: CandidateHold[] = [];
  const eligible: number[] = [];
  const decision: SubmissionDecision = {
    order: label,
    submission: candidate.submissionId,
    prepareCallId: null,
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
      missing.push({ source: "shopify", returnId: line.shopifyReturnId, callId: ctx.shopifyCallId });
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
        missing.push({ source: "amphora", registrationId, reason: evidenceGap(outcome), callId: ctx.amphoraCallId });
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
  if (eligible.length > 0) {
    const { callId, value: prepared } = await ctx.journal.call(
      "admission-prepare",
      [candidate.submissionId],
      () => ctx.caps.read.prepare(candidate.submissionId, eligible, ctx.view, ctx.budget),
      (p) => p.kind !== "refused" || prepareGaps(p.refusal, "").length === 0
    );
    decision.prepareCallId = callId;
    decision.prepare = prepareVerdict(prepared);
    if (prepared.kind === "refused") missing.push(...prepareGaps(prepared.refusal, callId));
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
      if (missing.length > 0) decision.evidence = { kind: "incomplete", missing };
      step.enteredCommit = true;
      const slot = { index: ctx.slotsSpent + 1, cap: ctx.options.cap };
      const committed = await ctx.caps.settle.commit(prepared, {
        admissionId: randomUUID(),
        runId: ctx.report.runId,
        slot,
        authority,
      });
      if (committed.kind === "admitted") {
        // D2-A: counted from the commit (the admission records), BEFORE any dispatch.
        ctx.runAdmissions = committed.runAdmissions;
        ctx.slotsSpent = slot.index;
        decision.commit = { kind: "admitted", admissionId: committed.admissionId, operationIds: committed.operationIds, readBack: committed.readBack };
        ctx.report.decisions.push(decision);
        await ctx.caps.settle.recordCheck(candidate, holds.map(recorded));
        await ctx.caps.settle.startReleases(committed);
        const settled = await ctx.caps.settle.execute(candidate.submissionId, committed.admitted, ctx.budget);
        for (const line of settled.lines) {
          if (line.status.kind !== "paid") ctx.report.unfinished.push({ order: label, row: line.productsorderId, status: line.status });
          console.log(`[auto-approve] ${label} / row ${line.productsorderId}: ${renderLineStatus(line.status)}`);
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
        // R1-A2: the slot stays spent before anything else happens — an
        // invisible record is not proof the commit failed.
        ctx.slotsSpent = slot.index;
        decision.commit = { kind: "commit-unknown", admissionId: committed.admissionId, slot: slot.index, error: committed.error };
        ctx.report.decisions.push(decision);
        throw new Error(`admission ${committed.admissionId}: outcome unknown (no record visible yet; slot ${slot.index} stays spent): ${committed.error}`);
      }
    }
  }

  if (missing.length > 0) decision.evidence = { kind: "incomplete", missing };
  ctx.report.decisions.push(decision);
  reportHolds(ctx, label, candidate, holds);
  if (ctx.caps.mode === "armed") await ctx.caps.settle.recordCheck(candidate, holds.map(recorded));
}

/**
 * D9-A: the evidence a refused prepare did not obtain, by source — from the
 * refusal's typed fields, never its text. A PROVEN-invalid payment root is a
 * decision (complete evidence), not a gap.
 */
export function prepareGaps(refusal: AdmissionRefusal, callId: string): MissingEvidence[] {
  switch (refusal.kind) {
    case "shopify-unreadable":
      return refusal.read.kind === "paying-order"
        ? [{ source: "shopify-paying-order", orderId: refusal.read.orderId, callId }]
        : [{ source: "shopify-return", subject: refusal.read.kind === "return" ? refusal.read.returnId : refusal.read.kind, callId }];
    case "root-unresolvable":
      return refusal.root.kind === "unreadable" ? [{ source: "db-payment-root", callId }] : [];
    case "stock-unreadable":
      return [{ source: "amphora-stock", failure: refusal.failure, callId }];
    case "budget-exhausted":
      return [{ source: "budget", callId }];
    default:
      return [];
  }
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
        operations: p.ops.map((o) => ({ id: o.id, kind: o.kind, amountCents: o.amount_cents, currency: o.currency, members: o.members })),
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
    case "contested":
      // R1-A4: nothing was written from a read that may be another record's.
      // The gate decides from the stored facts, whose receipt coverage is
      // `identity_contested` — the same verdict a dry projection reaches.
      return null;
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
