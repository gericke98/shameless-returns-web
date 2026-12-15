import "server-only";
// The auto-approve preview (plan 2026-12-14, D3/D4): what an armed run WOULD
// admit, decided by the real gate and the real admission reads, writing and
// sending nothing. Used by `?dry=1` (manual-dry) and by the read-only
// reconciliation script, so the two cannot disagree.
//
// Every outstanding order is evaluated: neither the cap nor the budget cuts a
// preview short. The cap is simulated separately as the "capped forecast",
// because it changes what is admitted together (one store-credit card per
// admission, exchange siblings), not just how much.
//
// The output is sanitized: no gift-card codes, no raw Shopify request bodies,
// no customer details. Ops are described by kind, members, amount, currency,
// dependency and notification intent.
import { decideAutoApprove, type GateLine } from "@/lib/autoApproveGate";
import type { ReturnMatch } from "@/lib/amphoraReturnMatch";
import type { ListedReturn } from "./amphoraListing";
import { prepareAdmission, type PreparedAdmission } from "@/lib/settlement/admission";
import { operationsTouchingRows, submissionOfRow, type NewOperation } from "@/lib/settlement/ledger";
import type { EvidenceGap, EvidenceRead, LegacyDeps } from "@/lib/settlement/legacyTerms";
import type { OpKind, Operation } from "@/lib/settlement/types";
import { readinessOf, type Readiness } from "@/lib/settlement/readiness";
import { admitUnderCap, capReached } from "@/lib/autoApproveCap";
import { describeError } from "@/lib/describeError";
import type { DemandLine } from "@/lib/stockCoverage";
import { safeErrorOf, type SafeError } from "./safeError";

export type PreviewOrder = {
  id: string | number;
  orderNumber?: string | null;
  products: Array<{
    id: number | string;
    variant_id: string | number;
    quantity: number | string;
    return_id?: string | null;
    refunded?: boolean | null;
    confirmed?: boolean | null;
  }>;
};

/** Whether an operation, as frozen, asks Shopify to email the customer. */
export type NotificationIntent = "notifies" | "silent" | "shopify-default";

export type PreviewOp = {
  kind: OpKind;
  members: number[];
  amountCents: number;
  currency: string;
  /** The scope key of the op this one waits for, when any. */
  after: string | null;
  scopeKey: string;
  notification: NotificationIntent;
  /**
   * How a planned operation is matched to the one a run persists (review F10):
   * `<submission>|<kind>|<sorted members>|<amount cents>|<currency>`. Planned
   * ids cannot be compared — settlement mints a random id at admission. A
   * prospective legacy submission has no id yet: its owner part is
   * `prospective:<order id>`.
   */
  correlationKey: string;
};

/** The correlation key of an operation, planned or persisted. */
export function correlationKeyOf(owner: string, kind: string, members: readonly number[], amountCents: number | null, currency: string | null): string {
  return [owner, kind, [...members].sort((a, b) => a - b).join(","), amountCents ?? "", currency ?? ""].join("|");
}

export type ExistingOp = PreviewOp & {
  id: string;
  state: string;
  dispatchedAt: string | null;
  effectRef: string | null;
  /**
   * Whether a settlement run would execute it — the production predicate
   * (lib/settlement/readiness.ts, the one settleSubmission uses), including its
   * dependency: `ready` runs now; `after-predecessor` runs only if its
   * predecessor succeeds in the same run; `dependency-blocked` waits on a
   * predecessor this run cannot finish; `not-runnable` cannot be claimed, and
   * neither can any operation of a submission that is not ACCEPTED.
   */
  readiness: Readiness;
};

/** The operations of one submission that touch the order's rows (review F6). */
export type ExistingExecution = { ready: ExistingOp[]; afterPredecessor: ExistingOp[]; dependencyBlocked: ExistingOp[] };

export type ExistingGroup = {
  submissionId: string;
  submissionState: string;
  /** A `reconciled` submission: a record of what was paid before the ledger, never executed. */
  historical: boolean;
  ops: ExistingOp[];
};

