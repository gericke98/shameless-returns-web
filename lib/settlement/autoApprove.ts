import { sql } from "drizzle-orm";
import { writeDb } from "@/db/drizzle";
import { getReturnStatusesByIds } from "@/db/queries";
import { BudgetExhausted, type Budget } from "@/lib/budget";
import { admissionHold, decideAutoApprove, type GateLine, type Hold } from "@/lib/autoApproveGate";
import { startParcelEffects } from "@/lib/lifecycle/dispatch";
import { investigationStatement, receiptCoverage, storedFactsByIds, type InvestigationSubject } from "@/lib/parcels/receipt";
import { MEMBERSHIP_CHANGED } from "@/lib/parcels/locks";
import { refreshRegistrations, type RefreshOutcome } from "@/lib/parcels/refresh";
import type { SystemTarget, VerifiedOrderId } from "@/lib/server/identity";
import { describeError } from "@/lib/describeError";
import { alertOps } from "@/lib/server/opsAlert";
import { settlementCandidates, type ObservationAuthority, type SettlementCandidate } from "./ledger";
import { settleSubmission } from "./settle";

/**
 * F4-3 §8 (R2-2, R2-5, R2-9): the auto-approve run, per SUBMISSION.
 *
 * Unit: an accepted submission with an uncovered admissible obligation
 * (`settlementCandidates`); existing operations are recovery's. Rotation:
 * least recently checked first, and every candidate this run looks at gets
 * `last_settle_check_at` stamped — in the SAME statement as any investigation
 * its holds open — so a held submission never starves the ones behind it.
 * Cap: submissions NEWLY ADMITTED this run. One Budget, from the handler's
 * first line, through the observation, the Shopify status reads (paginated),
 * admission (Shopify + stock reads) and every operation dispatch.
 *
 * Dry (`dry`): reads Amphora nowhere, writes nothing, admits nothing.
 */
export type AutoApproveReport = {
  scanned: number;
  /** Submissions newly admitted this run (the cap counts these). */
  admitted: number;
  held: Array<{ order: string; submission: string; reason: string; kind: Hold["kind"] | "settlement-hold" }>;
  /** Admitted, not yet paid: in flight, goods pending, or unresolved (the ledger owns them). */
  unfinished: Array<{ order: string; row: number; status: string }>;
  capped: boolean;
  budgetExhausted: boolean;
  dry: boolean;
};

export type AutoApproveOptions = {
  dry: boolean;
  cap: number;
  graceDays: number;
  /** The cron's capability (minted in app/api/cron/, rule 4) and its order mint for parcel effects. */
  job: SystemTarget;
  mintOrder: (orderId: string) => VerifiedOrderId;
  now?: () => Date;
};

export class AmphoraUnreachable extends Error {}
export class ShopifyUnreachable extends Error {}

