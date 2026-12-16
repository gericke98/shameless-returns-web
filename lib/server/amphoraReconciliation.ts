import "server-only";
// The read-only reconciliation before the complete-listing deploy (plan
// 2026-12-14, "Reconciliation", Rev 4). It decides nothing and writes nothing:
// every source is passed in, so the script (scripts/reconcile-amphora-listing.ts)
// wires the real readers and the tests wire mocks.
//
// One Amphora traversal: the page-1-only match set is the full listing's
// records marked as coming from page 1, so "old vs new" cannot be skewed by a
// second read taken at a different moment.
//
// The report is INCOMPLETE when any source was incomplete or any order is not
// accounted for. An INCOMPLETE report cannot approve a deploy.
import { decideWebhookActions, type WebhookEmail } from "@/lib/amphoraWebhook";
import {
  autoApproveReportableConflicts,
  matchConflictAlert,
  matchReturnsToOrderIds,
  type MatchConflict,
  type ReturnMatch,
} from "@/lib/amphoraReturnMatch";
import { isInternationalOrder } from "@/lib/countries";
import { observeReturnReceipt, type ObservedLine } from "@/lib/receiptObservation";
import { describeError } from "@/lib/describeError";
import {
  judgeProtection,
  judgeRoster,
  rosterProblems,
  type ProtectedEntry,
  type ProtectedEvidence,
  type ProtectedVerdict,
  type RosterHold,
  type RosterVerdict,
} from "./protectedSubmissions";
import { describeSafeError, safeErrorOf, type SafeError } from "./safeError";
import { describeListingFailure, type ListedReturn, type ListingRead } from "./amphoraListing";
import type { PreviewOrder, PreviewReport } from "./autoApprovePreview";
import { dueStage } from "./receiptShortfallSweep";
import type { ShortfallRow } from "@/db/receiptShortfalls";
import type { AutoApproveConfig } from "./autoApproveConfig";
import { describeGap, type EvidenceSource } from "@/lib/settlement/legacyTerms";

/** An order row as the sync and the sweep read it (getOrderByIdFresh / getOrdersWithUnsettledReturns). */
export type ReconcileOrder = PreviewOrder & {
  shippingCountry?: string | null;
  returnStatus?: string | null;
  locator?: string | null;
  lastTrackingKey?: string | null;
  lastTrackingLocator?: string | null;
  returnMethod?: string | null;
};

export type ReconcileSources = {
  listing: () => Promise<ListingRead>;
  /** getOrdersWithUnsettledReturns: the auto-approve and shortfall candidates. */
  outstandingOrders: () => Promise<ReconcileOrder[]>;
  /** getOrderByIdFresh, batched: the orders the sync and the open cases name. */
  ordersByIds: (ids: string[]) => Promise<Map<string, ReconcileOrder>>;
  variantSkus: (variantIds: string[]) => Promise<Record<string, string>>;
  shopifyReturnStatuses: (returnIds: string[]) => Promise<Record<string, string>>;
  /** EVERY receipt_shortfalls row, open and resolved (a resolved one reopens). */
  shortfallRows: () => Promise<ShortfallRow[]>;
  /** ops_alerts.accepted_at by dedupe key, for the keys asked. */
  acceptedAlerts: (keys: string[]) => Promise<Map<string, Date>>;
  /** previewAutoApprove with uncached legacy deps; reads Shopify and Amphora stock itself. */
  preview: (input: {
    orders: ReconcileOrder[];
    amphoraByOrderId: ReadonlyMap<string, ReturnMatch<ListedReturn>>;
    shopifyReturnStatus: Record<string, string>;
    skusById: Record<string, string>;
    now: Date;
  }) => Promise<PreviewReport>;
  now: () => Date;
  /**
   * The hand-settled submissions to show as protected (review F2): the
   * --protected file, or null when none was given (the report cannot be
   * complete without it). Each is read by its own ids, independent of
   * `outstandingOrders`.
   */
  protectedList: ProtectedEntry[] | null;
  readProtected: (entry: ProtectedEntry) => Promise<ProtectedEvidence>;
  /**
   * The authoritative roster the file must equal (Codex P0-2): every operator
   * hold opened since ROSTER_SINCE, read from the database on its own.
   */
  operatorHoldRoster: () => Promise<RosterHold[]>;
  /** The effective cap and grace, resolved by the cron's own resolver (lib/server/autoApproveConfig.ts). */
  config: AutoApproveConfig;
};

/**
 * One source of the report (Codex P2): whether the run needed it, whether it
 * actually read it, and the real window of those calls. A source never read
 * has null times — no window is ever made up.
 */