export type SubmissionPreview = {
  source: "persisted" | "prospective-legacy";
  submissionId: string | null;
  /** Exactly the rows this outcome is about (admission's own membership, review F7). */
  requested: number[];
  /** The lines admission expanded to; null when it refused before expanding. */
  expanded: number[] | null;
  basket: number[];
  outcome: "plan" | "held" | "stock-short";
  heldReason: string | null;
  /** The hold that would be proposed (stock-short). */
  stockShort: Array<{ sku: string; need: number; available: number; earlier: number }> | null;
  /** True when the stock check simulated acceptance now (a prospective legacy submission). */
  stockSimulated: boolean;
  newOps: PreviewOp[];
  /** Every required read that came back without its evidence (review F1, Codex P0-1): typed, never read from `heldReason`. */
  gaps: EvidenceGap[];
  /** Every evidence read admission made for this outcome (Shopify, the payment root, Amphora stock), each with its own measured window (Codex P2). */
  reads: EvidenceRead[];
  /**
   * Prospective only (Codex P1): the would-be legacy submissions the simulated
   * run recorded before this one, in its acceptance order, whose replacement
   * demand this stock check counted as already promised. Each is
   * `prospective:<order id>:<its requested rows>`.
   */
  simulatedEarlier: string[];
  /** The replacement demand this submission adds once recorded (admission's `acceptedDemand`). */
  acceptedDemand: DemandLine[];
};

export type OrderPreview = {
  order: string;
  orderId: string;
  gate: { settle: true; lines: number[] } | { settle: false; reason: string };
  amphoraReturnId: string | null;
  /** Operations the ledger already holds for any submission of the order's lines — listed whatever the gate says. */
  /** Every operation touching the order's rows, by its actual submission, whatever the gate, the binding or admission says. */
  existing: ExistingGroup[];
  /** Uncapped: every gate-eligible line, as admission would plan it. */
  submissions: SubmissionPreview[];
  /** Set when the preview of this order threw; nothing was sent or written. */
  error: SafeError | null;
};

/**
 * What a capped armed run would do — a forecast, never an exact execution
 * plan (review F5, Codex P1). It walks the orders with the armed run's own
 * capacity rules (lib/autoApproveCap.ts): the counted lines on entry decide
 * how many of an order's lines are asked for, sliced before anything is
 * settled. `admissions` is that walk when every effect succeeds.
 *
 * A rejected effect reports its line `held:rejected:<kind>`, which does not
 * count, so a later order can be entered with more capacity. `contingent`
 * lists exactly those capacities a prior transition could reach: an order's
 * row i is asked for only if at least `requiresFreedLines` counted lines of
 * EARLIER orders are rejected — never more than those orders could free
 * (`freeableBefore`). A row expansion already admitted is not contingent.
 * Each contingent step carries admission's regrouped outcome for exactly the
 * rows the run would then ask for.
 */
export type CappedForecast = {
  cap: number;
  /** True when some gate-eligible line is outside the admitted membership. */
  capped: boolean;
  basis: "admitted assumes every effect succeeds; contingent lists what a rejected effect could let in";
  /** Admitted membership: what the run admits when every effect succeeds, in the run's order. */
  admissions: Array<{
    order: string;
    orderId: string;
    /** The rows the run asks admission for at this order (the capacity slice). */
    requested: number[];
    submission: SubmissionPreview;
    /** Lines this admission counts against the cap if its effects succeed (settlement's line status, simulated). */
    countsLines: number;
    /** Of those, the lines an effect run now could leave `held:rejected` — the most a rejection here can free. */
    freeableLines: number;
    /**
     * Operations already in the ledger for this submission, by what the run
     * would do with them (the production readiness predicate): run now, run
     * only after a predecessor succeeds, or not run because a predecessor
     * cannot finish. Admission passed its hold and holder checks to plan, so
     * no submission-level restriction applies on top.
     */
    existingExecution: ExistingExecution;
  }>;
  /** Lines the admitted membership counts when every effect succeeds. */
  lines: number;
  contingent: Array<{
    order: string;
    orderId: string;
    /** The row this capacity step newly asks for. */
    row: number;
    /** Counted lines of earlier orders that must be rejected for the run to ask for it. */
    requiresFreedLines: number;
    /** The most counted lines earlier orders' effects could free; never below requiresFreedLines. */
    freeableBefore: number;
    /** What the run would then ask of the order (requested membership)… */
    requested: number[];
    /** …and admission's outcome for it, regrouped (expanded membership in each). */
    submissions: SubmissionPreview[];
  }>;
};