export async function runAutoApprove(budget: Budget, options: AutoApproveOptions): Promise<AutoApproveReport> {
  const now = options.now ?? (() => new Date());
  const report: AutoApproveReport = {
    scanned: 0,
    admitted: 0,
    held: [],
    unfinished: [],
    capped: false,
    budgetExhausted: false,
    dry: options.dry,
  };
  const candidates = await settlementCandidates();
  if (candidates.length === 0) return report;

  const registrations = Array.from(
    new Set(candidates.flatMap((c) => c.lines.map((l) => l.registrationId)).filter((r): r is string => r !== null))
  );

  // The observer write (armed runs only), through the one writer of a
  // parcel's facts (lib/parcels/refresh.ts). D6: the gate then decides from
  // the STORED facts read back, never this run's raw record. F2: only a
  // `refreshed` outcome authorizes deciding from them — every other outcome
  // is a hold (observationHold, exhaustive).
  const observed = new Map<string, RefreshOutcome>();
  if (!options.dry && registrations.length > 0) {
    const outcomes = await refreshRegistrations(options.job, registrations, budget);
    if (outcomes.length > 0 && outcomes.every((o) => o.kind === "unreadable")) {
      throw new AmphoraUnreachable((outcomes[0] as { error?: string }).error ?? "unreadable");
    }
    await startParcelEffects(
      options.mintOrder,
      outcomes.flatMap((o) => (o.kind === "refreshed" ? [o] : []))
    );
    for (const o of outcomes) observed.set(o.registrationId, o);
  }

  const allLines = candidates.flatMap((c) => c.lines.map((l) => l.productsorderId));
  const coverage = new Map((await receiptCoverage(allLines)).map((c) => [c.productsorderId, c]));
  const facts = await storedFactsByIds(registrations);

  // The Shopify returns of every line that needs one, paginated under the
  // Budget. A spent budget decides nothing (a wait); a failed read refuses
  // the run — without it paid cannot be told from unpaid. A gid absent from
  // the answer is unreadable for THAT line (an investigation).
  const returnIds = Array.from(
    new Set(candidates.flatMap((c) => c.lines.filter((l) => !l.approvedReserved && l.shopifyReturnId).map((l) => l.shopifyReturnId!)))
  );
  let statuses: Record<string, string | undefined>;
  try {
    statuses = await getReturnStatusesByIds(returnIds, budget);
  } catch (error) {
    if (error instanceof BudgetExhausted) {
      report.budgetExhausted = true;
      return report;
    }
    throw new ShopifyUnreachable(describeError(error));
  }

  for (const candidate of candidates) {
    if (report.admitted >= options.cap) {
      report.capped = true;
      break;
    }
    if (budget.exhausted()) {
      report.budgetExhausted = true;
      break;
    }
    report.scanned += 1;
    const ctx = { budget, options, now: now(), coverage, facts, statuses, observed, report, enteredSettle: false };
    try {
      await decideCandidate(candidate, ctx);
    } catch (error) {
      // One bad submission must not stop the sweep — the rest are still owed.
      // Say only what is true: a throw before settlement started moved nothing.
      const label = candidate.orderNumber ?? candidate.orderId;
      console.error(`[auto-approve] ${label} / submission ${candidate.submissionId} failed:`, describeError(error));
      report.held.push({ order: label, submission: candidate.submissionId, reason: "threw", kind: "wait" });
      await alertOps(
        ctx.enteredSettle ? `[returns] AUTO-APPROVE FAILED — order ${label}` : `[returns] AUTO-APPROVE HELD — order ${label}`,
        (ctx.enteredSettle
          ? [
              `The auto-approve run threw while settling submission ${candidate.submissionId} of ${label}.`,
              `Every effect is an operation in the settlement ledger, so nothing is paid twice: anything dispatched is judged from Shopify's evidence by the recovery cron.`,
            ]
          : [
              `The auto-approve run threw while EVALUATING submission ${candidate.submissionId} of ${label}, before any payout was attempted.`,
              `NO MONEY MOVED. It is looked at again next run.`,
            ]
        )
          .concat(`Error: ${describeError(error)}`)
          .join("\n")
      );
    }
  }
  return report;
}

type Context = {
  budget: Budget;
  options: AutoApproveOptions;
  now: Date;
  coverage: Map<number, { registrationId: string | null; outcome: import("@/lib/parcels/receipt").ReceiptOutcome }>;
  facts: Awaited<ReturnType<typeof storedFactsByIds>>;
  statuses: Record<string, string | undefined>;
  /** This run's refresh outcome per parcel (armed runs; empty when dry). */
  observed: Map<string, RefreshOutcome>;
  report: AutoApproveReport;
  /** Only a throw after this flips may claim money might have moved. */
  enteredSettle: boolean;
};

