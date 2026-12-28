// F4 cutover B5 — D8-A / D9-A acceptance, the pure parts: evidence
// completeness per source (lib/evidenceHealth.ts), the admission-prepare gaps
// (complete vs missing evidence: a PROVEN fact is a decision, never a gap), and
// the pre-arm report's per-source completeness (any incomplete source makes it
// INCOMPLETE). The SQL parts are in tests/stockHoldSettlement.test.ts
// (unreleased stock blocks execution), tests/autoApproveModes.integration
// (correlation after serialization) and the route tests (deadlines).
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { Budget, BudgetExhausted } from "@/lib/budget";
import { healthAlert, madridDay, orderListingHealth, readStatuses, registrationReadHealth, shopifyStatusHealth, utcDay, type ReadOutcome } from "@/lib/evidenceHealth";
import type { ListingFailure } from "@/lib/server/amphoraListing";

const failure = (kind: "http" | "budget-exhausted"): ListingFailure =>
  kind === "http"
    ? ({ kind: "http", status: 503, code: null, path: "/returns", page: 1, detail: "503", tenant: null } as ListingFailure)
    : ({ kind: "budget-exhausted", page: 1, detail: "deadline", tenant: null } as ListingFailure);
const refreshed = (id: string): ReadOutcome => ({ kind: "refreshed", registrationId: id } as any);
const unreadable = (id: string, kind: "http" | "budget-exhausted" | null): ReadOutcome =>
  ({ kind: "unreadable", registrationId: id, orderId: "100", error: "x", failure: kind ? failure(kind) : null } as any);

describe("D8-A: registration read health, typed by the read's own failure", () => {
  it("none / complete / partial / unreadable / budget-exhausted", () => {
    expect(registrationReadHealth([]).status).toBe("none");
    expect(registrationReadHealth([refreshed("a"), { kind: "projected", registrationId: "b" }]).status).toBe("complete");
    expect(registrationReadHealth([refreshed("a"), unreadable("b", "http")]).status).toBe("partial");
    expect(registrationReadHealth([unreadable("a", "http"), unreadable("b", "budget-exhausted")]).status).toBe("unreadable");
    expect(registrationReadHealth([unreadable("a", "budget-exhausted")]).status).toBe("budget-exhausted");
    expect(registrationReadHealth([unreadable("a", null)]).missed).toEqual([{ registrationId: "a", class: "error", failure: null }]);
  });

  it("a registration never reached is unattempted — apart from one read and missed, and never 'complete'", () => {
    const h = registrationReadHealth([refreshed("a")], ["b", "c"]);
    expect(h).toMatchObject({ status: "partial", answered: 1, missed: [], unattempted: ["b", "c"] });
    expect(registrationReadHealth([], ["b"]).status).toBe("budget-exhausted");
  });

  it("the durable alert is one per UTC day per consumer, source and status — never per run", () => {
    const h = registrationReadHealth([unreadable("a", "http")]);
    const morning = healthAlert("amphora-sync", h, utcDay(new Date("2026-12-16T01:00:00Z")))!;
    const evening = healthAlert("amphora-sync", h, utcDay(new Date("2026-12-16T23:00:00Z")))!;
    expect(morning.dedupeKey).toBe("evidence-incomplete:amphora-sync:amphora-registrations:unreadable:2026-12-16");
    expect(evening.dedupeKey).toBe(morning.dedupeKey);
    expect(morning.subject).toMatch(/\(2026-12-16 UTC\)$/);
    expect(morning.body).toMatch(/once per UTC day per status/);
    expect(healthAlert("receipt-shortfalls", h, utcDay(new Date("2026-12-16T01:00:00Z")))!.dedupeKey).not.toBe(morning.dedupeKey);
    expect(healthAlert("amphora-sync", registrationReadHealth([refreshed("a")]), utcDay(new Date()))).toBeNull();
  });

  it("a pickup marker carries the Madrid date it is given, and says so", () => {
    const h = orderListingHealth("amphora-orders-discovery", null, { ok: false, failure: { kind: "http", resource: "orders", page: 1, detail: "503", caller: "pickup-discovery", tenant: null } } as any);
    const a = healthAlert("pickup", h, madridDay("2026-12-21"))!;
    expect(a.dedupeKey).toBe("evidence-incomplete:pickup:amphora-orders-discovery:unreadable:2026-12-21");
    expect(a.subject).toMatch(/\(2026-12-21 Madrid\)$/);
    expect(a.body).toMatch(/once per Madrid day per status/);
    expect(() => madridDay("2026-12-21T00:00:00Z")).toThrow(/not a calendar date/);
  });
});