export type SourceRead = {
  source: string;
  /** The report needs this source's evidence. An admission source is required when some admission read it. */
  required: boolean;
  /** At least one call to the source was made. */
  attempted: boolean;
  /** The number of calls measured (admission sources: one per evidence read). */
  calls: number;
  /** The earliest start and latest finish of those calls; null when none was made. */
  startedAt: string | null;
  finishedAt: string | null;
  complete: boolean;
  detail: string | null;
};

type MatchKey = { orderId: string; amphoraReturnId: string };
type ConflictKey = { kind: MatchConflict["kind"]; amphoraId: string; orderId: string | null };

export type MatchSetDiff = {
  page1: { records: number; matches: number; conflicts: number };
  full: { records: number; pages: number; matches: number; conflicts: number; duplicates: number };
  added: MatchKey[];
  changed: Array<{ orderId: string; from: string; to: string }>;
  withdrawn: MatchKey[];
  conflictsAdded: ConflictKey[];
  conflictsWithdrawn: ConflictKey[];
};

export type SyncSizing = {
  matched: number;
  skipped: { noOrder: number; domestic: number; unknownCountry: number; orphanNoConfirmedLine: number };
  unknownOrderAlerts: string[];
  conflictAlerts: string[];
  /** One row per return that would change status. */
  changes: Array<{
    amphoraReturnId: string;
    orderId: string;
    from: string | null;
    to: string;
    emails: WebhookEmail[];
    opsIncident: boolean;
    selfTrackingChange: boolean;
  }>;
  /** Counted by (return id, milestone, kind): the unit F-D's notification intent will be unique on. */
  emailsByKind: Record<WebhookEmail, number>;
  byMilestone: Record<string, number>;
  opsIncidents: number;
  selfTrackingChanges: number;
  errors: Array<{ amphoraReturnId: string; error: string }>;
};

type SimRow = {
  id: string | null;
  amphoraReturnId: string;
  orderId: string;
  sku: string;
  reopenCount: number;
  alertStage: number;
  firstAlertAcceptedAt: Date | null;
  open: boolean;
};

export type ShortfallSimulation = {
  observed: Record<string, number>;
  wouldOpen: Array<{ amphoraReturnId: string; orderId: string; sku: string; declared: number; received: number }>;
  wouldReopen: Array<{ id: string; amphoraReturnId: string; orderId: string; sku: string; reopenCount: number }>;
  stillOpen: Array<{ id: string; amphoraReturnId: string; orderId: string; sku: string }>;
  wouldResolve: Array<{ id: string; amphoraReturnId: string; orderId: string; sku: string; why: string }>;
  /** Stage progression: what advanceShortfallStages would move, from the accepted outbox rows. */
  stageAdvances: Array<{ id: string; from: number; to: number }>;
  alertsDue: Array<{ dedupeKey: string; orderId: string; sku: string; stage: 1 | 2 }>;
  errors: Array<{ orderId: string; error: SafeError }>;
};

export type SettlementNotification = {
  order: string;
  submissionId: string | null;
  kind: string;
  members: number[];
  notification: string;
  source: "planned" | "existing";
  state: string | null;
  /** Matches a planned request to the persisted one after a run (see `operationIdentity`). */
  correlationKey: string;
};

export type ReconciliationReport = {
  status: "COMPLETE" | "INCOMPLETE";
  incompleteBecause: string[];
  generatedAt: string;
  commit: string;
  /** The cap and grace the preview used: the ones an armed run would use now. */
  config: AutoApproveConfig;
  sources: SourceRead[];
  matchSets: MatchSetDiff | null;
  autoApprove: PreviewReport | null;
  sync: SyncSizing | null;
  shortfalls: ShortfallSimulation | null;
  settlementNotifications: SettlementNotification[];
  /** Each hand-settled submission from --protected, with what was read and any problem (review F2). */
  protected: ProtectedVerdict[];
  /** The --protected file against the authoritative operator-hold roster (Codex P0-2); null when either was not read. */
  protectedRoster: RosterVerdict | null;
  /**
   * The conflicts the auto-approve route would report for this listing (its
   * own selection, lib/amphoraReturnMatch.ts) — distinct from the sync's
   * conflict alerts, which select by a different ownership rule.
   */
  autoApproveConflicts: Array<{ kind: MatchConflict["kind"]; amphoraId: string; orderId: string | null; dedupeKey: string }>;
  /** Wall-clock per phase, each measured around exactly the reads or decisions it names (review F10). */
  timingsMs: Timings;
  /** What the timings measured, so none is read as a measurement it did not take. */
  timingNotes: typeof TIMING_NOTES;
  /**
   * How a planned operation is matched to the persisted one after a run
   * (review F10): by `correlationKey`, never by id — the planner mints random
   * ids at admission, so a planned id cannot be known before the run.
   */
  operationIdentity: typeof OPERATION_IDENTITY;
};

