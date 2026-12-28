/**
 * May this submission's uncovered lines be settled without a human looking at it?
 *
 * Pure — no db, no network, no env, no clock. Every input is passed in so the
 * whole decision is unit-testable, because this function is the only thing
 * standing between an automated cron and someone's money.
 *
 * It answers TWO independent questions, and needs both:
 *   · did the goods come back?      — Amphora's `quantity_received`
 *   · have we already paid?          — the Shopify return status
 * Amphora knows nothing about the second. A gate built only on Amphora would
 * have re-refunded ~49 customers on its first run (see the design doc).
 */
import type { InvestigationCause, ReceiptOutcome } from "@/lib/parcels/receipt";
import type { AdmissionRefusal } from "@/lib/settlement/admission";

/** The only statuses that mean "the warehouse has our garments".
 *
 *  An ALLOWLIST on purpose. Across 143 live returns not one EXCEPTION* or
 *  FINISHED_REJECTED exists, so we have never seen what a rejected return looks
 *  like on the wire. A blocklist would pay out on any status we failed to
 *  predict; this refuses everything it does not recognise. */
export const WAREHOUSE_STATUSES = new Set(["RECEIVED", "PROCESSING_WAREHOUSE", "FINISHED"]);

const MS_PER_DAY = 86_400_000;

/**
 * One uncovered line of ONE submission in ONE parcel (registration), with the
 * receipt outcome the parcel's aggregate decision gave it (lib/parcels/
 * receipt.ts — F4-4a §4).
 */
export type GateLine = {
  id: string;
  /** The Shopify return of this submission in this parcel (registration_links); null = none recorded. */
  shopify_return_id: string | null;
  /** The parcel decision for this row; null = it travels in no live parcel. */
  receipt: ReceiptOutcome | null;
  /**
   * R10: an approved money-only obligation (settlement_approvals) whose goods
   * already hold a receipt reservation — admitted whatever its Shopify return
   * says (admission's own `moneyOnly` authority re-decides it).
   */
  approvedReserved?: boolean;
};

/**
 * D6: the parcel's Amphora facts AS STORED by the one writer of them
 * (lib/parcels/refresh.ts) — never the raw provider record, which the refresh
 * may have refused (a lower rank, a terminal conflict).
 */
export type GateParcelFacts = {
  status: string | null;
  statusException: string | null;
  /** Amphora's time_received, as stored. */
  receivedAt: Date | null;
  /** An open investigation saying the stored facts are no basis for paying. */
  disputed: InvestigationCause | null;
  /** T9: the parcel's lane (its live shipments' method). */
  lane?: string | null;
  /** T9 / D2: the parcel's carrier number; null = no carrier assigned. */
  locator?: string | null;
  /** T9 / §8: the parcel's earliest dispatch evidence (lib/parcels/receipt.ts storedFactsByIds). */
  dispatchedAt?: Date | null;
  /** T9 / D2: when the parcel's amphora_create was confirmed. */
  createConfirmedAt?: Date | null;
};

export type GateInput = {
  /** The uncovered lines of one submission in one registration. */
  lines: GateLine[];
  /** The registration's stored Amphora facts (null: no parcel). */
  facts: GateParcelFacts | null;
  /** Shopify `Return.status` by return gid. A gid ABSENT from this map could
   *  not be read, and must never be treated as OPEN. */
  shopifyReturnStatus: Record<string, string | undefined>;
  now: Date;
  graceDays: number;
  /** A4: how long a dispatched parcel may take to reach the warehouse. */
  receiptBoundDays?: number;
};

/** A4 (Santi, 2026-12-03). */
export const RECEIPT_BOUND_DAYS = 10;
/** D2: an AMPHORA collection with no carrier this long after its create was confirmed. */
export const CARRIER_BOUND_HOURS = 48;

/**
 * Why a submission's lines are held — EXHAUSTIVE and typed (F4-3 §8, R2-5):
 *   wait         nothing is wrong yet; the next run looks again (no record);
 *   investigate  a person must look: the caller opens/updates the
 *                investigation (R3-6) — every non-wait hold is one;
 *   shortfall    the parcel's count is short: the receipt shortfall case
 *                (its own durable record and alert, F4-4a §4), not an
 *                investigation.
 */
export type WaitReason =
  /** Received, inside the grace period. */
  | "within-grace"
  /** Dispatched, not at the warehouse yet, inside RECEIPT_BOUND_DAYS of the dispatch evidence. */
  | "awaiting-receipt"
  /** AMPHORA: create confirmed, no carrier yet, inside CARRIER_BOUND_HOURS. */
  | "awaiting-carrier"
  /** No dispatch evidence yet (a SELF parcel not posted: the SELF run's reminder and alert own it). */
  | "awaiting-dispatch"
  /** Admission refused for a passing reason (budget spent, a lost race, a cancellation in progress). */
  | "admission-retry"
  /** This run's refresh of the parcel was refused: its stored facts are not this run's (F4-4a round 4). */
  | "observation-refused"
  /**
   * R1-A4 (D6-A): an undecided provider identity conflict is recorded against
   * the parcel. The conflict row is its durable disposition (alerted when it
   * was recorded); an operator decides it, then the parcel is read again.
   */
  | "identity-contested";