describe("D8-A: route-wide deadline exhaustion before (and during) the Shopify read", () => {
  const read = vi.fn(async (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, "OPEN"])));

  it("spent before the read: budget-exhausted, Shopify never asked", async () => {
    read.mockClear();
    const out = await readStatuses(read, ["gid://shopify/Return/1"], Budget.of(0));
    expect(out).toEqual({ kind: "budget-exhausted" });
    expect(read).not.toHaveBeenCalled();
    expect(shopifyStatusHealth(["gid://shopify/Return/1"], out)).toMatchObject({ status: "budget-exhausted", absent: [] });
  });

  it("the deadline cuts the read: budget-exhausted, never 'unreadable'", async () => {
    const out = await readStatuses(async () => {
      throw new BudgetExhausted("SettlementReturnStatuses");
    }, ["r1"], Budget.of(5_000));
    expect(out).toEqual({ kind: "budget-exhausted" });
  });

  it("a provider failure is unreadable; an answer missing a return names it absent", async () => {
    const failed = await readStatuses(async () => {
      throw new Error("HTTP error! status: 503");
    }, ["r1"], Budget.of(5_000));
    expect(failed).toMatchObject({ kind: "unreadable" });
    const partial = await readStatuses(async () => ({ r1: "OPEN" }), ["r1", "r2"], Budget.of(5_000));
    expect(shopifyStatusHealth(["r1", "r2"], partial)).toMatchObject({ status: "complete", absent: ["r2"] });
  });
});

describe("D9-A: complete versus missing evidence at admission prepare", () => {
  it("a read that did not answer is a gap with its call id; a PROVEN fact is a decision, not a gap", async () => {
    const { prepareGaps } = await import("@/lib/settlement/autoApprove");
    const call = "call-1";
    expect(prepareGaps({ kind: "shopify-unreadable", read: { kind: "return", returnId: "gid://shopify/Return/7" } }, call)).toEqual([
      { source: "shopify-return", subject: "gid://shopify/Return/7", callId: call },
    ]);
    expect(prepareGaps({ kind: "shopify-unreadable", read: { kind: "paying-order", orderId: "100" } }, call)).toEqual([
      { source: "shopify-paying-order", orderId: "100", callId: call },
    ]);
    expect(prepareGaps({ kind: "root-unresolvable", root: { kind: "unreadable" } }, call)).toEqual([{ source: "db-payment-root", callId: call }]);
    expect(prepareGaps({ kind: "root-unresolvable", root: { kind: "proven-invalid", relationship: "exchange-cycle", atOrderId: "100" } }, call)).toEqual([]);
    expect(prepareGaps({ kind: "stock-unreadable", failure: { kind: "amphora-http", status: 503 } as any }, call)).toEqual([
      { source: "amphora-stock", failure: { kind: "amphora-http", status: 503 }, callId: call },
    ]);
    expect(prepareGaps({ kind: "budget-exhausted" }, call)).toEqual([{ source: "budget", callId: call }]);
    // A refusal decided from complete evidence (the return answered CLOSED) is no gap.
    expect(prepareGaps({ kind: "plan", refusal: { kind: "return-not-open", status: "CLOSED" } } as any, call)).toEqual([]);
  });
});