export type PreviewReport = {
  orders: OrderPreview[];
  forecast: CappedForecast;
  totals: {
    evaluated: number;
    gateYes: number;
    plannedLines: number;
    forecastLines: number;
    held: Record<string, number>;
    errors: number;
  };
};

export function notificationIntentOf(kind: OpKind, request: unknown): NotificationIntent {
  const r = request as any;
  switch (kind) {
    case "process_refund":
    case "process_goods":
      return r?.variables?.input?.notifyCustomer === true ? "notifies" : "silent";
    case "root_refund":
      return r?.variables?.input?.notify === true ? "notifies" : "silent";
    case "exchange_order":
      return r?.variables?.options?.sendReceipt === true || r?.variables?.options?.sendFulfillmentReceipt === true
        ? "notifies"
        : "silent";
    default:
      // A gift card carries no notify flag: Shopify decides whether it emails.
      return "shopify-default";
  }
}

function sanitizeNew(ops: NewOperation[], owner: string): PreviewOp[] {
  const scopeOf = new Map(ops.map((o) => [o.id, o.scope_key]));
  return ops.map((o) => ({
    kind: o.kind,
    members: [...o.members].sort((a, b) => a - b),
    amountCents: o.amount_cents,
    currency: o.currency,
    after: o.after ? scopeOf.get(o.after) ?? "(existing operation)" : null,
    scopeKey: o.scope_key,
    notification: notificationIntentOf(o.kind, o.request),
    correlationKey: correlationKeyOf(owner, o.kind, o.members, o.amount_cents, o.currency),
  }));
}

function existingGroups(
  ops: Array<Operation & { submissionState: string }>,
  now: Date
): ExistingGroup[] {
  const bySubmission = new Map<string, Array<Operation & { submissionState: string }>>();
  for (const o of ops) bySubmission.set(o.submissionId, [...(bySubmission.get(o.submissionId) ?? []), o]);
  return Array.from(bySubmission, ([submissionId, group]) => ({
    submissionId,
    submissionState: group[0].submissionState,
    historical: group[0].submissionState === "reconciled",
    ops: sanitizeExisting(group, now),
  }));
}

function sanitizeExisting(ops: Array<Operation & { submissionState: string }>, now: Date): ExistingOp[] {
  const scopeOf = new Map(ops.map((o) => [o.id, o.scopeKey]));
  // One submission's operations: its dependencies are among them.
  const readiness = readinessOf(ops, now.getTime());
  return ops.map((o) => ({
    id: o.id,
    kind: o.kind,
    members: [...o.members].sort((a, b) => a - b),
    amountCents: o.amountCents,
    currency: o.currency,
    after: o.after ? scopeOf.get(o.after) ?? "(unknown)" : null,
    scopeKey: o.scopeKey,
    notification: notificationIntentOf(o.kind, o.request),
    state: o.state,
    dispatchedAt: o.dispatchedAt ? o.dispatchedAt.toISOString() : null,
    effectRef: o.effectRef,
    // Only an ACCEPTED submission's operations are ever claimed (a reconciled
    // or cancelled one's are records).
    readiness: o.submissionState === "accepted" ? readiness.get(o.id)! : "not-runnable",
    correlationKey: correlationKeyOf(o.submissionId, o.kind, o.members, o.amountCents, o.currency),
  }));
}

function submissionPreview(
  source: SubmissionPreview["source"],
  orderId: string,
  p: PreparedAdmission,
  simulatedEarlier: string[]
): SubmissionPreview {
  const owner = p.submissionId ?? `prospective:${orderId}`;
  const base = {
    source,
    submissionId: p.submissionId,
    requested: p.requested,
    basket: p.basket,
    reads: p.reads,
    gaps: p.gaps,
    simulatedEarlier,
    acceptedDemand: p.acceptedDemand,
  };
  if (p.kind === "held") {
    return { ...base, expanded: p.expanded, outcome: "held", heldReason: p.reason, stockShort: null, stockSimulated: false, newOps: [] };
  }
  if (p.kind === "stock-short") {
    return {
      ...base,
      expanded: p.expanded,
      outcome: "stock-short",
      heldReason: null,
      stockShort: p.short,
      stockSimulated: p.stockSimulated,
      newOps: [],
    };
  }
  return {
    ...base,
    expanded: p.expanded,
    outcome: "plan",
    heldReason: null,
    stockShort: null,
    stockSimulated: p.stockSimulated,
    newOps: sanitizeNew(p.ops, owner),
  };
}