export type Timings = {
  listing: number;
  /** db:outstanding-orders, db:receipt-shortfalls, db:orders-by-id, db:ops-alerts. */
  db: number;
  /** shopify:variant-skus and shopify:return-statuses (one batched read each). */
  shopifyBatch: number;
  /** The auto-approve preview: the gate, ledger reads and admission's own reads (each listed under sources as admission:<source>). */
  preview: number;
  /** The hand-settled submissions, each read by its own ids (db:protected-submission <id>). */
  protected: number;
  /** The sync sizing and the shortfall simulation (decisions over data already read). */
  syncAndShortfall: number;
  total: number;
};

const TIMING_NOTES = {
  db: "db:orders-by-id is the existing per-order reader, one query per id run sequentially; it is NOT the batched read F-D will use, so it sizes nothing about F-D",
  preview: "includes admission's own reads (Shopify return and paying order, the payment root, Amphora stock), not only decisions; each admission source's measured calls are under sources as admission:<source>",
  protected: "only the --protected reads, after the preview, so neither phase includes the other",
} as const;

const OPERATION_IDENTITY = {
  plannedIds: "not knowable before the run: settlement mints a random id per operation at admission",
  correlationKey: "submission id | kind | sorted members | amount cents | currency, on planned and existing operations alike",
  prospectiveLimit: "a prospective legacy submission has no id until admission records it, so its key starts 'prospective:<order id>' and is matched after the run by order, kind, members, amount and currency",
} as const;

/** Admission's own sources (lib/settlement/legacyTerms.ts EvidenceGap). */
const ADMISSION_SOURCES: readonly EvidenceSource[] = ["shopify-return", "shopify-paying-order", "db-payment-root", "amphora-stock"];

/** The top-level sources, in the order the run reads them. */
const TOP_LEVEL_SOURCES = [
  "db:outstanding-orders",
  "db:receipt-shortfalls",
  "db:orders-by-id",
  "db:ops-alerts",
  "shopify:variant-skus",
  "shopify:return-statuses",
] as const;

const matchKeys = (matches: Array<ReturnMatch<unknown>>) =>
  new Map(matches.map((m) => [m.orderId, m.amphoraReturnId]));
/** An injective encoding of the conflict tuple (a joined string could collapse two). */
const conflictId = (c: ConflictKey) => JSON.stringify([c.kind, c.amphoraId, c.orderId]);
const conflictKey = (c: MatchConflict): ConflictKey => ({ kind: c.kind, amphoraId: c.amphoraId, orderId: c.orderId });

/** Page 1 alone vs every page, from ONE traversal. */
export function diffMatchSets(listing: Extract<ListingRead, { ok: true }>): MatchSetDiff {
  const page1Records = listing.records.filter((r) => listing.pageOf.get(r.id) === 1);
  const page1 = matchReturnsToOrderIds(page1Records);
  const full = matchReturnsToOrderIds(listing.records);
  const before = matchKeys(page1.matches);
  const after = matchKeys(full.matches);
  const added: MatchKey[] = [];
  const changed: MatchSetDiff["changed"] = [];
  const withdrawn: MatchKey[] = [];
  for (const [orderId, amphoraReturnId] of Array.from(after)) {
    const was = before.get(orderId);
    if (was === undefined) added.push({ orderId, amphoraReturnId });
    else if (was !== amphoraReturnId) changed.push({ orderId, from: was, to: amphoraReturnId });
  }
  for (const [orderId, amphoraReturnId] of Array.from(before)) {
    if (!after.has(orderId)) withdrawn.push({ orderId, amphoraReturnId });
  }
  const beforeC = new Map(page1.conflicts.map((c) => [conflictId(conflictKey(c)), conflictKey(c)]));
  const afterC = new Map(full.conflicts.map((c) => [conflictId(conflictKey(c)), conflictKey(c)]));
  return {
    page1: { records: page1Records.length, matches: page1.matches.length, conflicts: page1.conflicts.length },
    full: {
      records: listing.records.length,
      pages: listing.pages,
      matches: full.matches.length,
      conflicts: full.conflicts.length,
      duplicates: listing.duplicates,
    },
    added,
    changed,
    withdrawn,
    conflictsAdded: Array.from(afterC).filter(([k]) => !beforeC.has(k)).map(([, c]) => c),
    conflictsWithdrawn: Array.from(beforeC).filter(([k]) => !afterC.has(k)).map(([, c]) => c),
  };
}

const hasConfirmedReturn = (order: ReconcileOrder) => (order.products ?? []).some((p) => p.confirmed === true);