export type Hold =
  | { kind: "wait"; wait: WaitReason; reason: string }
  | {
      kind: "investigate";
      cause: InvestigationCause;
      reason: string;
      blockedSince: Date | null;
      /**
       * What the cause is ABOUT, so one fact has one record: the parcel's
       * goods and status (`reg:<id>`, the subject the refresh opens D1/D6
       * causes under), or this submission's own Shopify return or admission
       * (`reg:<id>:sub:<id>`, or `sub:<id>` with no parcel).
       */
      about: "parcel" | "submission";
    }
  | { kind: "shortfall"; reason: string };

export type GateVerdict = { settle: true; lines: GateLine[] } | { settle: false; hold: Hold };

const wait = (w: WaitReason, reason: string = w): GateVerdict => ({ settle: false, hold: { kind: "wait", wait: w, reason } });
const SUBMISSION_CAUSES = new Set<InvestigationCause>([
  "missing_return_identity",
  "unreadable_shopify_read",
  "closed_in_shopify_with_payable_lines",
  "non_open_shopify_return",
  "admission_refused",
]);
const investigation = (cause: InvestigationCause, reason: string, blockedSince: Date | null = null): Hold => ({
  kind: "investigate",
  cause,
  reason,
  blockedSince,
  about: SUBMISSION_CAUSES.has(cause) ? "submission" : "parcel",
});
const investigate = (cause: InvestigationCause, reason: string, blockedSince: Date | null = null): GateVerdict => ({
  settle: false,
  hold: investigation(cause, reason, blockedSince),
});

/** Amphora sends both bare local stamps and offset-aware ones. Read a bare one
 *  as UTC so this decides the same on a laptop and in a Vercel function. */