type Ask = (
  source: SubmissionPreview["source"],
  orderId: string,
  key: string,
  simulatedEarlier: string[],
  run: () => Promise<PreparedAdmission>
) => Promise<SubmissionPreview>;

/**
 * One simulated run's would-be legacy submissions (Codex P1). The armed run
 * records each prospective basket (`submissionForRow`) before it settles the
 * next, so its replacement demand is open — counted by every later stock check
 * — from then on, whatever admission decides for it. The ledger does not hold
 * a preview's, so each simulated run carries them explicitly, in acceptance
 * order: the uncapped walk and the capped forecast each their own.
 */
type Scenario = { demand: DemandLine[]; recorded: string[] };

const newScenario = (): Scenario => ({ demand: [], recorded: [] });
const snapshotOf = (s: Scenario): Scenario => ({ demand: [...s.demand], recorded: [...s.recorded] });

/**
 * What admission would do for `rows` of one order: grouped by the accepted
 * submission each row belongs to, and, for rows with none, by the legacy
 * basket `submissionForRow` would record (one prospective agreement per
 * basket) — the same grouping the armed run makes.
 */
async function admissionsFor(
  orderId: string,
  rows: number[],
  submissionOf: ReadonlyMap<number, string>,
  ask: Ask,
  deps: LegacyDeps | undefined,
  scenario: Scenario
): Promise<SubmissionPreview[]> {
  const out: SubmissionPreview[] = [];
  const bySubmission = new Map<string, number[]>();
  let prospective: number[] = [];
  for (const id of rows) {
    const s = submissionOf.get(id);
    if (s) bySubmission.set(s, [...(bySubmission.get(s) ?? []), id]);
    else prospective.push(id);
  }
  for (const [submissionId, ids] of Array.from(bySubmission)) {
    out.push(
      await ask("persisted", orderId, `p:${submissionId}:${ids.join(",")}`, [], () =>
        prepareAdmission({ kind: "persisted", submissionId }, ids, deps)
      )
    );
  }
  while (prospective.length) {
    const ids = prospective;
    const earlier = [...scenario.recorded];
    const simulatedDemand = [...scenario.demand];
    const preview = await ask(
      "prospective-legacy",
      orderId,
      // The answer depends on the demand simulated before it, so that is part of the key.
      `l:${orderId}:${ids.join(",")}|${JSON.stringify(earlier)}`,
      earlier,
      () => prepareAdmission({ kind: "prospective-legacy", orderId, rowIds: ids }, ids, deps, { simulatedDemand })
    );
    out.push(preview);
    if (preview.acceptedDemand.length) {
      scenario.demand.push(...preview.acceptedDemand);
      scenario.recorded.push(`prospective:${orderId}:${preview.requested.join(",")}`);
    }
    // Admission names the rows its outcome is about; the rest are another
    // agreement's, asked next. Always at least the first row, so this ends.
    const covered = new Set([ids[0], ...preview.requested]);
    prospective = ids.filter((id) => !covered.has(id));
  }
  return out;
}

const admittedLines = (s: SubmissionPreview) => (s.outcome === "plan" ? (s.expanded ?? []).length : 0);

/** The submission's existing operations, when admission would plan it (an armed run then executes them too). */
function existingOpsOf(submission: SubmissionPreview, existing: ExistingGroup[]): ExistingOp[] {
  return submission.outcome === "plan" && submission.submissionId
    ? existing.filter((g) => g.submissionId === submission.submissionId).flatMap((g) => g.ops)
    : [];
}

function executionOf(submission: SubmissionPreview, existing: ExistingGroup[]): ExistingExecution {
  const mine = existingOpsOf(submission, existing);
  return {
    ready: mine.filter((o) => o.readiness === "ready"),
    afterPredecessor: mine.filter((o) => o.readiness === "after-predecessor"),
    dependencyBlocked: mine.filter((o) => o.readiness === "dependency-blocked"),
  };
}