async function decideCandidate(candidate: SettlementCandidate, ctx: Context): Promise<void> {
  const label = candidate.orderNumber ?? candidate.orderId;
  const holds: Array<{ registrationId: string | null; hold: Hold | { kind: "settlement-hold"; reason: string } }> = [];
  const eligible: number[] = [];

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
  }
  // F1: the facts each approved parcel was decided from — admission
  // re-checks them under the registration lock.
  const authority: Array<{ registrationId: string; factVersion: number }> = [];
  for (const [registrationId, lines] of Array.from(byParcel)) {
    if (registrationId && !ctx.options.dry) {
      const outcome = ctx.observed.get(registrationId);
      if (!outcome) throw new Error(`auto-approve: parcel ${registrationId} has no observation outcome this run`);
      const blocked = observationHold(outcome);
      if (blocked) {
        holds.push({ registrationId, hold: blocked });
        continue;
      }
    }
    const facts = registrationId ? ctx.facts.get(registrationId) ?? null : null;
    const verdict = decideAutoApprove({
      lines,
      facts,
      shopifyReturnStatus: ctx.statuses,
      now: ctx.now,
      graceDays: ctx.options.graceDays,
    });
    if (verdict.settle) {
      eligible.push(...verdict.lines.map((l) => Number(l.id)));
      if (registrationId && facts) authority.push({ registrationId, factVersion: facts.factVersion });
    } else holds.push({ registrationId, hold: verdict.hold });
  }

  if (eligible.length > 0) {
    if (ctx.options.dry) {
      ctx.report.admitted += 1;
      console.log(`[auto-approve] WOULD admit ${label} / submission ${candidate.submissionId}: rows ${eligible.join(", ")}`);
    } else {
      ctx.enteredSettle = true;
      const observation: ObservationAuthority = authority;
      const settled = await settleSubmission(ctx.options.job, candidate.submissionId, eligible, {
        budget: ctx.budget,
        authority: observation,
        mintOrder: ctx.options.mintOrder,
      });
      let admittedAny = false;
      for (const line of settled.lines) {
        if (line.status.startsWith("held:")) {
          const held = line.status.slice("held:".length);
          if (held === "budget-exhausted") ctx.report.budgetExhausted = true;
          if (!holds.some((h) => h.hold.reason === line.status)) holds.push({ registrationId: null, hold: admissionHold(held) });
          continue;
        }
        admittedAny = true;
        if (line.status !== "paid") ctx.report.unfinished.push({ order: label, row: line.productsorderId, status: line.status });
        console.log(`[auto-approve] ${label} / row ${line.productsorderId}: ${line.status}`);
      }
      if (admittedAny) ctx.report.admitted += 1;
    }
  }

  for (const h of holds) {
    ctx.report.held.push({ order: label, submission: candidate.submissionId, reason: h.hold.reason, kind: h.hold.kind });
  }
  if (ctx.options.dry) return;
  await recordCheck(ctx.options.job, candidate, holds);
}

/**
 * F2: what this run's refresh of a parcel means for paying from its stored
 * facts — exhaustive over RefreshOutcome. Only `refreshed` authorizes:
 *   - absent: Amphora has no record under the stored id → investigation
 *     `no_registration_record` (immediate);
 *   - not-refreshable, no Amphora id stored → investigation `no_amphora_link`;
 *   - not-refreshable because the parcel left `live` or vanished since the
 *     candidates were read, and every refused write (a newer read, a member
 *     joined, the number claim lost, unreadable, the budget) → a wait: the
 *     parcel is observed again next run.
 */
export function observationHold(o: RefreshOutcome): Hold | null {
  switch (o.kind) {
    case "refreshed":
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
  throw new Error(`auto-approve: unhandled refresh outcome ${JSON.stringify(x)}`);
}

/**
 * The run looked at this submission: stamp `last_settle_check_at` (rotation)
 * and open/update an investigation for every hold a person must resolve
 * (R3-6; `blocked_since` set once) — one statement, so a stamped candidate
 * can never have skipped its record. Subjects are stable ids, by what the
 * cause is about: the parcel (`reg:<id>`), the submission in the parcel
 * (`reg:<id>:sub:<id>`), or the submission alone (`sub:<id>`).
 */
async function recordCheck(
  job: SystemTarget,
  candidate: SettlementCandidate,
  holds: Array<{ registrationId: string | null; hold: Hold | { kind: "settlement-hold"; reason: string } }>
): Promise<void> {
  const investigations = holds.flatMap(({ registrationId, hold }) => {
    if (hold.kind !== "investigate") return [];
    const subject: InvestigationSubject = registrationId
      ? { orderId: candidate.orderId, registrationId, submissionId: hold.about === "submission" ? candidate.submissionId : null }
      : { orderId: candidate.orderId, registrationId: null, submissionId: candidate.submissionId };
    return [investigationStatement(subject, hold.cause, hold.reason, hold.blockedSince)];
  });
  await writeDb(job).transact([
    sql`UPDATE return_submissions SET last_settle_check_at = now() WHERE id = ${candidate.submissionId}`,
    ...investigations,
  ]);
}