/**
 * amphora-sync, sized: the same checks as app/api/cron/amphora-sync/route.ts
 * (no order; domestic; an orphan with no confirmed line), then
 * `decideWebhookActions` — what each return would change and send.
 */
export function sizeSync(
  matches: Array<ReturnMatch<ListedReturn>>,
  conflicts: MatchConflict[],
  orders: ReadonlyMap<string, ReconcileOrder>,
  unreadable: ReadonlySet<string>,
  now: Date
): SyncSizing {
  const out: SyncSizing = {
    matched: matches.length,
    skipped: { noOrder: 0, domestic: 0, unknownCountry: 0, orphanNoConfirmedLine: 0 },
    unknownOrderAlerts: [],
    conflictAlerts: [],
    changes: [],
    emailsByKind: { collectionScheduled: 0, returnReceived: 0, trackingInTransit: 0, trackingProblem: 0 },
    byMilestone: {},
    opsIncidents: 0,
    selfTrackingChanges: 0,
    errors: [],
  };
  for (const c of conflicts) {
    if (c.createdByUs || !c.orderId) out.conflictAlerts.push(c.amphoraId);
    else {
      const order = orders.get(c.orderId);
      if ((order && hasConfirmedReturn(order)) || unreadable.has(c.orderId)) out.conflictAlerts.push(c.amphoraId);
    }
  }
  const counted = new Set<string>();
  for (const match of matches) {
    if (unreadable.has(match.orderId)) {
      out.errors.push({ amphoraReturnId: match.amphoraReturnId, error: "order unreadable" });
      continue;
    }
    const order = orders.get(match.orderId);
    if (!order) {
      if (match.viaExternalId) out.unknownOrderAlerts.push(match.amphoraReturnId);
      out.skipped.noOrder += 1;
      continue;
    }
    if (!isInternationalOrder(order.shippingCountry ?? "")) {
      out.skipped.domestic += 1;
      if (!String(order.shippingCountry ?? "").trim()) out.skipped.unknownCountry += 1;
      continue;
    }
    if (!match.viaExternalId && !hasConfirmedReturn(order)) {
      out.skipped.orphanNoConfirmedLine += 1;
      continue;
    }
    const ret = match.ret;
    const actions = decideWebhookActions(
      order,
      {
        id: ret.id,
        name: ret.name ?? null,
        internal_status: ret.internal_status,
        carrier: ret.carrier ?? null,
        carrier_number: ret.carrier_number ?? null,
        carrier_url: ret.carrier_url ?? null,
      },
      now
    );
    if (actions.noop || !actions.persist) continue;
    const to = actions.persist.returnStatus;
    const selfTrackingChange = actions.persist.trackingSubmissionId === null;
    out.changes.push({
      amphoraReturnId: match.amphoraReturnId,
      orderId: match.orderId,
      from: order.returnStatus ?? null,
      to,
      emails: actions.emails,
      opsIncident: actions.opsIncident,
      selfTrackingChange,
    });
    out.byMilestone[to] = (out.byMilestone[to] ?? 0) + 1;
    for (const kind of actions.emails) {
      const k = JSON.stringify([match.amphoraReturnId, to, kind]);
      if (counted.has(k)) continue;
      counted.add(k);
      out.emailsByKind[kind] += 1;
    }
    if (actions.opsIncident) out.opsIncidents += 1;
    if (selfTrackingChange) out.selfTrackingChanges += 1;
  }
  return out;
}

const stageKey = (id: string, reopenCount: number, stage: 1 | 2) => `shortfall:${id}:open${reopenCount}:stage${stage}`;

/**
 * receipt-shortfalls, simulated on the rows as they stand: which cases would
 * open, reopen, stay open or resolve, then how the stages would advance from
 * the accepted outbox rows, then which alerts would be due. The same
 * observation and the same `dueStage` as lib/server/receiptShortfallSweep.ts.
 */
