import { describe, expect, it, vi } from "vitest";

// Plan 2026-12-14, "Reconciliation": the report's logic with every source
// mocked. Never run against production here; fixtures are synthetic.

vi.mock("server-only", () => ({}));
// The sweep module (for dueStage) imports the DB and the outbox; nothing here may reach them.
vi.mock("@/db/drizzle", () => ({ default: {}, writeDb: () => { throw new Error("no writes"); } }));
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlerts: () => { throw new Error("no alerts"); } }));
vi.mock("@/db/queries", () => ({}));

import { runReconciliation, simulateShortfalls, type ReconcileSources, type ReconcileOrder } from "@/lib/server/amphoraReconciliation";
import type { ListedReturn } from "@/lib/server/amphoraListing";
import type { PreviewReport, SubmissionPreview } from "@/lib/server/autoApprovePreview";
import { FORECAST_BASIS } from "@/lib/autoApproveCap";

const NOW = new Date("2026-12-14T12:00:00Z");

const ret = (orderId: string, over: Partial<ListedReturn> = {}): ListedReturn => ({
  id: `RET ${orderId}1`,
  order_id: `SHP ${orderId}`,
  external_id: orderId,
  internal_status: "RECEIVED",
  name: `#${orderId}`,
  carrier: "UPS",
  carrier_number: `1Z${orderId}`,
  carrier_url: null,
  time: "2026-12-01T09:00:00",
  time_approved: null,
  time_received: null,
  time_processed: "2026-12-05T09:00:00",
  time_carrier_delivered: null,
  items: [{ sku: `SKU${orderId}`, product_id: null, quantity: "1", quantity_received: "1" }],
  ...over,
});

const order = (id: string, over: Partial<ReconcileOrder> = {}): ReconcileOrder => ({
  id,
  orderNumber: `#${id}`,
  shippingCountry: "France",
  returnStatus: "TRAVELLING",
  locator: `1Z${id}`,
  lastTrackingKey: null,
  lastTrackingLocator: null,
  returnMethod: "COLLECTION",
  products: [{ id: Number(id) * 10, variant_id: `${id}`, quantity: 1, return_id: `gid://shopify/Return/${id}`, refunded: false, confirmed: true }],
  ...over,
});

const emptyPreview = (orders: ReconcileOrder[]): PreviewReport => ({
  evidenceCalls: [],
  orders: orders.map((o) => ({
    order: String(o.orderNumber), orderId: String(o.id), gate: { settle: false, reason: "no-amphora-record" },
    amphoraReturnId: null, existing: [], submissions: [], error: null,
  })),
  forecast: {
    cap: 25, capped: false, admissions: [], lines: 0, notReached: [],
    basis: FORECAST_BASIS,
  },
  totals: { evaluated: orders.length, gateYes: 0, plannedLines: 0, forecastLines: 0, held: {}, errors: 0 },
});

const WINDOW = { startedAt: "2026-12-14T12:00:01.000Z", finishedAt: "2026-12-14T12:00:02.000Z" };
/** A preview outcome; typed evidence gaps go in `gaps`, admission's measured reads in `reads`. */
const outcome = (over: Partial<SubmissionPreview>): SubmissionPreview => ({
  source: "persisted", submissionId: "s1", requested: [1000], expanded: [1000], basket: [1000], outcome: "plan",
  heldReason: null, stockShort: null, stockSimulated: false, newOps: [], gaps: [], reads: [], simulatedEarlier: [], acceptedDemand: [], ...over,
});

function sources(over: Partial<ReconcileSources> & { pages?: ListedReturn[][]; orders?: ReconcileOrder[] } = {}): ReconcileSources {
  const pages = over.pages ?? [[]];
  const records = pages.flat();
  const pageOf = new Map<string, number>();
  pages.forEach((p, i) => p.forEach((r) => pageOf.has(r.id) || pageOf.set(r.id, i + 1)));
  const orders = over.orders ?? [];
  return {
    listing: async () => ({ ok: true, records, pages: pages.length, rawCount: records.length, duplicates: 0, pageOf }),
    outstandingOrders: async () => orders,
    ordersByIds: async (ids) => new Map(orders.filter((o) => ids.includes(String(o.id))).map((o) => [String(o.id), o])),
    variantSkus: async (ids) => Object.fromEntries(ids.map((id) => [id, `SKU${id}`])),
    shopifyReturnStatuses: async (ids) => Object.fromEntries(ids.map((id) => [id, "OPEN"])),
    shortfallRows: async () => [],
    acceptedAlerts: async () => new Map(),
    preview: async (input) => emptyPreview(input.orders),
    now: () => NOW,
    config: { cap: 25, graceDays: 2 },
    protectedList: [],
    readProtected: async () => { throw new Error("no protected entry expected"); },
    operatorHoldRoster: async () => [],
    ...over,
  };
}