export function parseAmphoraStamp(stamp: string | null | undefined): number | null {
  if (!stamp) return null;
  const iso = /[Z+]|-\d{2}:\d{2}$/.test(stamp) ? stamp : `${stamp}Z`;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function decideAutoApprove(input: GateInput): GateVerdict {
  const pending = input.lines;
  if (pending.length === 0) throw new Error("decideAutoApprove: a candidate has at least one uncovered line");
  const facts = input.facts;

  // R1-A4 (D6-A): a parcel whose Amphora identity is contested has facts that
  // may be another record's — nothing below is decided from them. First, so a
  // fresh read (dry) and the stored facts (armed) decide the same.
  const contested = pending.find((l) => l.receipt === "identity_contested");
  if (contested) return wait("identity-contested", `receipt:identity_contested:${contested.id}`);

  // D6: facts a human must reconcile first are no basis for anything below.
  // The refresh opened the investigation; the hold re-observes it.
  if (facts?.disputed) return investigate(facts.disputed, `receipt:facts-disputed:${facts.disputed}`);
  // An incident: the refresh alerted it; a person chases the parcel.
  if (facts?.statusException) return investigate("status_exception", `status-exception:${facts.statusException}`);
  // The warehouse rejected the parcel: a terminal fact, whatever its count
  // says (R1-A1: a rejected read records no current count, so the receipt
  // below would otherwise read it as "not in the warehouse yet").
  if (String(facts?.status ?? "").trim().toUpperCase() === "FINISHED_REJECTED") return investigate("rejected_by_warehouse", "status:FINISHED_REJECTED");

  // Did the goods come back? The parcel's aggregate receipt decision, per SKU
  // and net of every reservation (F4-4a): a row is covered only when the
  // whole parcel's unreserved demand of its SKU is.
  for (const line of pending) {
    if (line.receipt === "covered") continue;
    const outcome = line.receipt ?? "no_registration_record";
    const reason = `receipt:${outcome}:${line.id}`;
    if (outcome === "short") return { settle: false, hold: { kind: "shortfall", reason } };
    if (outcome === "not_in_warehouse") return beforeReceipt(input, reason);
    if (outcome === "identity_contested") return wait("identity-contested", reason); // decided above
    return investigate(outcome, reason);
  }

  if (!facts) return investigate("no_registration_record", "receipt:no_registration_record");
  const status = String(facts.status ?? "").trim().toUpperCase();
  if (!WAREHOUSE_STATUSES.has(status)) return beforeReceipt(input, `status-not-in-warehouse:${status || "(empty)"}`);
  const receivedAt = facts.receivedAt ? facts.receivedAt.getTime() : null;
  if (receivedAt == null || !Number.isFinite(receivedAt)) return investigate("no_receipt_time", "no-receipt-timestamp");
  if (input.now.getTime() - receivedAt < input.graceDays * MS_PER_DAY) return wait("within-grace");

  // Have we already paid? Shopify's return says so for the goods' obligation.
  for (const line of pending) {
    // R10: an approved money-only payment on a closed/processed return, whose
    // goods hold their reservation, is admitted — admission's authority.
    if (line.approvedReserved) continue;
    if (!line.shopify_return_id) return investigate("missing_return_identity", `missing_return_identity:${line.id}`);
    const shopify = input.shopifyReturnStatus[line.shopify_return_id];
    if (shopify === undefined) return investigate("unreadable_shopify_read", `unreadable_shopify_read:${line.shopify_return_id}`);
    // An unadmitted payable line on a CLOSED return: we may already have paid
    // outside the ledger, or never — a person decides (R3-6).
    if (shopify === "CLOSED") {
      return investigate("closed_in_shopify_with_payable_lines", `closed_in_shopify_with_payable_lines:${line.shopify_return_id}`);
    }
    if (shopify !== "OPEN") return investigate("non_open_shopify_return", `non_open_shopify_return:${shopify}`);
  }

  return { settle: true, lines: pending };
}

/**
 * Not at the warehouse yet (§8, D2). A wait while its bound runs, anchored at
 * evidence (never at "now"); past the bound an investigation whose clock is
 * that evidence. A timeout never substitutes for receipt evidence: it only
 * hands the parcel to a person.
 */
function beforeReceipt(input: GateInput, reason: string): GateVerdict {
  const facts = input.facts;
  const now = input.now.getTime();
  if (facts && facts.lane === "AMPHORA" && !facts.locator && facts.createConfirmedAt) {
    if (now - facts.createConfirmedAt.getTime() >= CARRIER_BOUND_HOURS * 3_600_000) {
      return investigate("no_carrier_assigned", `no-carrier-assigned:${reason}`, facts.createConfirmedAt);
    }
    return wait("awaiting-carrier", `awaiting-carrier:${reason}`);
  }
  const dispatchedAt = facts?.dispatchedAt ?? null;
  if (!dispatchedAt) return wait("awaiting-dispatch", `awaiting-dispatch:${reason}`);
  const bound = (input.receiptBoundDays ?? RECEIPT_BOUND_DAYS) * MS_PER_DAY;
  if (now - dispatchedAt.getTime() >= bound) return investigate("stalled_before_receipt", `stalled-before-receipt:${reason}`, dispatchedAt);
  return wait("awaiting-receipt", `awaiting-receipt:${reason}`);
}

/**
 * What an admission refusal means for the run — typed like the gate's holds
 * (F4-3 §8), and exhaustive over the refusal's KIND (F4 cutover R2-3, P1-3:
 * no reason string is parsed):
 *   - waits: the budget ran out (nothing written), a cancellation holds the
 *     submission, a lost fence (contention), the run's cap, a stock read that
 *     failed this run, the submission left the accepted states — the next
 *     run looks again;
 *   - F1: a newer observation landed between the gate and the locked
 *     admission — observed and decided again next run;
 *   - a settlement hold that owns its own record and alert (`resolve-hold`):
 *     stock short, a hold resolved by hand, an operator taking it by hand;
 *   - a receipt refusal under the lock: the parcel's cause (short → shortfall);
 *   - a Shopify read that failed: `unreadable_shopify_read`;
 *   - anything else: `admission_refused` — a person decides.
 */
export function admissionHold(refusal: AdmissionRefusal, reason: string): Hold | { kind: "settlement-hold"; reason: string } {
  switch (refusal.kind) {
    case "observation-changed":
      return { kind: "wait", wait: "observation-refused", reason };
    case "budget-exhausted":
    case "cancelling":
    case "contention":
    case "cap-reached":
    case "not-accepted":
    case "stock-unreadable":
      return { kind: "wait", wait: "admission-retry", reason };
    case "stock-short":
    case "taken-by-hand":
      return { kind: "settlement-hold", reason };
    case "settlement-hold":
      // A hold that blocks settlement and owns its record: short stock, or
      // settled by hand. Any other open hold is a person's decision.
      return refusal.resolution === "manual" || refusal.cause === "stock-short"
        ? { kind: "settlement-hold", reason }
        : investigation("admission_refused", reason);
    case "receipt":
      if (refusal.outcome === "short") return { kind: "shortfall", reason };
      if (refusal.outcome === "identity_contested") return { kind: "wait", wait: "identity-contested", reason };
      return investigation(refusal.outcome as InvestigationCause, reason);
    case "closed-without-reservation":
      return investigation("closed_in_shopify_with_payable_lines", reason);
    case "shopify-unreadable":
      return investigation("unreadable_shopify_read", reason);
    case "no-submission":
    case "method-change":
    case "collection-ask":
    case "reconciliation":
    case "disposed":
    case "no-order":
    case "root-unresolvable":
    case "refund-parents":
    case "plan":
    case "reservation-missing":
      return investigation("admission_refused", reason);
    default: {
      const never: never = refusal;
      throw new Error(`admissionHold: unhandled refusal ${JSON.stringify(never)}`);
    }
  }
}