export function simulateShortfalls(input: {
  orders: ReconcileOrder[];
  matchByOrderId: ReadonlyMap<string, ReturnMatch<ListedReturn>>;
  skusById: Record<string, string>;
  shopifyReturnStatus: Record<string, string>;
  rows: ShortfallRow[];
  accepted: ReadonlyMap<string, Date>;
  now: Date;
}): ShortfallSimulation {
  const out: ShortfallSimulation = {
    observed: {},
    wouldOpen: [],
    wouldReopen: [],
    stillOpen: [],
    wouldResolve: [],
    stageAdvances: [],
    alertsDue: [],
    errors: [],
  };
  // The table's own identity, (amphora_return_id, sku) — db/receiptShortfalls.ts
  // recordShortfall's conflict target — as a nested map, never a joined string.
  const sim = new Map<string, Map<string, SimRow>>();
  const put = (row: SimRow) => {
    const bySku = sim.get(row.amphoraReturnId) ?? new Map<string, SimRow>();
    bySku.set(row.sku, row);
    sim.set(row.amphoraReturnId, bySku);
  };
  const allRows = () => Array.from(sim.values()).flatMap((bySku) => Array.from(bySku.values()));
  for (const r of input.rows) {
    put({
      id: r.id,
      amphoraReturnId: r.amphoraReturnId,
      orderId: r.orderId,
      sku: r.sku,
      reopenCount: r.reopenCount,
      alertStage: r.alertStage,
      firstAlertAcceptedAt: r.firstAlertAcceptedAt ? new Date(r.firstAlertAcceptedAt) : null,
      open: r.resolvedAt === null,
    });
  }
  const resolve = (row: SimRow, why: string) => {
    if (!row.open) return;
    row.open = false;
    out.wouldResolve.push({ id: row.id ?? "(new)", amphoraReturnId: row.amphoraReturnId, orderId: row.orderId, sku: row.sku, why });
  };

  for (const order of input.orders) {
    const orderId = String(order.id);
    try {
      const lines: ObservedLine[] = (order.products ?? [])
        .filter((p) => p.confirmed === true)
        .map((p) => ({
          variant_id: String(p.variant_id),
          quantity: Number(p.quantity),
          refunded: p.refunded ?? false,
          confirmed: true,
          return_id: p.return_id ?? null,
          sku: input.skusById[String(p.variant_id)] ?? null,
        }));
      const match = input.matchByOrderId.get(orderId) ?? null;
      const observation = observeReturnReceipt({ lines, amphora: match?.ret ?? null, shopifyReturnStatus: input.shopifyReturnStatus });
      out.observed[observation.kind] = (out.observed[observation.kind] ?? 0) + 1;
      const ofOrder = allRows().filter((r) => r.orderId === orderId);
      const ofReturn = (id: string) => Array.from(sim.get(id)?.values() ?? []);
      switch (observation.kind) {
        case "settled":
        case "closed-in-shopify":
          for (const r of ofOrder) resolve(r, observation.kind);
          break;
        case "ok":
          for (const r of ofReturn(match!.amphoraReturnId)) resolve(r, "count-corrected");
          break;
        case "short": {
          const shortSkus = new Set(observation.skus.map((s) => s.sku));
          for (const s of observation.skus) {
            const row = sim.get(match!.amphoraReturnId)?.get(s.sku);
            if (!row) {
              put({
                id: null, amphoraReturnId: match!.amphoraReturnId, orderId, sku: s.sku,
                reopenCount: 0, alertStage: 0, firstAlertAcceptedAt: null, open: true,
              });
              out.wouldOpen.push({ amphoraReturnId: match!.amphoraReturnId, orderId, sku: s.sku, declared: s.declared, received: s.received });
            } else if (!row.open) {
              // The upsert sets order_id = excluded.order_id on every conflict.
              row.orderId = orderId;
              row.open = true;
              row.reopenCount += 1;
              row.alertStage = 0;
              row.firstAlertAcceptedAt = null;
              out.wouldReopen.push({ id: row.id!, amphoraReturnId: row.amphoraReturnId, orderId, sku: s.sku, reopenCount: row.reopenCount });
            } else {
              row.orderId = orderId;
              out.stillOpen.push({ id: row.id!, amphoraReturnId: row.amphoraReturnId, orderId, sku: s.sku });
            }
          }
          for (const r of ofReturn(match!.amphoraReturnId)) if (!shortSkus.has(r.sku)) resolve(r, "count-corrected");
          break;
        }
        case "unknown":
          break;
      }
    } catch (error) {
      console.error(`[reconcile] shortfall simulation for order ${orderId} failed:`, describeError(error));
      out.errors.push({ orderId, error: safeErrorOf("shortfall:observe", error) });
    }
  }

  // advanceShortfallStages, then dueStage, on the simulated rows.
  for (const row of allRows()) {
    if (!row.open || !row.id) continue;
    const first = input.accepted.get(stageKey(row.id, row.reopenCount, 1));
    if (row.alertStage === 0 && row.firstAlertAcceptedAt === null && first) {
      out.stageAdvances.push({ id: row.id, from: 0, to: 1 });
      row.alertStage = 1;
      row.firstAlertAcceptedAt = first;
    }
    if (row.alertStage === 1 && input.accepted.get(stageKey(row.id, row.reopenCount, 2))) {
      out.stageAdvances.push({ id: row.id, from: 1, to: 2 });
      row.alertStage = 2;
    }
  }
  for (const row of allRows()) {
    if (!row.open) continue;
    const stage = dueStage({ alertStage: row.alertStage, firstAlertAcceptedAt: row.firstAlertAcceptedAt }, input.now);
    if (stage) {
      out.alertsDue.push({
        dedupeKey: row.id ? stageKey(row.id, row.reopenCount, stage) : `shortfall:(new ${JSON.stringify([row.amphoraReturnId, row.sku])}):open0:stage${stage}`,
        orderId: row.orderId,
        sku: row.sku,
        stage,
      });
    }
  }
  return out;
}