describe("reconciliation — page 1 vs every page, from one traversal", () => {
  it("lists a page-2 match as added and a page-2 contradiction as a withdrawn match plus an added conflict", async () => {
    const report = await runReconciliation(
      sources({
        pages: [
          [ret("100"), ret("200")],
          [ret("300"), ret("9", { id: "RET 92", order_id: "SHP 9", external_id: "200" })],
        ],
      }),
      "abc123"
    );

    expect(report.matchSets).toMatchObject({
      page1: { records: 2, matches: 2, conflicts: 0 },
      full: { records: 4, pages: 2, matches: 2 },
      added: [{ orderId: "300", amphoraReturnId: "RET 3001" }],
      changed: [],
      withdrawn: [{ orderId: "200", amphoraReturnId: "RET 2001" }],
    });
    expect(report.matchSets!.conflictsAdded.map((c) => c.amphoraId)).toEqual(["RET 92"]);
    expect(report.matchSets!.conflictsWithdrawn).toEqual([]);
    expect(report.commit).toBe("abc123");
  });

  it("an unreadable listing makes the report INCOMPLETE with no sections", async () => {
    const report = await runReconciliation(
      sources({
        listing: async () => ({
          ok: false,
          failure: { kind: "http", status: 503, code: null, path: "/returns", page: 2, detail: "503", tenant: "Shameless", caller: "reconcile-amphora-listing" } as any,
        }),
      }),
      "abc"
    );
    expect(report.status).toBe("INCOMPLETE");
    expect(report.incompleteBecause[0]).toMatch(/^amphora-listing: GET \/returns page 2/);
    expect(report.matchSets).toBeNull();
    expect(report.autoApprove).toBeNull();
    expect(report.sources.map((s) => [s.source, s.attempted, s.complete])).toEqual([
      ["amphora-listing", true, false],
      ["db:outstanding-orders", false, false],
      ["db:receipt-shortfalls", false, false],
      ["db:orders-by-id", false, false],
      ["db:ops-alerts", false, false],
      ["shopify:variant-skus", false, false],
      ["shopify:return-statuses", false, false],
      ["admission:shopify-return", false, false],
      ["admission:shopify-paying-order", false, false],
      ["admission:db-payment-root", false, false],
      ["admission:amphora-stock", false, false],
      ["db:operator-hold-roster", false, false],
    ]);
    expect(report.sources.filter((s) => !s.attempted).every((s) => s.startedAt === null && s.finishedAt === null)).toBe(true);
  });
});