describe("R2-9: the pre-arm report is INCOMPLETE when any source is", () => {
  const healthy = () => ({
    mode: "manual-dry",
    runId: "run-1",
    scanned: 1,
    admitted: 1,
    held: [],
    unfinished: [],
    capped: false,
    budgetExhausted: false,
    dry: true,
    decisions: [
      { order: "#100", submission: "s1", prepareCallId: "c2", evidence: { kind: "complete" }, gate: [], prepare: { kind: "ready", operations: [] }, capReached: false, commitDependent: [] },
      { order: "#101", submission: "s2", prepareCallId: "c3", evidence: { kind: "complete" }, gate: [], prepare: { kind: "ready", operations: [] }, capReached: true, commitDependent: [] },
    ],
    evidence: {
      amphora: registrationReadHealth([refreshed("a")]),
      shopify: shopifyStatusHealth(["r1"], { kind: "answered", statuses: { r1: "OPEN" } }),
    },
    evidenceCalls: [
      { callId: "c2", source: "admission-prepare", subjects: ["s1"], startedAt: "", endedAt: "", outcome: "answered", evidence: "complete" },
      { callId: "c3", source: "admission-prepare", subjects: ["s2"], startedAt: "", endedAt: "", outcome: "answered", evidence: "complete" },
    ],
    observations: [],
    threw: [],
  });
  const base = (report: any, over: any = {}) => ({
    generatedAt: "2026-12-16T00:00:00.000Z",
    autoApprove: { kind: "ran", report },
    reachability: null,
    roster: { kind: "checked", verdict: {} as any, entries: [], problems: [] },
    operations: [],
    recovery: { settlementOperations: [], paymentRefunds: [], cancelCommands: [], lifecycleRuns: [], unplannedEffects: [], changeWakes: [], truncated: [] },
    ...over,
  });

  it("every source complete → all complete; the cap's reach in candidate order", async () => {
    const { sourcesOf, reachabilityOf } = await import("@/lib/cutover/prearm");
    expect(sourcesOf(base(healthy()) as any).every((s) => s.complete)).toBe(true);
    expect(reachabilityOf(healthy() as any, 1)).toEqual({ cap: 1, reached: ["s1"], beyondCap: ["s2"] });
  });

  it.each([
    ["amphora-registrations", (r: any) => (r.evidence.amphora = registrationReadHealth([refreshed("a"), unreadable("b", "http")]))],
    ["shopify-return-statuses", (r: any) => (r.evidence.shopify = shopifyStatusHealth(["r1"], { kind: "budget-exhausted" }))],
    ["shopify-return-statuses", (r: any) => (r.evidence.shopify = shopifyStatusHealth(["r1", "r2"], { kind: "answered", statuses: { r1: "OPEN" } }))],
    ["admission-prepare", (r: any) => (r.evidenceCalls[0].evidence = "incomplete")],
    ["decisions", (r: any) => (r.decisions[0].evidence = { kind: "incomplete", missing: [{ source: "budget", callId: "c2" }] })],
    ["decisions", (r: any) => r.threw.push({ order: "#100", submission: "s1", enteredCommit: false, error: "x" })],
    ["budget", (r: any) => (r.budgetExhausted = true)],
  ])("an incomplete %s makes the report INCOMPLETE", async (source, spoil) => {
    const { sourcesOf } = await import("@/lib/cutover/prearm");
    const report = healthy();
    spoil(report);
    const sources = sourcesOf(base(report) as any);
    expect(sources.filter((s) => !s.complete).map((s) => s.source)).toEqual([source]);
  });

  it("a refused run, an unchecked roster and a truncated exposure are each incomplete", async () => {
    const { sourcesOf } = await import("@/lib/cutover/prearm");
    const sources = sourcesOf(
      base(null, {
        autoApprove: { kind: "refused", provider: "Amphora", detail: "listing unreadable" },
        roster: { kind: "not-checked", why: "no --protected list" },
        recovery: { ...base(null).recovery, truncated: ["settlementOperations"] },
      }) as any
    );
    expect(sources.filter((s) => !s.complete).map((s) => s.source)).toEqual(["auto-approve-run", "protected-roster", "recovery-exposure"]);
  });
});

describe("R2-4: a protected submission is judged on admission's TYPED refusal, never its text", () => {
  const SUB = "11111111-1111-1111-1111-111111111111";
  const HOLD = "22222222-2222-2222-2222-222222222222";
  const evidence = (admission: any) => ({
    submission: { id: SUB, orderId: "100", state: "accepted", holder: "manual" },
    hold: { id: HOLD, submissionId: SUB, cause: "operator", resolution: "manual" as const, resolvedAt: "2026-12-01T00:00:00Z", takenAt: "2026-12-01T00:00:00Z" },
    lines: [{ productsorderId: 1, refunded: true }],
    admission,
  });
  const entry = { submissionId: SUB, expectedHoldId: HOLD } as any;

  it("passes only on a settlement-hold refusal naming the expected hold, resolved by hand", async () => {
    const { judgeProtection } = await import("@/lib/server/protectedSubmissions");
    const ok = { kind: "refused", refusal: { kind: "settlement-hold", holdId: HOLD, cause: "operator", resolution: "manual" } };
    expect(judgeProtection(entry, evidence(ok)).problems).toEqual([]);
    expect(judgeProtection(entry, evidence({ kind: "refused", refusal: { ...ok.refusal, holdId: "33333333-3333-3333-3333-333333333333" } })).problems).toEqual([
      "admission refuses on hold 33333333-3333-3333-3333-333333333333, not the expected one",
    ]);
    expect(judgeProtection(entry, evidence({ kind: "refused", refusal: { ...ok.refusal, resolution: null } })).problems).toHaveLength(1);
    expect(judgeProtection(entry, evidence({ kind: "refused", refusal: { kind: "taken-by-hand" } })).problems).toEqual([
      "admission refuses for another reason (taken-by-hand), not by the expected hold",
    ]);
    expect(judgeProtection(entry, evidence({ kind: "ready" })).problems).toEqual(["admission would not refuse (ready)"]);
  });
});