/**
 * Settlement's line status (lib/settlement/settle.ts `lineStatus`) for each
 * admitted line when every effect run now succeeds, and so what it counts
 * against the cap (`countsAgainstCap`). A line counts unless it has no
 * operation (`held:not-admitted`) or keeps a rejected one this run does not
 * re-run; an unresolved one counts whatever happens. It is freeable when an
 * operation run now could leave it `held:rejected` instead.
 */
function countedOnSuccess(submission: SubmissionPreview, existing: ExistingGroup[]): { countsLines: number; freeableLines: number } {
  if (submission.outcome !== "plan") return { countsLines: 0, freeableLines: 0 };
  const runsNow = (o: ExistingOp) => o.readiness === "ready" || o.readiness === "after-predecessor";
  const ops = existingOpsOf(submission, existing);
  let countsLines = 0;
  let freeableLines = 0;
  for (const line of submission.expanded ?? []) {
    const planned = submission.newOps.filter((o) => o.members.includes(line));
    const mine = ops.filter((o) => o.members.includes(line));
    if (planned.length + mine.length === 0) continue; // held:not-admitted
    const unresolved = mine.some((o) => o.state === "unresolved");
    const staysRejected = mine.some((o) => o.state === "rejected" && !runsNow(o));
    if (!unresolved && staysRejected) continue; // held:rejected, this run cannot change it
    countsLines += 1;
    if (!unresolved && (planned.length > 0 || mine.some(runsNow))) freeableLines += 1;
  }
  return { countsLines, freeableLines };
}