describe("reconciliation — completeness", () => {
  it("COMPLETE lists every source; one no admission read has no times at all (Codex P2: never fabricated)", async () => {
    const report = await runReconciliation(sources({ pages: [[ret("100")]], orders: [order("100")] }), "abc");
    expect(report.status).toBe("COMPLETE");
    expect(report.sources.map((s) => s.source)).toEqual([
      "amphora-listing",
      "db:outstanding-orders",
      "db:receipt-shortfalls",
      "db:orders-by-id",
      "db:ops-alerts",
      "shopify:variant-skus",
      "shopify:return-statuses",
      "admission:shopify-return",
      "admission:shopify-paying-order",
      "admission:db-payment-root",
      "admission:amphora-stock",
      "db:operator-hold-roster",
    ]);
    for (const s of report.sources.filter((x) => !x.source.startsWith("admission:"))) {
      expect([s.source, s.required, s.attempted, s.calls]).toEqual([s.source, true, true, 1]);
      expect(Date.parse(s.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(s.startedAt!));
    }
    // The stub preview made no admission read: nothing required, nothing attempted, no window.
    for (const s of report.sources.filter((x) => x.source.startsWith("admission:"))) {
      expect(s).toEqual({ source: s.source, required: false, attempted: false, calls: 0, startedAt: null, finishedAt: null, complete: true, detail: "no admission needed it" });
    }
    expect(Object.keys(report.timingsMs)).toEqual(["listing", "db", "shopifyBatch", "preview", "protected", "syncAndShortfall", "total"]);
    expect(report.timingNotes.db).toMatch(/one query per id run sequentially/);
    expect(report.operationIdentity.plannedIds).toMatch(/random id/);
  });

  it("an order the preview did not account for, or one that errored, makes it INCOMPLETE", async () => {
    const report = await runReconciliation(
      sources({
        orders: [order("100"), order("200")],
        preview: async (input) => {
          const p = emptyPreview(input.orders.slice(0, 1));
          p.orders[0].error = { source: "preview:order", class: "Error", status: null };
          return p;
        },
      }),
      "abc"
    );
    expect(report.status).toBe("INCOMPLETE");
    expect(report.incompleteBecause).toEqual(["order 200 not accounted for in the preview", "order 100: preview:order: Error"]);
  });

  it("a Shopify read failure, or Amphora stock unreadable inside admission, makes it INCOMPLETE", async () => {
    const report = await runReconciliation(
      sources({
        orders: [order("100")],
        shopifyReturnStatuses: async () => { throw new Error("HTTP error! status: 502"); },
        preview: async (input) => {
          const p = emptyPreview(input.orders);
          p.orders[0].submissions = [outcome({
            outcome: "held", expanded: [1000], heldReason: "stock-unreadable:amphora-http:503",
            gaps: [{ source: "amphora-stock", variants: ["gid://shopify/ProductVariant/7"], gap: "unreadable", failure: { kind: "amphora-http", status: 503 } }],
          })];
          return p;
        },
      }),
      "abc"
    );
    expect(report.incompleteBecause).toEqual([
      "shopify:return-statuses: Error",
      "admission evidence unreadable: amphora-stock amphora-http:503 for gid://shopify/ProductVariant/7 (order 100)",
    ]);
    expect(report.sources.find((s) => s.source === "admission:amphora-stock")!.complete).toBe(false);
  });

  it("review F1: a Shopify return admission could not read is INCOMPLETE — from the typed gap, whatever the reason text says", async () => {
    const report = await runReconciliation(
      sources({
        orders: [order("100")],
        preview: async (input) => {
          const p = emptyPreview(input.orders);
          p.orders[0].gate = { settle: true, lines: [1000] };
          const call = { callId: "call-1", source: "shopify-return" as const, asked: ["gid://shopify/Return/100"], ...WINDOW, outcome: "answered" as const, evidence: "complete" as const };
          p.orders[0].submissions = [outcome({
            outcome: "held", heldReason: "(any text)",
            gaps: [{ source: "shopify-return", id: "gid://shopify/Return/100", gap: "unreadable" }],
            reads: [call],
          })];
          p.evidenceCalls = [call];
          return p;
        },
      }),
      "abc"
    );
    expect(report.status).toBe("INCOMPLETE");
    expect(report.incompleteBecause).toEqual(["admission evidence unreadable: shopify-return gid://shopify/Return/100 (order 100)"]);
    expect(report.sources.find((s) => s.source === "admission:shopify-return")).toMatchObject({
      required: true, attempted: true, calls: 1, complete: false, startedAt: WINDOW.startedAt, finishedAt: WINDOW.finishedAt,
    });
  });

  it("review F1: a gap only in the capped forecast still makes it INCOMPLETE", async () => {
    const report = await runReconciliation(
      sources({
        orders: [order("100")],
        preview: async (input) => {
          const p = emptyPreview(input.orders);
          p.forecast.admissions = [{ order: "#100", orderId: "100", requested: [1000], countsLines: 0, existingExecution: { ready: [], afterPredecessor: [], dependencyBlocked: [], refused: [] }, submission: outcome({
            outcome: "held", heldReason: "x",
            gaps: [{ source: "shopify-paying-order", id: "100", gap: "unreadable" }],
          }) }];
          return p;
        },
      }),
      "abc"
    );
    expect(report.incompleteBecause).toEqual(["admission evidence unreadable: shopify-paying-order 100 (order 100)"]);
  });

  it("review F1: every Shopify id asked of a batch read must come back, or the report is INCOMPLETE", async () => {
    const report = await runReconciliation(
      sources({
        orders: [order("100"), order("200")],
        variantSkus: async () => ({ "100": "SKU100" }),
        shopifyReturnStatuses: async () => ({ "gid://shopify/Return/100": "OPEN" }),
      }),
      "abc"
    );
    expect(report.status).toBe("INCOMPLETE");
    expect(report.incompleteBecause).toEqual([
      "shopify:variant-skus: 1 of 2 asked not returned (200)",
      "shopify:return-statuses: 1 of 2 asked not returned (gid://shopify/Return/200)",
    ]);
    expect(report.sources.find((s) => s.source === "shopify:variant-skus")!.complete).toBe(false);
  });
});

describe("reconciliation — the auto-approve route's own conflict selection (review F10)", () => {
  it("lists a conflict on an owed order, and not one on an order nobody owes", async () => {
    const report = await runReconciliation(
      sources({
        // Two records Amphora made itself (no external_id) for each order:
        // reported only where the order is owed a settlement.
        pages: [[
          ret("100", { external_id: null }), ret("100", { id: "RET 1002", external_id: null }),
          ret("300", { external_id: null }), ret("300", { id: "RET 3002", external_id: null }),
        ]],
        orders: [order("100")],
      }),
      "abc"
    );
    expect(report.autoApproveConflicts).toEqual([
      { kind: "ambiguous-order", amphoraId: "SHP 100", orderId: "100", dedupeKey: "match-conflict:SHP 100" },
    ]);
  });
});

const rosterHold = (submissionId: string, holdId: string, over: Record<string, unknown> = {}) => ({
  holdId, submissionId, createdAt: "2026-12-01T10:00:00.000Z", resolution: "manual" as const, resolvedAt: "2026-12-02T10:00:00.000Z", ...over,
});

describe("reconciliation — hand-settled submissions from --protected (review F2)", () => {
  const SUB = "6fb5aa4c-0000-4000-8000-000000000001";
  const HOLD = "11111111-0000-4000-8000-000000000002";
  const good = {
    submission: { id: SUB, orderId: "900", state: "accepted", holder: "manual" },
    hold: { id: HOLD, submissionId: SUB, cause: "manual", resolution: "manual" as const, resolvedAt: "2026-12-14T10:00:00.000Z", takenAt: "2026-12-14T09:00:00.000Z" },
    lines: [{ productsorderId: 9001, refunded: true }],
    admission: { kind: "held", holdId: HOLD, reason: `resolved-by-hand:${HOLD}` },
  };

  it("without a --protected list the report is INCOMPLETE", async () => {
    const report = await runReconciliation(sources({ protectedList: null }), "abc");
    expect(report.status).toBe("INCOMPLETE");
    expect(report.incompleteBecause).toEqual(["no --protected list given: the hand-settled submissions are not shown"]);
  });

  it("a protected submission absent from the outstanding orders is read by its own ids and shown", async () => {
    const asked: string[] = [];
    const report = await runReconciliation(
      sources({
        orders: [], // the hand settlement marked its rows refunded: the outstanding query no longer returns it
        protectedList: [{ submissionId: SUB, expectedHoldId: HOLD }],
        readProtected: async (e) => { asked.push(e.submissionId); return good; },
        operatorHoldRoster: async () => [rosterHold(SUB, HOLD)],
      }),
      "abc"
    );
    expect(asked).toEqual([SUB]);
    expect(report.status).toBe("COMPLETE");
    expect(report.protected).toEqual([{ submissionId: SUB, expectedHoldId: HOLD, evidence: good, problems: [] }]);
    expect(report.sources.map((r) => r.source)).toContain(`db:protected-submission ${SUB}`);
  });

  it("unexpected evidence (an open hold) or a failed read makes it INCOMPLETE", async () => {
    const open = { ...good, hold: { ...good.hold, resolution: null, resolvedAt: null } };
    const report = await runReconciliation(
      sources({
        protectedList: [{ submissionId: SUB, expectedHoldId: HOLD }, { submissionId: "22222222-0000-4000-8000-000000000003", expectedHoldId: HOLD }],
        operatorHoldRoster: async () => [rosterHold(SUB, HOLD), rosterHold("22222222-0000-4000-8000-000000000003", HOLD)],
        readProtected: async (e) => {
          if (e.submissionId !== SUB) throw new Error("connection reset");
          return open;
        },
      }),
      "abc"
    );
    expect(report.incompleteBecause).toEqual([
      `protected submission ${SUB}: hold not resolved by hand (resolution none)`,
      "db:protected-submission 22222222-0000-4000-8000-000000000003: Error",
    ]);
  });
});

describe("reconciliation — errors never carry response bodies or messages (review F9)", () => {
  it("a source that throws an HTTP error with customer data in its body and message reports only source, class and status", async () => {
    const leaky = Object.assign(new Error("lookup failed for ana@example.test"), {
      name: "AxiosError",
      response: { status: 500, data: { customer: { email: "ana@example.test", address: "Calle Secreta 1" } } },
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const report = await runReconciliation(
      sources({
        orders: [order("100")],
        shopifyReturnStatuses: async () => { throw leaky; },
        preview: async () => { throw leaky; },
      }),
      "abc"
    );
    err.mockRestore();
    const text = JSON.stringify(report);
    expect(text).not.toContain("ana@example.test");
    expect(text).not.toContain("Calle Secreta");
    expect(report.incompleteBecause).toEqual(["shopify:return-statuses: AxiosError (HTTP 500)", "auto-approve preview: AxiosError (HTTP 500)"]);
  });
});

describe("reconciliation — amphora-sync sizing (informational, for F-D)", () => {
  it("applies the sync's ownership checks, then counts decideWebhookActions by return, milestone and kind", async () => {
    const report = await runReconciliation(
      sources({
        pages: [[
          ret("100"),                                                   // ours, TRAVELLING → RECEIVED
          ret("200"),                                                   // domestic: skipped
          ret("300", { external_id: null }),                            // orphan with no confirmed line: skipped
          ret("400", { internal_status: "APROVED", carrier_number: "1ZNEW" }), // carrier arrives
          ret("500"),                                                   // no order row; ours → unknown-order alert
        ]],
        orders: [
          order("100"),
          order("200", { shippingCountry: "Spain" }),
          order("300", { products: [{ id: 3000, variant_id: "300", quantity: 1, confirmed: false }] }),
          order("400", { locator: null, returnStatus: "PENDING" }),
        ],
      }),
      "abc"
    );
    const sync = report.sync!;
    expect(sync.skipped).toEqual({ noOrder: 1, domestic: 1, unknownCountry: 0, orphanNoConfirmedLine: 1 });
    expect(sync.unknownOrderAlerts).toEqual(["RET 5001"]);
    expect(sync.changes.map((c) => [c.orderId, c.from, c.to, c.emails])).toEqual([
      ["100", "TRAVELLING", "RECEIVED", ["returnReceived"]],
      ["400", "PENDING", "APROVED", ["collectionScheduled"]],
    ]);
    expect(sync.emailsByKind).toEqual({ collectionScheduled: 1, returnReceived: 1, trackingInTransit: 0, trackingProblem: 0 });
    expect(sync.byMilestone).toEqual({ RECEIVED: 1, APROVED: 1 });
  });
});

describe("reconciliation — receipt shortfalls simulated, with stage progression", () => {
  const shortRet = (id: string) => ret(id, { items: [{ sku: `SKU${id}`, product_id: null, quantity: "1", quantity_received: "0" }] });
  const row = (over: Record<string, unknown>) => ({
    id: "row-1", amphoraReturnId: "RET 1001", orderId: "100", sku: "SKU100", shopifyReturnIds: [],
    declaredQty: 1, receivedQty: 0, firstSeenAt: new Date("2026-12-01"), lastSeenAt: new Date("2026-12-01"),
    resolvedAt: null, alertStage: 0, firstAlertAcceptedAt: null, reopenCount: 0, ...over,
  }) as any;

  it("opens a new case and owes its stage-1 alert; an accepted stage-1 alert 8 days old advances and owes stage 2", async () => {
    const report = await runReconciliation(
      sources({
        pages: [[shortRet("100"), shortRet("200")]],
        orders: [order("100"), order("200")],
        shortfallRows: async () => [row({})],
        acceptedAlerts: async (keys) => {
          expect(keys).toContain("shortfall:row-1:open0:stage1");
          return new Map([["shortfall:row-1:open0:stage1", new Date("2026-12-06T00:00:00Z")]]);
        },
      }),
      "abc"
    );
    const s = report.shortfalls!;
    expect(s.wouldOpen).toEqual([{ amphoraReturnId: "RET 2001", orderId: "200", sku: "SKU200", declared: 1, received: 0 }]);
    expect(s.stillOpen).toEqual([{ id: "row-1", amphoraReturnId: "RET 1001", orderId: "100", sku: "SKU100" }]);
    expect(s.stageAdvances).toEqual([{ id: "row-1", from: 0, to: 1 }]);
    expect(s.alertsDue).toEqual([
      { dedupeKey: "shortfall:row-1:open0:stage2", orderId: "100", sku: "SKU100", stage: 2 },
      { dedupeKey: 'shortfall:(new ["RET 2001","SKU200"]):open0:stage1', orderId: "200", sku: "SKU200", stage: 1 },
    ]);
  });

  it("reopens a resolved case seen short again, and resolves an open case whose count is now right", async () => {
    const report = await runReconciliation(
      sources({
        pages: [[shortRet("100"), ret("200")]],
        orders: [order("100"), order("200")],
        shortfallRows: async () => [
          row({ resolvedAt: new Date("2026-12-10"), alertStage: 1, reopenCount: 0 }),
          row({ id: "row-2", amphoraReturnId: "RET 2001", orderId: "200", sku: "SKU200" }),
        ],
      }),
      "abc"
    );
    const s = report.shortfalls!;
    expect(s.wouldReopen).toEqual([{ id: "row-1", amphoraReturnId: "RET 1001", orderId: "100", sku: "SKU100", reopenCount: 1 }]);
    expect(s.wouldResolve).toEqual([{ id: "row-2", amphoraReturnId: "RET 2001", orderId: "200", sku: "SKU200", why: "count-corrected" }]);
    expect(s.alertsDue.map((a) => a.dedupeKey)).toEqual(["shortfall:row-1:open1:stage1"]);
  });
});

describe("reconciliation — settlement notification intent", () => {
  it("lists planned and existing requests with their notification intent", async () => {
    const report = await runReconciliation(
      sources({
        orders: [order("100")],
        preview: async (input) => {
          const p = emptyPreview(input.orders);
          p.orders[0].submissions = [outcome({
            newOps: [{ kind: "process_refund", members: [1000], amountCents: 4500, currency: "EUR", after: null, scopeKey: "money:s1:1000", notification: "notifies",
              correlationKey: "s1|process_refund|1000|4500|EUR" }],
          })];
          p.orders[0].existing = [{ submissionId: "s1", submissionState: "accepted", historical: false, ops: [{
            id: "op-1", kind: "exchange_order", members: [1001], amountCents: 0, currency: "EUR", after: null, scopeKey: "exchange:s1:1001",
            notification: "notifies", state: "done", dispatchedAt: null, effectRef: "gid://shopify/Order/1", readiness: "not-runnable",
            eligibility: { blockingHolds: [], holder: null, legacyShape: false }, execution: "not-claimable", refusal: null,
            correlationKey: "s1|exchange_order|1001|0|EUR",
          }] }];
          return p;
        },
      }),
      "abc"
    );
    expect(report.settlementNotifications).toEqual([
      { order: "#100", submissionId: "s1", kind: "process_refund", members: [1000], notification: "notifies", source: "planned", state: null,
        correlationKey: "s1|process_refund|1000|4500|EUR" },
      { order: "#100", submissionId: "s1", kind: "exchange_order", members: [1001], notification: "notifies", source: "existing", state: "done",
        correlationKey: "s1|exchange_order|1001|0|EUR" },
    ]);
  });
});

describe("scripts/reconcile-amphora-listing.ts (smoke, every source mocked)", () => {
  it("writes one report under .reconcile/ with mode 0600, and exits 1 when INCOMPLETE", async () => {
    vi.resetModules();
    const written: Array<{ path: string; data: string; opts: any }> = [];
    const dirs: Array<{ path: string; opts: any }> = [];
    vi.doMock("node:fs", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      mkdirSync: (path: string, opts: any) => void dirs.push({ path, opts }),
      writeFileSync: (path: string, data: string, opts: any) => void written.push({ path, data, opts }),
    }));
    vi.doMock("dotenv/config", () => ({}));
    vi.doMock("@/db/drizzle", () => ({
      default: { select: () => ({ from: () => ({ where: async () => [], then: (r: any) => r([]) }) }) },
    }));
    vi.doMock("@/db/queries", () => ({
      getOrdersWithUnsettledReturns: async () => [],
      getOrderByIdFresh: async () => null,
      getVariantSkusByIds: async () => ({}),
      getReturnStatusesByIds: async () => ({}),
      getProducts: async () => [],
      readVariantFacts: async () => new Map(),
    }));
    vi.doMock("@/db/fees", () => ({ readFeeTable: async () => ({}), getFeeTable: async () => ({}) }));
    vi.doMock("@/lib/server/autoApprovePreview", () => ({ previewAutoApprove: async () => emptyPreview([]) }));
    vi.doMock("@/lib/server/amphoraListing", async (importOriginal) => ({
      ...(await importOriginal<any>()),
      readAmphoraReturns: async () => ({
        ok: false,
        failure: { kind: "deadline", page: 2, detail: "budget spent", tenant: "Shameless", caller: "reconcile-amphora-listing" },
      }),
    }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.exitCode = undefined;
    // Review F3: zero is a value the cron honours (no grace, cap 0); the report must say so.
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "0");
    vi.stubEnv("AUTO_APPROVE_GRACE_DAYS", "0");

    await (await import("../scripts/reconcile-amphora-listing")).done;
    vi.unstubAllEnvs();

    expect(dirs).toEqual([{ path: expect.stringMatching(/\/\.reconcile$/), opts: { recursive: true, mode: 0o700 } }]);
    expect(written).toHaveLength(1);
    expect(written[0].path).toMatch(/\/\.reconcile\/amphora-listing-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/);
    expect(written[0].opts).toEqual({ mode: 0o600 });
    expect(JSON.parse(written[0].data)).toMatchObject({ status: "INCOMPLETE", matchSets: null, config: { cap: 0, graceDays: 0 } });
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    log.mockRestore();
  });
});

describe("parseProtectedList — the --protected file (review F2)", () => {
  it("accepts {submissionId, expectedHoldId} entries, hold id null when not known yet", async () => {
    const { parseProtectedList } = await import("@/lib/server/protectedSubmissions");
    const e = { submissionId: "6fb5aa4c-0000-4000-8000-000000000001", expectedHoldId: null };
    expect(parseProtectedList([e])).toEqual([e]);
  });

  it("canonicalizes ids at the boundary: an upper-case file entry is judged protected against the database's lower-case ids (Codex section 5)", async () => {
    const { parseProtectedList, judgeProtection } = await import("@/lib/server/protectedSubmissions");
    const sub = "6fb5aa4c-0000-4000-8000-00000000000a";
    const hold = "11111111-0000-4000-8000-00000000000b";
    const [entry] = parseProtectedList([{ submissionId: sub.toUpperCase(), expectedHoldId: hold.toUpperCase() }]);
    expect(entry).toEqual({ submissionId: sub, expectedHoldId: hold });
    const verdict = judgeProtection(entry, {
      submission: { id: sub, orderId: "900", state: "accepted", holder: "manual" },
      hold: { id: hold, submissionId: sub, cause: "operator", resolution: "manual", resolvedAt: "2026-12-01T00:00:00Z", takenAt: "2026-12-01T00:00:00Z" },
      lines: [{ productsorderId: 1, refunded: true }],
      admission: { kind: "held", holdId: hold, reason: `resolved-by-hand:${hold}` },
    });
    expect(verdict.problems).toEqual([]);
  });

  it("refuses an empty list, a non-uuid id, an unknown key and a submission listed twice", async () => {
    const { parseProtectedList } = await import("@/lib/server/protectedSubmissions");
    const id = "6fb5aa4c-0000-4000-8000-000000000001";
    expect(() => parseProtectedList([])).toThrow();
    expect(() => parseProtectedList([{ submissionId: "6fb5aa4c", expectedHoldId: null }])).toThrow();
    expect(() => parseProtectedList([{ submissionId: id, expectedHoldId: null, name: "Jessica" }])).toThrow();
    expect(() => parseProtectedList([{ submissionId: id, expectedHoldId: null }, { submissionId: id.toUpperCase(), expectedHoldId: null }])).toThrow(/twice/);
  });
});

describe("reconciliation — source inventory: every source is read, and each one's failure is propagated (review section 4)", () => {
  const SUB = "6fb5aa4c-0000-4000-8000-000000000001";
  const HOLD = "11111111-0000-4000-8000-000000000002";
  const evidence = {
    submission: { id: SUB, orderId: "900", state: "accepted", holder: "manual" },
    hold: { id: HOLD, submissionId: SUB, cause: "manual", resolution: "manual" as const, resolvedAt: "2026-12-14T10:00:00.000Z", takenAt: null },
    lines: [{ productsorderId: 9001, refunded: true }],
    admission: { kind: "held", holdId: HOLD, reason: "x" },
  };
  const SOURCES = [
    ["listing", "amphora-listing: Error"],
    ["outstandingOrders", "db:outstanding-orders: Error"],
    ["shortfallRows", "db:receipt-shortfalls: Error"],
    ["ordersByIds", "db:orders-by-id: Error"],
    ["acceptedAlerts", "db:ops-alerts: Error"],
    ["variantSkus", "shopify:variant-skus: Error"],
    ["shopifyReturnStatuses", "shopify:return-statuses: Error"],
    ["preview", "auto-approve preview: Error"],
    ["readProtected", `db:protected-submission ${SUB}: Error`],
    ["operatorHoldRoster", "db:operator-hold-roster: Error"],
  ] as const;
  const counted = () => {
    const n: Record<string, number> = {};
    const base = sources({
      pages: [[ret("100")]],
      orders: [order("100")],
      protectedList: [{ submissionId: SUB, expectedHoldId: HOLD }],
      readProtected: async () => evidence,
      operatorHoldRoster: async () => [rosterHold(SUB, HOLD)],
    });
    const wrapped: any = { ...base };
    for (const [key] of SOURCES) {
      const fn = (base as any)[key];
      wrapped[key] = (...args: unknown[]) => {
        n[key] = (n[key] ?? 0) + 1;
        return fn(...args);
      };
    }
    return { n, wrapped: wrapped as ReconcileSources };
  };

  it("a COMPLETE run read every source", async () => {
    const { n, wrapped } = counted();
    const report = await runReconciliation(wrapped, "abc");
    expect(report.status).toBe("COMPLETE");
    for (const [key] of SOURCES) expect([key, n[key] ?? 0]).toEqual([key, expect.any(Number)]);
    expect(SOURCES.filter(([key]) => !n[key]).map(([key]) => key)).toEqual([]);
  });

  it.each(SOURCES)("a failing %s makes the report INCOMPLETE, naming it", async (key, why) => {
    const { wrapped } = counted();
    (wrapped as any)[key] = async () => { throw new Error("boom with ana@example.test"); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const report = await runReconciliation(wrapped, "abc");
    expect(report.status).toBe("INCOMPLETE");
    expect(report.incompleteBecause).toContain(why);
    expect(JSON.stringify(report)).not.toContain("ana@example.test");
  });
});

describe("reconciliation — source timings are the calls actually made (Codex P2)", () => {
  const call = (callId: string, source: "shopify-return" | "amphora-stock", asked: string, startedAt: string, finishedAt: string) =>
    ({ callId, source, asked: [asked], startedAt, finishedAt, outcome: "answered" as const, evidence: "complete" as const });
  const a = call("call-a", "shopify-return", "gid://shopify/Return/100", "2026-12-14T12:00:01.000Z", "2026-12-14T12:00:02.000Z");
  const b = call("call-b", "amphora-stock", "gid://shopify/ProductVariant/7", "2026-12-14T12:00:03.000Z", "2026-12-14T12:00:05.000Z");
  const c = call("call-c", "shopify-return", "gid://shopify/Return/200", "2026-12-14T12:00:04.000Z", "2026-12-14T12:00:06.000Z");
  /** A preview whose forecast reuses order 100's outcome; the journal lists each call once. */
  const twoOrders = (input: { orders: ReconcileOrder[] }) => {
    const p = emptyPreview(input.orders);
    const shared = outcome({ reads: [a, b] });
    p.orders[0].submissions = [shared];
    p.orders[1].submissions = [outcome({ reads: [c] })];
    p.forecast.admissions = [{ order: "#100", orderId: "100", requested: [1000], countsLines: 1, existingExecution: { ready: [], afterPredecessor: [], dependencyBlocked: [], refused: [] }, submission: shared }];
    p.evidenceCalls = [a, b, c];
    return p;
  };
  const by = (report: Awaited<ReturnType<typeof runReconciliation>>, name: string) => report.sources.find((s) => s.source === name)!;

  it("each admission source aggregates its own measured calls, once each even when the forecast reuses an outcome", async () => {
    const report = await runReconciliation(sources({ orders: [order("100"), order("200")], preview: async (input) => twoOrders(input) }), "abc");
    expect(by(report, "admission:shopify-return")).toMatchObject({ required: true, attempted: true, calls: 2, startedAt: a.startedAt, finishedAt: c.finishedAt, complete: true });
    expect(by(report, "admission:amphora-stock")).toMatchObject({ calls: 1, startedAt: b.startedAt, finishedAt: b.finishedAt });
    expect(by(report, "admission:shopify-paying-order")).toMatchObject({ required: false, attempted: false, calls: 0, startedAt: null, finishedAt: null });
  });

  it("a serialized (JSON round-tripped) preview reports the same calls: identity is the call id, never the object", async () => {
    const report = await runReconciliation(
      sources({ orders: [order("100"), order("200")], preview: async (input) => JSON.parse(JSON.stringify(twoOrders(input))) }),
      "abc"
    );
    expect(by(report, "admission:shopify-return")).toMatchObject({ calls: 2, complete: true });
    expect(by(report, "admission:amphora-stock")).toMatchObject({ calls: 1 });
  });

  it("two distinct calls with identical timestamps and ids asked are two calls", async () => {
    const twin = { ...a, callId: "call-a2" };
    const report = await runReconciliation(
      sources({
        orders: [order("100")],
        preview: async (input) => {
          const p = emptyPreview(input.orders);
          p.orders[0].submissions = [outcome({ reads: [a] }), outcome({ reads: [twin] })];
          p.evidenceCalls = [a, twin];
          return p;
        },
      }),
      "abc"
    );
    expect(by(report, "admission:shopify-return")).toMatchObject({ calls: 2 });
  });

  it("the protected reads are their own phase, outside the preview's", async () => {
    let previewDone = 0;
    let protectedStarted = 0;
    const SUB = "6fb5aa4c-0000-4000-8000-000000000001";
    const HOLD = "11111111-0000-4000-8000-000000000002";
    const report = await runReconciliation(
      sources({
        preview: async (input) => {
          const p = emptyPreview(input.orders);
          previewDone = Date.now();
          return p;
        },
        protectedList: [{ submissionId: SUB, expectedHoldId: HOLD }],
        readProtected: async () => {
          protectedStarted = Date.now();
          await new Promise((r) => setTimeout(r, 25));
          return {
            submission: { id: SUB, orderId: "900", state: "accepted", holder: "manual" },
            hold: { id: HOLD, submissionId: SUB, cause: "operator", resolution: "manual" as const, resolvedAt: "2026-12-14T10:00:00.000Z", takenAt: null },
            lines: [{ productsorderId: 9001, refunded: true }],
            admission: { kind: "held", holdId: HOLD, reason: "x" },
          };
        },
      }),
      "abc"
    );
    expect(protectedStarted).toBeGreaterThanOrEqual(previewDone);
    expect(report.timingsMs.protected).toBeGreaterThanOrEqual(20);
    expect(report.timingsMs.preview).toBeLessThan(20);
    expect(report.timingNotes.protected).toMatch(/after the preview/);
  });
});

describe("reconciliation — the --protected file must equal the operator-hold roster (Codex P0-2)", () => {
  const A = { sub: "6fb5aa4c-0000-4000-8000-000000000001", hold: "11111111-0000-4000-8000-00000000000a" };
  const B = { sub: "448ab590-0000-4000-8000-000000000002", hold: "11111111-0000-4000-8000-00000000000b" };
  const C = { sub: "52bf2921-0000-4000-8000-000000000003", hold: "11111111-0000-4000-8000-00000000000c" };
  const evidenceOf = (sub: string, hold: string) => ({
    submission: { id: sub, orderId: "900", state: "accepted", holder: "manual" },
    hold: { id: hold, submissionId: sub, cause: "operator", resolution: "manual" as const, resolvedAt: "2026-12-02T10:00:00.000Z", takenAt: "2026-12-02T09:00:00.000Z" },
    lines: [{ productsorderId: 9001, refunded: true }],
    admission: { kind: "held", holdId: hold, reason: `resolved-by-hand:${hold}` },
  });
  const run = (list: Array<{ submissionId: string; expectedHoldId: string | null }>, roster: ReturnType<typeof rosterHold>[]) =>
    runReconciliation(
      sources({
        protectedList: list,
        readProtected: async (e) => evidenceOf(e.submissionId, e.expectedHoldId ?? "00000000-0000-4000-8000-000000000000"),
        operatorHoldRoster: async () => roster,
      }),
      "abc"
    );

  it("a partial file — every listed entry correctly protected — is NOT COMPLETE: the roster names one more", async () => {
    const report = await run([{ submissionId: A.sub, expectedHoldId: A.hold }], [rosterHold(A.sub, A.hold), rosterHold(B.sub, B.hold)]);
    expect(report.protected.every((v) => v.problems.length === 0)).toBe(true);
    expect(report.status).toBe("INCOMPLETE");
    expect(report.incompleteBecause).toEqual([
      `protected roster: operator hold on submission ${B.sub} (since 2026-11-25T17:39:24Z) is missing from --protected`,
    ]);
    expect(report.protectedRoster).toMatchObject({ since: "2026-11-25T17:39:24Z", missing: [B.sub], unexpected: [], unresolved: [], wrongHold: [] });
  });

  it("an unexpected entry, an unresolved roster hold and an entry naming another hold are each reported", async () => {
    const report = await run(
      [
        { submissionId: A.sub, expectedHoldId: A.hold },
        { submissionId: B.sub, expectedHoldId: "11111111-0000-4000-8000-0000000000ff" },
        { submissionId: C.sub, expectedHoldId: C.hold },
      ],
      [rosterHold(A.sub, A.hold, { resolution: null, resolvedAt: null }), rosterHold(B.sub, B.hold)]
    );
    expect(report.status).toBe("INCOMPLETE");
    expect(report.incompleteBecause.filter((w) => w.startsWith("protected roster:"))).toEqual([
      `protected roster: --protected names submission ${C.sub}, which has no operator hold since 2026-11-25T17:39:24Z`,
      `protected roster: operator hold ${A.hold} on submission ${A.sub} is not settled by hand (resolution none)`,
      `protected roster: --protected expects hold 11111111-0000-4000-8000-0000000000ff on submission ${B.sub}; its operator hold(s): ${B.hold}`,
    ]);
  });

  it("the exact roster, every hold settled by hand, is COMPLETE; identity is the full id, never a prefix", async () => {
    const full = await run(
      [{ submissionId: A.sub, expectedHoldId: A.hold }, { submissionId: B.sub.toUpperCase(), expectedHoldId: B.hold }],
      [rosterHold(A.sub, A.hold), rosterHold(B.sub, B.hold)]
    );
    expect(full.status).toBe("COMPLETE");
    // Same 8-character prefix, different submission: not the roster's.
    const lookalike = "448ab590-ffff-4fff-8fff-ffffffffffff";
    const prefix = await run([{ submissionId: A.sub, expectedHoldId: A.hold }, { submissionId: lookalike, expectedHoldId: B.hold }], [rosterHold(A.sub, A.hold), rosterHold(B.sub, B.hold)]);
    expect(prefix.protectedRoster).toMatchObject({ missing: [B.sub], unexpected: [lookalike] });
  });
});

describe("reconciliation — the shortfall simulation keeps the table's own identity (Codex P2)", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "row-1", amphoraReturnId: "RET 1001", orderId: "100", sku: "SKU100", shopifyReturnIds: [],
    declaredQty: 1, receivedQty: 0, firstSeenAt: new Date("2026-12-01"), lastSeenAt: new Date("2026-12-01"),
    resolvedAt: null, alertStage: 0, firstAlertAcceptedAt: null, reopenCount: 0, ...over,
  }) as any;
  const match = (orderId: string, r: ListedReturn) => ({ amphoraReturnId: r.id, orderId, ret: r, viaExternalId: true });
  const short = (orderId: string, id: string, sku: string) =>
    ret(orderId, { id, items: [{ sku, product_id: null, quantity: "1", quantity_received: "0" }] });

  it("(return 'A|B', SKU 'C') and (return 'A', SKU 'B|C') are two cases, never one", () => {
    const sim = simulateShortfalls({
      orders: [order("100")],
      matchByOrderId: new Map([["100", match("100", short("100", "A|B", "C"))]]),
      skusById: { "100": "C" },
      shopifyReturnStatus: { "gid://shopify/Return/100": "OPEN" },
      rows: [row({ id: "row-9", amphoraReturnId: "A", sku: "B|C", orderId: "900" })],
      accepted: new Map(),
      now: new Date("2026-12-14T12:00:00Z"),
    });
    expect(sim.wouldOpen).toEqual([{ amphoraReturnId: "A|B", orderId: "100", sku: "C", declared: 1, received: 0 }]);
    expect(sim.stillOpen).toEqual([]);
  });

  it("a case seen short from another order moves to that order, as the upsert's order_id = excluded.order_id does", () => {
    const sim = simulateShortfalls({
      // Order 100 now owns the return; order 900, the case's old owner, is settled afterwards.
      orders: [order("100"), order("900", { products: [{ id: 9000, variant_id: "900", quantity: 1, return_id: "gid://shopify/Return/900", refunded: true, confirmed: true }] })],
      matchByOrderId: new Map([["100", match("100", short("100", "RET 1001", "SKU100"))]]),
      skusById: { "100": "SKU100", "900": "SKU900" },
      shopifyReturnStatus: { "gid://shopify/Return/100": "OPEN", "gid://shopify/Return/900": "OPEN" },
      rows: [row({ orderId: "900" })],
      accepted: new Map(),
      now: new Date("2026-12-14T12:00:00Z"),
    });
    expect(sim.stillOpen).toEqual([{ id: "row-1", amphoraReturnId: "RET 1001", orderId: "100", sku: "SKU100" }]);
    // Settling order 900 no longer owns the case, so it does not resolve it.
    expect(sim.wouldResolve).toEqual([]);
    expect(sim.alertsDue).toEqual([{ dedupeKey: "shortfall:row-1:open0:stage1", orderId: "100", sku: "SKU100", stage: 1 }]);
  });
});
