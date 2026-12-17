// F4 cutover M2 / D3-A: what each auto-approve mode is ALLOWED to call, as
// types. The run (lib/settlement/autoApprove.ts) receives one of these and
// can only reach what its mode carries — a manual dry run holds no alert and
// no write function at all, so neither a code path nor an exception path can
// send, enqueue, investigate, start a workflow, write a stock hold or persist
// an observation.
//
//   manual-dry  (`?dry=1`)          READ: candidates, Amphora evidence, stored
//                                   facts and coverage (stored or projected),
//                                   Shopify statuses, admission PREPARE.
//   unarmed     (schedule, not armed) READ + operational ALERTS: a broken
//                                   candidate or a refused run is heard; the
//                                   report shows live provider health.
//   armed       (AUTO_APPROVE_ENABLED) READ + ALERTS + SETTLE: persist the
//                                   observation, start its parcel effects,
//                                   commit admissions (guarded), start their
//                                   releases, run their operations, stamp the
//                                   check and open investigations.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { writeDb } from "@/db/drizzle";
import { getReturnStatusesByIds } from "@/db/queries";
import type { Budget } from "@/lib/budget";
import { startParcelEffects } from "@/lib/lifecycle/dispatch";
import { fetchEvidence, persistObservation, type Evidence, type Observation, type RefreshOutcome } from "@/lib/parcels/refresh";
import {
  investigationStatement,
  projectedCoverage,
  receiptCoverage,
  storedFactsByIds,
  type CoverageOverlay,
  type InvestigationCause,
  type InvestigationSubject,
  type LineCoverage,
  type StoredParcelFacts,
} from "@/lib/parcels/receipt";
import type { SystemTarget, VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";
import {
  commitAdmission,
  prepareAdmission,
  startReleases,
  type AdmissionView,
  type CommitIdentity,
  type Committed,
  type Prepared,
} from "./admission";
import { settlementCandidates, type SettlementCandidate } from "./ledger";
import { executeAdmission, type SettleReport } from "./settle";

export type AutoApproveMode = "manual-dry" | "unarmed" | "armed";

/** Every mode: reads only. */
export type ReadCapabilities = {
  candidates(): Promise<SettlementCandidate[]>;
  fetchEvidence(registrationIds: readonly string[], budget: Budget): Promise<Evidence[]>;
  storedFacts(registrationIds: readonly string[]): Promise<Map<string, StoredParcelFacts>>;
  coverage(pos: readonly number[]): Promise<LineCoverage[]>;
  projectedCoverage(pos: readonly number[], overlay: CoverageOverlay): Promise<LineCoverage[]>;
  returnStatuses(returnIds: readonly string[], budget: Budget): Promise<Record<string, string | undefined>>;
  prepare(submissionId: string, lines: readonly number[], view: AdmissionView, budget: Budget): Promise<Prepared>;
};

/** unarmed and armed: operational alerts only. */
export type AlertCapabilities = {
  /** D9: a refused run is never silent — one durable alert per UTC day. */
  alertRefused(now: Date, cause: "Shopify" | "Amphora" | "configuration", detail: string): Promise<void>;
  /** D8-A: the run's aggregate health (incomplete sources, the candidates that threw), durably, each under its own dedupe key. */
  enqueue(alerts: ReadonlyArray<{ dedupeKey: string; subject: string; body: string }>): Promise<void>;
};

/** A hold the run records (an investigation when `investigate`). */
export type RecordedHold = { registrationId: string | null; kind: string; investigate?: { cause: InvestigationCause; reason: string; blockedSince: Date | null; about: "parcel" | "submission" } };

/** armed only: every write and every dispatch. */
export type SettleCapabilities = {
  persistObservation(observation: Observation): Promise<RefreshOutcome>;
  /** R1-A10: within the run's one budget (a start it does not reach is recovery's). */
  startParcelEffects(refreshed: ReadonlyArray<{ orderId: string; effects: readonly string[] }>, budget: Budget): Promise<unknown>;
  commit(prepared: Extract<Prepared, { kind: "ready" | "short" }>, identity: CommitIdentity): Promise<Committed>;
  startReleases(committed: Extract<Committed, { kind: "admitted" }>): Promise<void>;
  execute(submissionId: string, admitted: readonly number[], budget: Budget): Promise<SettleReport>;
  recordCheck(candidate: SettlementCandidate, holds: readonly RecordedHold[]): Promise<void>;
};

export type Capabilities =
  | { mode: "manual-dry"; read: ReadCapabilities }
  | { mode: "unarmed"; read: ReadCapabilities; alert: AlertCapabilities }
  | { mode: "armed"; read: ReadCapabilities; alert: AlertCapabilities; settle: SettleCapabilities };

export function readCapabilities(): ReadCapabilities {
  return {
    candidates: settlementCandidates,
    fetchEvidence,
    storedFacts: storedFactsByIds,
    coverage: receiptCoverage,
    projectedCoverage,
    returnStatuses: (ids, budget) => getReturnStatusesByIds([...ids], budget),
    prepare: (submissionId, lines, view, budget) => prepareAdmission(submissionId, lines, view, budget),
  };
}

export function alertCapabilities(): AlertCapabilities {
  return {
    enqueue: async (alerts) => {
      const { failed } = await enqueueOpsAlerts([...alerts]);
      if (failed > 0) console.error(`[auto-approve] ${failed} health alert(s) could not be queued`);
    },
    alertRefused: async (now, cause, detail) => {
      const day = now.toISOString().slice(0, 10);
      const what = cause === "configuration" ? "its configuration is invalid" : `${cause} unreadable`;
      await enqueueOpsAlerts([
        {
          dedupeKey: `auto-approve-refused:${day}`,
          subject: `[returns] AUTO-APPROVE REFUSED ITS RUN — ${what} (${day} UTC)`,
          body: [
            cause === "configuration"
              ? `The auto-approve run refused to start: a setting is invalid, and it never guesses one.`
              : `The auto-approve run could not read ${cause}, so it refused to settle anything:\nwithout that read, paid cannot be told from unpaid.`,
            ``,
            `First refusal today: ${now.toISOString()}`,
            `Detail: ${detail}`,
            ``,
            `Nothing was paid or stamped. The next run reads again; this alert is sent once per UTC day.`,
          ].join("\n"),
        },
      ]);
    },
  };
}

/** The settle capability: needs the cron's write capability and its order mint (rule 4). */
export function settleCapabilities(job: SystemTarget, mintOrder: (orderId: string) => VerifiedOrderId): SettleCapabilities {
  return {
    persistObservation: (observation) => persistObservation(job, observation),
    startParcelEffects: (refreshed, budget) => startParcelEffects(mintOrder, refreshed, budget),
    commit: (prepared, identity) => commitAdmission(job, prepared, identity),
    startReleases: (committed) => startReleases(mintOrder, committed),
    execute: (submissionId, admitted, budget) => executeAdmission(job, submissionId, admitted, { budget }),
    recordCheck: (candidate, holds) => recordCheck(job, candidate, holds),
  };
}

export function capabilitiesFor(
  mode: AutoApproveMode,
  armedWith: () => { job: SystemTarget; mintOrder: (orderId: string) => VerifiedOrderId }
): Capabilities {
  switch (mode) {
    case "manual-dry":
      return { mode, read: readCapabilities() };
    case "unarmed":
      return { mode, read: readCapabilities(), alert: alertCapabilities() };
    case "armed": {
      const { job, mintOrder } = armedWith();
      return { mode, read: readCapabilities(), alert: alertCapabilities(), settle: settleCapabilities(job, mintOrder) };
    }
  }
}

/**
 * The run looked at this submission: stamp `last_settle_check_at` (rotation)
 * and open/update an investigation for every hold a person must resolve
 * (R3-6; `blocked_since` set once) — one statement, so a stamped candidate
 * can never have skipped its record. Subjects are stable ids, by what the
 * cause is about: the parcel (`reg:<id>`), the submission in the parcel
 * (`reg:<id>:sub:<id>`), or the submission alone (`sub:<id>`).
 */
async function recordCheck(job: SystemTarget, candidate: SettlementCandidate, holds: readonly RecordedHold[]): Promise<void> {
  const investigations = holds.flatMap(({ registrationId, investigate }) => {
    if (!investigate) return [];
    const subject: InvestigationSubject = registrationId
      ? { orderId: candidate.orderId, registrationId, submissionId: investigate.about === "submission" ? candidate.submissionId : null }
      : { orderId: candidate.orderId, registrationId: null, submissionId: candidate.submissionId };
    return [investigationStatement(subject, investigate.cause, investigate.reason, investigate.blockedSince)];
  });
  await writeDb(job).transact([
    sql`UPDATE return_submissions SET last_settle_check_at = now() WHERE id = ${candidate.submissionId}`,
    ...investigations,
  ]);
}