export async function previewAutoApprove(input: {
  orders: PreviewOrder[];
  amphoraByOrderId: ReadonlyMap<string, ReturnMatch<ListedReturn>>;
  shopifyReturnStatus: Record<string, string | undefined>;
  skusById: Record<string, string>;
  now: Date;
  graceDays: number;
  cap: number;
  /** Where legacy terms read fees and the catalogue; the app's cached readers by default. */
  deps?: LegacyDeps;
}): Promise<PreviewReport> {
  // One admission read per (source, requested set): the capped forecast reuses
  // the uncapped answer when it asks for the same lines.
  const cache = new Map<string, SubmissionPreview>();
  const ask: Ask = async (source, orderId, key, simulatedEarlier, run) => {
    const hit = cache.get(key);
    if (hit) return hit;
    const preview = submissionPreview(source, orderId, await run(), simulatedEarlier);
    cache.set(key, preview);
    return preview;
  };

  const orders: OrderPreview[] = [];
  const uncapped = newScenario();
  const verdicts = new Map<string, number[]>();
  const submissionOfByOrder = new Map<string, Map<number, string>>();
  for (const order of input.orders) {
    const orderId = String(order.id);
    const label = order.orderNumber ?? orderId;
    const match = input.amphoraByOrderId.get(orderId) ?? null;
    const preview: OrderPreview = {
      order: label,
      orderId,
      gate: { settle: false, reason: "not-evaluated" },
      amphoraReturnId: match?.amphoraReturnId ?? null,
      existing: [],
      submissions: [],
      error: null,
    };
    orders.push(preview);
    try {
      const lines: GateLine[] = order.products.map((p) => ({
        id: String(p.id),
        variant_id: String(p.variant_id),
        quantity: Number(p.quantity),
        return_id: p.return_id ?? null,
        refunded: p.refunded ?? false,
        confirmed: p.confirmed ?? false,
        sku: input.skusById[String(p.variant_id)] ?? null,
      }));
      const verdict = decideAutoApprove({
        lines,
        amphora: match?.ret ?? null,
        shopifyReturnStatus: input.shopifyReturnStatus,
        now: input.now,
        graceDays: input.graceDays,
      });
      preview.gate = verdict.settle
        ? { settle: true, lines: verdict.lines.map((l) => Number(l.id)) }
        : { settle: false, reason: verdict.reason };

      // Existing operations, whatever the gate, the current binding or
      // admission says: by the rows themselves, any submission, any state.
      preview.existing = existingGroups(await operationsTouchingRows(order.products.map((p) => Number(p.id))), input.now);

      if (verdict.settle) {
        const ids = verdict.lines.map((l) => Number(l.id));
        verdicts.set(orderId, ids);
        // The armed run's own lookup, row by row: it THROWS on a row two
        // accepted submissions claim, and so does the preview (review F6).
        const submissionOf = new Map<number, string>();
        for (const id of ids) {
          const owner = await submissionOfRow(id);
          if (owner) submissionOf.set(id, owner);
        }
        submissionOfByOrder.set(orderId, submissionOf);
        preview.submissions = await admissionsFor(orderId, ids, submissionOf, ask, input.deps, uncapped);
      }
    } catch (error) {
      // One order's failure is reported, never alerted or retried here.
      // The report gets the safe shape only (review F9); the detail goes to the log.
      console.error(`[auto-approve preview] order ${orderId} failed:`, describeError(error));
      preview.error = safeErrorOf("preview:order", error);
    }
  }

  // The capped forecast: the armed run's walk (app/api/cron/auto-approve/
  // route.ts) with its own capacity rules (lib/autoApproveCap.ts), orders
  // oldest first and lines in the query's id order.
  const forecast: CappedForecast = {
    cap: input.cap,
    capped: false,
    basis: "admitted assumes every effect succeeds; contingent lists what a rejected effect could let in",
    admissions: [],
    lines: 0,
    contingent: [],
  };
  /** Counted lines earlier admissions could free by a rejected effect. */
  let freeable = 0;
  const capped = newScenario();
  for (const order of orders) {
    if (order.error || !order.gate.settle) continue;
    const ids = verdicts.get(order.orderId) ?? [];
    const submissionOf = submissionOfByOrder.get(order.orderId) ?? new Map<number, string>();
    const countedOnEntry = forecast.lines;
    const freeableOnEntry = freeable;
    // A contingent step replaces this order's admitted slice, so it sees only
    // the demand recorded before the order.
    const onEntry = snapshotOf(capped);
    const { take, cut } = capReached(input.cap, countedOnEntry) ? { take: [] as number[], cut: ids.length > 0 } : admitUnderCap(ids, input.cap, countedOnEntry);
    if (cut) forecast.capped = true;
    try {
      const admitted = new Set<number>();
      if (take.length) {
        for (const submission of await admissionsFor(order.orderId, take, submissionOf, ask, input.deps, capped)) {
          const counted = countedOnSuccess(submission, order.existing);
          const existingExecution = executionOf(submission, order.existing);
          forecast.admissions.push({ order: order.order, orderId: order.orderId, requested: take, submission, ...counted, existingExecution });
          forecast.lines += counted.countsLines;
          freeable += counted.freeableLines;
          if (submission.outcome === "plan") for (const id of submission.expanded ?? []) admitted.add(id);
        }
      }
      // The capacities a prior rejection could open at this order: row i is
      // asked for when the lines counted on entry are at most cap − (i + 1).
      for (let i = take.length; i < ids.length; i += 1) {
        if (admitted.has(ids[i])) continue; // the exchange expansion already admitted it
        const requiresFreedLines = countedOnEntry - input.cap + i + 1;
        if (requiresFreedLines > freeableOnEntry) break; // no earlier transition can free that much
        const requested = ids.slice(0, i + 1);
        forecast.contingent.push({
          order: order.order,
          orderId: order.orderId,
          row: ids[i],
          requiresFreedLines,
          freeableBefore: freeableOnEntry,
          requested,
          submissions: await admissionsFor(order.orderId, requested, submissionOf, ask, input.deps, snapshotOf(onEntry)),
        });
      }
    } catch (error) {
      console.error(`[auto-approve preview] forecast for order ${order.orderId} failed:`, describeError(error));
      order.error = order.error ?? safeErrorOf("preview:forecast", error);
    }
  }

  const held: Record<string, number> = {};
  for (const o of orders) {
    const reasons = !o.gate.settle
      ? [o.gate.reason]
      : o.submissions.filter((s) => s.outcome !== "plan").map((s) => s.heldReason ?? s.outcome);
    for (const r of reasons) {
      const key = r.split(":")[0];
      held[key] = (held[key] ?? 0) + 1;
    }
  }

  return {
    orders,
    forecast,
    totals: {
      evaluated: orders.length,
      gateYes: orders.filter((o) => o.gate.settle).length,
      plannedLines: orders.reduce((n, o) => n + o.submissions.reduce((m, s) => m + admittedLines(s), 0), 0),
      forecastLines: forecast.lines,
      held,
      errors: orders.filter((o) => o.error).length,
    },
  };
}