/** What settlement would make Shopify send, from the planned and the existing requests. */
export function settlementNotifications(preview: PreviewReport): SettlementNotification[] {
  const out: SettlementNotification[] = [];
  for (const order of preview.orders) {
    for (const s of order.submissions) {
      for (const op of s.newOps) {
        out.push({ order: order.order, submissionId: s.submissionId, kind: op.kind, members: op.members, notification: op.notification, source: "planned", state: null, correlationKey: op.correlationKey });
      }
    }
    for (const e of order.existing) {
      for (const op of e.ops) {
        out.push({ order: order.order, submissionId: e.submissionId, kind: op.kind, members: op.members, notification: op.notification, source: "existing", state: op.state, correlationKey: op.correlationKey });
      }
    }
  }
  return out;
}

export async function runReconciliation(sources: ReconcileSources, commit: string): Promise<ReconciliationReport> {
  const t0 = Date.now();
  const reads: SourceRead[] = [];
  const incomplete: string[] = [];
  const protectedVerdicts: ProtectedVerdict[] = [];
  async function read<T>(source: string, run: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
    const startedAt = new Date().toISOString();
    try {
      const value = await run();
      reads.push({ source, required: true, attempted: true, calls: 1, startedAt, finishedAt: new Date().toISOString(), complete: true, detail: null });
      return { ok: true, value };
    } catch (error) {
      // The report holds the safe shape only (review F9); the detail goes to the log.
      console.error(`[reconcile] ${source} failed:`, describeError(error));
      const safe = describeSafeError(safeErrorOf(source, error));
      reads.push({ source, required: true, attempted: true, calls: 1, startedAt, finishedAt: new Date().toISOString(), complete: false, detail: safe });
      incomplete.push(safe);
      return { ok: false };
    }
  }
  const report = (over: Partial<ReconciliationReport>): ReconciliationReport => ({
    status: incomplete.length ? "INCOMPLETE" : "COMPLETE",
    incompleteBecause: incomplete,
    generatedAt: sources.now().toISOString(),
    commit,
    config: sources.config,
    sources: reads,
    matchSets: null,
    autoApprove: null,
    sync: null,
    shortfalls: null,
    settlementNotifications: [],
    protected: protectedVerdicts,
    protectedRoster: null,
    autoApproveConflicts: [],
    timingsMs: { listing: 0, db: 0, shopifyBatch: 0, preview: 0, protected: 0, syncAndShortfall: 0, total: Date.now() - t0 },
    timingNotes: TIMING_NOTES,
    operationIdentity: OPERATION_IDENTITY,
    ...over,
  });

  // The listing's failure text is the reader's own (no record body, R5), so it is kept.
  const listingStarted = new Date().toISOString();
  let listingRead: ListingRead;
  try {
    listingRead = await sources.listing();
  } catch (error) {
    console.error("[reconcile] amphora-listing threw:", describeError(error));
    listingRead = { ok: false, failure: null as never };
    const safe = describeSafeError(safeErrorOf("amphora-listing", error));
    reads.push({ source: "amphora-listing", required: true, attempted: true, calls: 1, startedAt: listingStarted, finishedAt: new Date().toISOString(), complete: false, detail: safe });
    incomplete.push(safe);
  }
  if (!listingRead.ok && listingRead.failure) {
    const detail = describeListingFailure(listingRead.failure);
    reads.push({ source: "amphora-listing", required: true, attempted: true, calls: 1, startedAt: listingStarted, finishedAt: new Date().toISOString(), complete: false, detail });
    incomplete.push(`amphora-listing: ${detail}`);
  } else if (listingRead.ok) {
    reads.push({ source: "amphora-listing", required: true, attempted: true, calls: 1, startedAt: listingStarted, finishedAt: new Date().toISOString(), complete: true, detail: null });
  }
  const tListing = Date.now();
  if (!listingRead.ok) {
    // Every other source was needed and never read: listed as such, with no times.
    for (const source of [...TOP_LEVEL_SOURCES, ...ADMISSION_SOURCES.map((a) => `admission:${a}`), "db:operator-hold-roster"]) {
      reads.push({ source, required: true, attempted: false, calls: 0, startedAt: null, finishedAt: null, complete: false, detail: "not read: the listing failed" });
    }
    return report({ timingsMs: { listing: tListing - t0, db: 0, shopifyBatch: 0, preview: 0, protected: 0, syncAndShortfall: 0, total: Date.now() - t0 } });
  }
  const listing = listingRead;
  const { matches, conflicts } = matchReturnsToOrderIds(listing.records);
  const matchByOrderId = new Map(matches.map((m) => [m.orderId, m]));

  const outstandingRead = await read("db:outstanding-orders", sources.outstandingOrders);
  const rowsRead = await read("db:receipt-shortfalls", sources.shortfallRows);
  const outstanding = outstandingRead.ok ? outstandingRead.value : [];
  const rows = rowsRead.ok ? rowsRead.value : [];
  const outstandingIds = new Set(outstanding.map((o) => String(o.id)));
  const conflictOrderIds = conflicts.map((c) => c.orderId).filter((id): id is string => !!id);
  const openCaseOrderIds = rows.filter((r) => r.resolvedAt === null).map((r) => r.orderId);
  const toFetch = Array.from(new Set([...matches.map((m) => m.orderId), ...conflictOrderIds, ...openCaseOrderIds]));
  const byIdRead = await read("db:orders-by-id", () => sources.ordersByIds(toFetch));
  const byId = byIdRead.ok ? byIdRead.value : new Map<string, ReconcileOrder>();
  const unreadable = new Set(byIdRead.ok ? [] : toFetch);
  const acceptedRead = await read("db:ops-alerts", () =>
    sources.acceptedAlerts(rows.flatMap((r) => [stageKey(r.id, r.reopenCount, 1), stageKey(r.id, r.reopenCount, 2)]))
  );
  const shortfallOrders = [
    ...outstanding,
    ...Array.from(new Set(openCaseOrderIds.filter((id) => !outstandingIds.has(id))))
      .map((id) => byId.get(id))
      .filter((o): o is ReconcileOrder => !!o),
  ];
  for (const id of openCaseOrderIds) {
    if (!outstandingIds.has(id) && !byId.has(id)) incomplete.push(`open shortfall case on order ${id}: order not readable`);
  }
  const tDb = Date.now();
  const confirmed = (o: ReconcileOrder) => (o.products ?? []).filter((p) => p.confirmed === true);
  // Every identity asked of a batched Shopify read must come back, or is
  // counted missing (review F1): the helpers drop what Shopify did not return.
  const askedVariants = Array.from(
    new Set(shortfallOrders.flatMap((o) => confirmed(o).map((p) => String(p.variant_id).replace(/^gid:\/\/shopify\/ProductVariant\//, ""))))
  );
  const askedReturns = Array.from(
    new Set(shortfallOrders.flatMap((o) => confirmed(o).filter((p) => !p.refunded && p.return_id).map((p) => p.return_id!)))
  );
  const skusRead = await read("shopify:variant-skus", () => sources.variantSkus(askedVariants));
  const statusesRead = await read("shopify:return-statuses", () => sources.shopifyReturnStatuses(askedReturns));
  const skusById = skusRead.ok ? skusRead.value : {};
  const shopifyReturnStatus = statusesRead.ok ? statusesRead.value : {};
  const missing = (source: string, asked: string[], got: Record<string, string>, ok: boolean) => {
    if (!ok) return;
    const absent = asked.filter((id) => !(id in got));
    if (absent.length) {
      incomplete.push(`${source}: ${absent.length} of ${asked.length} asked not returned (${absent.join(", ")})`);
      const entry = reads.find((r) => r.source === source);
      if (entry) {
        entry.complete = false;
        entry.detail = `${absent.length} missing`;
      }
    }
  };
  missing("shopify:variant-skus", askedVariants, skusById, skusRead.ok);
  missing("shopify:return-statuses", askedReturns, shopifyReturnStatus, statusesRead.ok);
  const tShopify = Date.now();

  const now = sources.now();
  let autoApprove: PreviewReport | null = null;
  try {
    autoApprove = await sources.preview({ orders: outstanding, amphoraByOrderId: matchByOrderId, shopifyReturnStatus, skusById, now });
  } catch (error) {
    console.error("[reconcile] auto-approve preview failed:", describeError(error));
    incomplete.push(describeSafeError(safeErrorOf("auto-approve preview", error)));
  }
  if (autoApprove) {
    // Every outstanding order accounted for, none errored.
    const seen = new Set(autoApprove.orders.map((o) => o.orderId));
    for (const id of Array.from(outstandingIds)) if (!seen.has(id)) incomplete.push(`order ${id} not accounted for in the preview`);
    for (const o of autoApprove.orders) if (o.error) incomplete.push(`order ${o.orderId}: ${describeSafeError(o.error)}`);
    // Admission's own reads (Shopify return and paying order, Amphora stock),
    // from the typed gaps of EVERY outcome: the uncapped plan and the capped
    // forecast alike (review F1). Never from a hold reason's text.
    const outcomes = [
      ...autoApprove.orders.flatMap((o) => o.submissions.map((s) => ({ order: o.orderId, s }))),
      ...autoApprove.forecast.admissions.map((a) => ({ order: a.orderId, s: a.submission })),
    ];
    // Each admission source from the calls admission actually made (Codex
    // P2): the preview's call journal, one entry per call by its own
    // `callId` — never by object identity, and including calls whose
    // preparation later threw.
    const byCall = new Map(autoApprove.evidenceCalls.map((c) => [c.callId, c]));
    const measured = Array.from(byCall.values());
    for (const source of ADMISSION_SOURCES) {
      const calls = measured.filter((r) => r.source === source);
      // Completeness is the evidence each call obtained, as its source
      // classified it — not how the call ended (Codex P2): a proven invalid
      // payment root is complete evidence; a failed read is not.
      const incompleteCalls = calls.filter((c) => c.evidence !== "complete");
      const gaps = outcomes.filter((o) => o.s.gaps.some((g) => g.source === source));
      reads.push({
        source: `admission:${source}`,
        required: calls.length > 0,
        attempted: calls.length > 0,
        calls: calls.length,
        startedAt: calls.length ? calls.map((c) => c.startedAt).sort()[0] : null,
        finishedAt: calls.length ? calls.map((c) => c.finishedAt).sort().reverse()[0] : null,
        complete: gaps.length === 0 && incompleteCalls.length === 0,
        detail: [
          gaps.length ? `${gaps.length} outcome(s) without this evidence` : null,
          incompleteCalls.length ? `${incompleteCalls.length} call(s) without complete evidence` : null,
        ].filter(Boolean).join("; ") || (calls.length ? null : "no admission needed it"),
      });
    }
    const seenGap = new Set<string>();
    for (const { order, s } of outcomes) {
      for (const g of s.gaps) {
        // One line per (order, gap), keyed by the gap's structured identity.
        const key = JSON.stringify([order, g]);
        if (seenGap.has(key)) continue;
        seenGap.add(key);
        incomplete.push(`admission evidence ${g.gap}: ${describeGap(g)} (order ${order})`);
      }
    }
  }

  const tPreview = Date.now();

  // Hand-settled submissions, each read by its own ids (review F2), in their own
  // phase — and the file proven to cover the roster exactly (Codex P0-2).
  const rosterRead = await read("db:operator-hold-roster", sources.operatorHoldRoster);
  let protectedRoster: RosterVerdict | null = null;
  if (sources.protectedList === null) {
    incomplete.push("no --protected list given: the hand-settled submissions are not shown");
  } else {
    if (rosterRead.ok) {
      protectedRoster = judgeRoster(rosterRead.value, sources.protectedList);
      incomplete.push(...rosterProblems(protectedRoster));
    }
    for (const entry of sources.protectedList) {
      const evidence = await read(`db:protected-submission ${entry.submissionId}`, () => sources.readProtected(entry));
      if (!evidence.ok) continue;
      const verdict = judgeProtection(entry, evidence.value);
      protectedVerdicts.push(verdict);
      for (const p of verdict.problems) incomplete.push(`protected submission ${entry.submissionId}: ${p}`);
    }
  }
  const tProtected = Date.now();
  const sync = sizeSync(matches, conflicts, byId, unreadable, now);
  for (const e of sync.errors) incomplete.push(`sync ${e.amphoraReturnId}: ${e.error}`);
  const shortfalls = simulateShortfalls({
    orders: shortfallOrders,
    matchByOrderId,
    skusById,
    shopifyReturnStatus,
    rows,
    accepted: acceptedRead.ok ? acceptedRead.value : new Map(),
    now,
  });
  for (const e of shortfalls.errors) incomplete.push(`shortfall ${e.orderId}: ${describeSafeError(e.error)}`);
  const tDone = Date.now();

  return report({
    protectedRoster,
    matchSets: diffMatchSets(listing),
    autoApprove,
    sync,
    shortfalls,
    settlementNotifications: autoApprove ? settlementNotifications(autoApprove) : [],
    autoApproveConflicts: autoApproveReportableConflicts(conflicts, outstandingIds).map((c) => ({
      kind: c.kind,
      amphoraId: c.amphoraId,
      orderId: c.orderId,
      dedupeKey: matchConflictAlert(c).dedupeKey,
    })),
    timingsMs: {
      listing: tListing - t0,
      db: tDb - tListing,
      shopifyBatch: tShopify - tDb,
      preview: tPreview - tShopify,
      protected: tProtected - tPreview,
      syncAndShortfall: tDone - tProtected,
      total: tDone - t0,
    },
  });
}
