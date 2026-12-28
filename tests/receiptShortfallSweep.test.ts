import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Budget } from "@/lib/budget";
import { sys } from "./support/verified";
import { censusRun } from "./support/decisions";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// F4-4a §4 end to end over the real SQL (every migration through 0018): the
// sweep decides per PARCEL — one registration, read from Amphora by ITS
// stored id — with the same aggregate admission uses; db/receiptShortfalls.ts,
// the investigations, the ops-alert outbox and its dispatcher all run for
// real. Only the outside world is mocked: Amphora by id, Shopify's statuses,
// Postmark's answer.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

const DAY = 86_400_000;
// R1-A10: which parcel effects the sweep starts (the executor itself is tests/effectDispatch.test.ts).
const startedEffects = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => {
    startedEffects.push(effectId);
    return { runId: `run-${effectId}` };
  },
}));

const world = {
  byId: [] as any[],
  idCalls: [] as string[][],
  shopify: { "gid://shopify/Return/1": "OPEN" } as Record<string, string>,
  postmarkOk: true,
  shopifyFails: null as Error | null,
  onAmphora: null as null | (() => void),
  /** Amphora's by-id read fails (a typed listing failure) on these calls, numbered from 1. */
  amphoraFailsOn: null as null | ((call: number) => boolean),
};
const sent: string[] = [];

vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => {
    world.idCalls.push([...ids]);
    world.onAmphora?.();
    if (world.amphoraFailsOn?.(world.idCalls.length)) {
      // What the real reader throws for a provider that did not give a complete read (lib/server/amphoraListing.ts).
      const { AmphoraListingUnreadable } = await import("@/lib/server/amphoraListing");
      throw new AmphoraListingUnreadable({
        kind: "http", status: 503, code: null, path: "/returns", page: 1, detail: "http 503 on /returns",
        tenant: "Shameless", resource: "returns", caller: "parcel-refresh",
      });
    }
    return world.byId.filter((r) => ids.includes(r.id));
  },
}));
vi.mock("@/db/queries", () => ({
  getReturnStatusesByIds: async () => {
    if (world.shopifyFails) throw world.shopifyFails;
    return world.shopify;
  },
}));
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async () => {},
  sendOpsAlert: async (subject: string) => {
    if (!world.postmarkOk) return { ok: false, reason: "rejected", error: "Postmark 500" };
    sent.push(subject);
    return { ok: true };
  },
}));

const sweep = async (now = new Date(), budget = Budget.of(45_000)) =>
  (await import("@/lib/server/receiptShortfallSweep")).sweepReceiptShortfalls(sys, (o: string) => o as any, budget, now);
const dispatch = async () => (await import("@/lib/server/opsAlertOutbox")).dispatchOpsAlerts();
const expireLeases = () => env.pg.exec(`UPDATE ops_alerts SET last_attempt_at = now() - interval '1 hour'`);
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const cases = () => q("SELECT * FROM receipt_shortfalls ORDER BY sku");
const investigations = () => q("SELECT * FROM parcel_investigations ORDER BY cause, subject_key");

// #312246's shape: two garments in one parcel, one sent back.
let reg: string;
const record = (counts: Record<string, string | null>, over: Record<string, unknown> = {}) => ({
  id: `RET ${reg}`,
  order_id: "SHP 100",
  external_id: "100",
  internal_status: "RECEIVED",
  time_received: "2026-10-17T09:00:00",
  time_processed: "2026-10-17T09:05:00",
  items: Object.entries(counts).map(([sku, n]) => ({ sku, quantity: "1", quantity_received: n })),
  ...over,
});

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  const seeded = await seedSubmission(env.pg, { lines: [line(1), line(2)], parcel: { received: "none" } });
  reg = seeded.registrationId!;
  world.byId = [record({ "SKU-1": "0", "SKU-2": "1" })];
  world.idCalls = [];
  world.shopify = { "gid://shopify/Return/1": "OPEN" };
  world.postmarkOk = true;
  world.shopifyFails = null;
  world.onAmphora = null;
  world.amphoraFailsOn = null;
  sent.length = 0;
  startedEffects.length = 0;
});

describe("receipt sweep — one parcel, read by its own id", () => {
  it("opens one case per short SKU of the REGISTRATION and alerts ops once", async () => {
    await sweep();
    await sweep(); // a second run re-detects; still one case, one alert
    await dispatch();

    const rows = await cases();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      registration_id: reg, amphora_return_id: `RET ${reg}`, sku: "SKU-1", declared_qty: 1, received_qty: 0,
      shopify_return_ids: ["gid://shopify/Return/1"],
    });
    expect(sent).toEqual(["[returns] SHORT RECEIPT — #100 (SKU-1)"]);
    expect(world.idCalls[0]).toEqual([`RET ${reg}`]);
    // The count is stored on the registration (the observer write).
    expect((await q("SELECT received_items FROM parcel_registrations WHERE id = $1", [reg]))[0].received_items).toEqual({
      "SKU-1": 0,
      "SKU-2": 1,
    });

    await sweep(); // sees the acceptance
    expect((await cases())[0]).toMatchObject({ alert_stage: 1 });
    expect((await cases())[0].first_alert_accepted_at).not.toBeNull();
  });

  it("Postmark 500: stage stays 0, and the alert goes out on a later run", async () => {
    world.postmarkOk = false;
    await sweep();
    await dispatch();
    await sweep();
    expect((await cases())[0].alert_stage).toBe(0);
    expect(sent).toEqual([]);

    world.postmarkOk = true;
    await expireLeases();
    await dispatch();
    await sweep();
    expect(sent).toHaveLength(1);
    expect((await cases())[0].alert_stage).toBe(1);
  });

  it("resolves on a corrected count and sends nothing for it", async () => {
    await sweep();
    await dispatch();
    sent.length = 0;

    world.byId = [record({ "SKU-1": "1", "SKU-2": "1" })];
    const report = await sweep();
    await dispatch();

    expect(report.resolved).toBe(1);
    expect((await cases())[0].resolved_at).not.toBeNull();
    expect(sent).toEqual([]);
  });

  it("escalates once after 7 days unresolved, and never again", async () => {
    await sweep();
    await dispatch();
    await sweep(); // stage 1, anchor set

    const later = new Date(Date.now() + 8 * DAY);
    await sweep(later);
    await dispatch();
    await sweep(later);
    await sweep(new Date(Date.now() + 30 * DAY));
    await dispatch();

    expect(sent).toEqual(["[returns] SHORT RECEIPT — #100 (SKU-1)", "[returns] SHORT RECEIPT UNRESOLVED 7 DAYS — #100 (SKU-1)"]);
    expect((await cases())[0].alert_stage).toBe(2);
  });

  it("reopens a shortage that comes back, with a fresh alert and clock", async () => {
    await sweep();
    await dispatch();
    await sweep();
    world.byId = [record({ "SKU-1": "1", "SKU-2": "1" })];
    await sweep(); // resolved
    world.byId = [record({ "SKU-1": "0", "SKU-2": "1" })];
    await sweep(); // short again
    await dispatch();

    const [row] = await cases();
    expect(row).toMatchObject({ resolved_at: null, alert_stage: 0, reopen_count: 1 });
    expect(row.first_alert_accepted_at).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it("resolves when every line is settled (reserved) — a positive observation", async () => {
    await sweep();
    // Both rows now hold their reservations (an operator allocation of what came, a historical one for the rest).
    await q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
             VALUES (1, $1, '100', 'SKU-1', 1, 'historical', 'test'), (2, $1, '100', 'SKU-2', 1, 'admission', 'test')`, [reg]);
    await sweep();
    expect((await cases())[0].resolved_at).not.toBeNull();
  });
});

describe("receipt sweep — history before parcels (Codex F14)", () => {
  it("an unbound RESOLVED case for the same record and SKU does not block the parcel's new case", async () => {
    // A pre-parcel case, resolved, kept unbound with its Amphora record id.
    await q(`INSERT INTO receipt_shortfalls (amphora_return_id, order_id, sku, declared_qty, received_qty, resolved_at, resolved_by)
             VALUES ($1, '100', 'SKU-1', 1, 0, now() - interval '30 days', 'history')`, [`RET ${reg}`]);
    await sweep();
    const rows = await cases();
    expect(rows).toHaveLength(2);
    expect(rows.filter((r: any) => r.registration_id === reg && r.resolved_at === null)).toHaveLength(1);
    expect(rows.filter((r: any) => r.registration_id === null)[0].resolved_at).not.toBeNull();
  });
});

describe("receipt sweep — what is not a count is an investigation, never a case", () => {
  it("an unfinished count: not_counted, clocked from blocked_since, alerted at 14 days and escalated at 21", async () => {
    world.byId = [record({ "SKU-1": "0", "SKU-2": "0" }, { time_processed: null })];
    await sweep();
    await dispatch();
    expect(await cases()).toEqual([]);
    // Both rows belong to one submission: one investigation per (subject, cause).
    expect((await investigations()).map((i) => i.cause)).toEqual(["not_counted"]);
    expect(sent).toEqual([]); // waiting causes do not alert at once

    await sweep(new Date(Date.now() + 15 * DAY));
    await dispatch();
    expect(sent).toEqual(["[returns] RECEIPT INVESTIGATION — #100 (not_counted)"]);

    await sweep(new Date(Date.now() + 15 * DAY)); // sees the acceptance
    await sweep(new Date(Date.now() + 22 * DAY));
    await dispatch();
    expect(sent.at(-1)).toBe("[returns] RECEIPT INVESTIGATION ESCALATED — #100 (not_counted)");
  });

  it("an unreadable count is alerted at once, and never opens or resolves a case", async () => {
    await sweep(); // short case open
    world.byId = [record({ "SKU-1": "n/a", "SKU-2": "1" })];
    await sweep();
    await dispatch();
    expect((await cases())[0].resolved_at).toBeNull();
    expect((await investigations()).map((i) => i.cause)).toContain("unreadable_count");
    expect(sent.some((s) => s.includes("(unreadable_count)"))).toBe(true);
  });

  it("the record gone by id (cancelled): no_registration_record — absence resolves nothing", async () => {
    await sweep();
    world.byId = [];
    await sweep();
    expect((await cases())[0].resolved_at).toBeNull();
    expect((await investigations()).map((i) => i.cause)).toContain("no_registration_record");
  });

  it("a CLOSED Shopify return no longer resolves a case: an unreserved payable line on it is an investigation", async () => {
    await sweep();
    world.shopify = { "gid://shopify/Return/1": "CLOSED" };
    await sweep();
    expect((await cases())[0].resolved_at).toBeNull();
    expect((await investigations()).map((i) => i.cause)).toContain("closed_in_shopify_with_payable_lines");
  });

  it("an unreadable Shopify status is its own investigation", async () => {
    world.shopify = {};
    await sweep();
    expect((await investigations()).map((i) => i.cause)).toContain("unreadable_shopify_read");
  });

  it("one investigation per (subject, cause) while open; only COMPLETED settlement closes it (Codex F12)", async () => {
    world.byId = [record({ "SKU-1": "0", "SKU-2": "0" }, { time_processed: null })];
    await sweep();
    await sweep();
    expect(await investigations()).toHaveLength(1);
    // Reservations alone (an operator allocation, an admission in flight) are not settlement.
    await q(`UPDATE parcel_registrations SET received_items = '{"SKU-1":1,"SKU-2":1}', received_observed_at = now(), count_state = 'counted', count_detail = NULL WHERE id = $1`, [reg]);
    await q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
             VALUES (1, $1, '100', 'SKU-1', 1, 'allocation', 'santi'), (2, $1, '100', 'SKU-2', 1, 'allocation', 'santi')`, [reg]);
    await sweep();
    expect((await investigations())[0].resolved_at).toBeNull();
    // Settlement stamps settled_at once every operation is done: that closes it.
    await q(`UPDATE submission_lines SET settled_at = now() WHERE productsorder_id IN (1, 2)`);
    await sweep();
    expect((await investigations())[0]).toMatchObject({ resolution: "settled" });
    expect((await investigations())[0].resolved_at).not.toBeNull();
  });

  it("verify F12: a confirmed, unpaid UNOWNED manifest line keeps the parcel's investigation open; once settled it closes", async () => {
    world.byId = [record({ "SKU-1": "0", "SKU-2": "0" }, { time_processed: null })];
    await sweep();
    expect(await investigations()).toHaveLength(1);
    // A third garment travels in the parcel, owned by no submission, confirmed by the customer.
    await q(`INSERT INTO productsorder (id, order_id, quantity, confirmed) VALUES (3, '100', 1, true)`);
    await q(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
               shopify_return_line_item_id, sku, quantity, source)
             VALUES ($1, 'live', '100', 3, NULL, 'gid://shopify/ReturnLineItem/903', 'SKU-3', 1, 'checked_request')`, [reg]);
    await q(`UPDATE submission_lines SET settled_at = now() WHERE productsorder_id IN (1, 2)`);
    await sweep();
    expect((await investigations())[0].resolved_at).toBeNull();
    // The customer's current selection is not evidence: unconfirming it closes nothing.
    await q(`UPDATE productsorder SET confirmed = false WHERE id = 3`);
    await sweep();
    expect((await investigations())[0].resolved_at).toBeNull();
    // An operator's disposition is: the case closes.
    await q(`INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
             VALUES (3, '100', 'not-a-return', '{"note":"x"}', 'santi', gen_random_uuid(), '{}'::jsonb, $1)`, [await censusRun(q, { only: [3] })]);
    await sweep();
    expect((await investigations())[0]).toMatchObject({ resolution: "settled" });
  });

  it("verify 2 #1: an all-unowned, unconfirmed manifest — no settlement, no disposition — stays open", async () => {
    const { openInvestigation, resolveSettledInvestigations } = await import("@/lib/parcels/receipt");
    await q(`DELETE FROM parcel_lines WHERE registration_id = $1`, [reg]);
    await q(`INSERT INTO productsorder (id, order_id, quantity, confirmed) VALUES (3, '100', 1, false), (4, '100', 1, false)`);
    await q(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
               shopify_return_line_item_id, sku, quantity, source)
             VALUES ($1, 'live', '100', 3, NULL, 'gid://shopify/ReturnLineItem/903', 'SKU-3', 1, 'shopify_return_manifest'),
                    ($1, 'live', '100', 4, NULL, 'gid://shopify/ReturnLineItem/904', 'SKU-4', 1, 'shopify_return_manifest')`, [reg]);
    await openInvestigation(sys, { orderId: "100", registrationId: reg, submissionId: null }, "unreadable_count", "unreadable");
    expect(await resolveSettledInvestigations(sys)).toBe(0);
    expect((await investigations())[0].resolved_at).toBeNull();
  });

  it("verify 2 #1: a settled owned line plus a refunded legacy sibling holding a historical reservation resolves", async () => {
    const { openInvestigation, resolveSettledInvestigations } = await import("@/lib/parcels/receipt");
    await q(`INSERT INTO productsorder (id, order_id, quantity, confirmed, refunded) VALUES (3, '100', 1, true, true)`);
    await q(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
               shopify_return_line_item_id, sku, quantity, source)
             VALUES ($1, 'live', '100', 3, NULL, 'gid://shopify/ReturnLineItem/903', 'SKU-3', 1, 'shopify_return_manifest')`, [reg]);
    await q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
             VALUES (3, $1, '100', 'SKU-3', 1, 'historical', 'cutover')`, [reg]);
    await q(`UPDATE submission_lines SET settled_at = now() WHERE productsorder_id IN (1, 2)`);
    await openInvestigation(sys, { orderId: "100", registrationId: reg, submissionId: null }, "unreadable_count", "unreadable");
    expect(await resolveSettledInvestigations(sys)).toBe(1);
    expect((await investigations())[0]).toMatchObject({ resolution: "settled" });
  });

  it("Codex F11: an investigation always has a real subject — rows in no parcel never share one", async () => {
    const { openInvestigation, subjectKey } = await import("@/lib/parcels/receipt");
    expect(() => subjectKey({ orderId: "100", registrationId: null, submissionId: null } as any)).toThrow(/needs a subject/);
    await q(`INSERT INTO orders (id) VALUES ('200') ON CONFLICT DO NOTHING`);
    await q(`INSERT INTO productsorder (id, order_id, quantity) VALUES (900, '200', 1) ON CONFLICT DO NOTHING`).catch(() => undefined);
    const one = await openInvestigation(sys, { orderId: "100", registrationId: null, submissionId: null, productsorderId: 1 }, "no_registration_record", "order 100");
    const two = await openInvestigation(sys, { orderId: "100", registrationId: null, submissionId: null, productsorderId: 2 }, "no_registration_record", "other row");
    expect(one).not.toBe(two);
    // The SQL refuses a subjectless case even when the key text is forged.
    await expect(
      q(`INSERT INTO parcel_investigations (subject_key, order_id, cause, blocked_since) VALUES ('sub:null', '100', 'no_registration_record', now())`)
    ).rejects.toThrow(/subject_check/);
  });

  it("reads only the parcel's stored id — a PENDING SHP shadow for the order is never consulted", async () => {
    world.byId = [
      record({ "SKU-1": "0", "SKU-2": "0" }, { id: "SHP 100", external_id: null, internal_status: "PENDING", time_processed: null }),
      record({ "SKU-1": "0", "SKU-2": "1" }),
    ];
    await sweep();
    expect(world.idCalls).toEqual([[`RET ${reg}`]]);
    expect((await cases()).map((r: any) => r.amphora_return_id)).toEqual([`RET ${reg}`]);
  });
});

describe("D8-A: the route's one budget, exhausted part-way (the sweep runs inside a 60 s route)", () => {
  const healthAlerts = () => q(`SELECT dedupe_key FROM ops_alerts WHERE dedupe_key LIKE 'evidence-incomplete:receipt-shortfalls:%' ORDER BY dedupe_key`);

  it("the whole budget spent by the Amphora reads, before Shopify: Shopify never asked, no parcel decided, the report and its alert still out", async () => {
    await sweep(); // a short case open, so the parcel is observed again
    const before = (await investigations()).length;
    let t = 0;
    world.onAmphora = () => void (t = 45_000);
    world.shopify = { "gid://shopify/Return/1": "CLOSED" };
    const report = await sweep(new Date(), Budget.of(45_000, () => t));
    expect(report.evidence.shopify).toMatchObject({ status: "budget-exhausted", requested: 1 });
    expect(report).toMatchObject({ budgetExhausted: true, unattempted: [reg], scanned: 0, failed: 0 });
    expect((await investigations()).length).toBe(before);
    // Before final reporting: the reserve still writes the durable health alert.
    expect((await healthAlerts()).map((r) => r.dedupe_key)).toEqual([
      expect.stringMatching(/^evidence-incomplete:receipt-shortfalls:shopify-return-statuses:budget-exhausted:/),
    ]);
  });

  it("the Shopify share cut by the deadline: budget-exhausted (never 'unreadable'), parcels still decided from Amphora, and no Shopify investigation from a read that did not answer", async () => {
    const { BudgetExhausted } = await import("@/lib/budget");
    world.shopifyFails = new BudgetExhausted("a Shopify return-status page");
    world.shopify = { "gid://shopify/Return/1": "CLOSED" };
    const report = await sweep();
    expect(report.evidence.shopify.status).toBe("budget-exhausted");
    expect(report.evidence.amphora.status).toBe("complete");
    expect(report).toMatchObject({ short: 1, budgetExhausted: false, unattempted: [] });
    const causes = (await investigations()).map((i) => i.cause);
    expect(causes).not.toContain("closed_in_shopify_with_payable_lines");
    expect(causes).not.toContain("unreadable_shopify_read");
  });

  it("Shopify failing is unreadable, alerted once per day — never an investigation per line", async () => {
    world.shopifyFails = new Error("HTTP error! status: 503");
    const report = await sweep();
    expect(report.evidence.shopify).toMatchObject({ status: "unreadable", detail: expect.stringContaining("503") });
    await sweep();
    expect((await investigations()).map((i) => i.cause)).not.toContain("unreadable_shopify_read");
    expect(await healthAlerts()).toHaveLength(1);
  });
});

// codex_plan_r1 §P1-7 (receiptShortfallsRoute): main's exception-only route
// tests (the deleted AmphoraListingUnreadable branch) are replaced by the
// sweep's own typed report of its REGISTRATION reads — a read that did not
// answer decides nothing for its parcels, is reported with ids and failure
// kind next to what the answered reads committed, and is alerted durably
// once per UTC day (R2-8, D8-A). Through the real route: a failed provider
// read is a 200 with that report, never the 502 kept for a database failure.
describe("R2-8: registration-read failures, total and partial", () => {
  // The answered parcels' milestones try to start their workflows (no Workflow
  // world here: logged and left to recovery, as in production) — keep it quiet.
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
  afterEach(() => void vi.restoreAllMocks());
  const healthAlerts = () =>
    q(`SELECT dedupe_key, body FROM ops_alerts WHERE dedupe_key LIKE 'evidence-incomplete:receipt-shortfalls:amphora-registrations:%'`);
  const route = async () => {
    process.env.CRON_SECRET = "s3cret";
    const { GET } = await import("@/app/api/cron/receipt-shortfalls/route");
    const res = await GET(new Request("https://x.test/api/cron/receipt-shortfalls", { headers: { authorization: "Bearer s3cret" } }));
    return { status: res.status, body: await res.json() };
  };

  it("total: every parcel read fails — unreadable, nothing decided for the parcel, one durable alert naming it; the route answers 200 with the report", async () => {
    world.amphoraFailsOn = () => true;
    const { status, body } = await route();
    expect(status).toBe(200);
    expect(body.evidence.amphora).toMatchObject({
      status: "unreadable",
      answered: 0,
      missed: [{ registrationId: reg, class: "provider-unreadable", failure: "http" }],
      unattempted: [],
      committed: { refreshed: 0, absent: 0, notWritten: 0, projected: 0 },
    });
    // Nothing decided from a read that did not answer: no case, no investigation.
    expect(await cases()).toEqual([]);
    expect(await investigations()).toEqual([]);
    const alerts = await healthAlerts();
    expect(alerts.map((a) => a.dedupe_key)).toEqual([
      `evidence-incomplete:receipt-shortfalls:amphora-registrations:unreadable:${new Date().toISOString().slice(0, 10)}`,
    ]);
    expect(alerts[0].body).toContain(`${reg} [http]`);
    // Once per UTC day, not per run.
    await route();
    expect(await healthAlerts()).toHaveLength(1);
  });

  it("partial: the second page of parcel reads fails — partial, the answered parcels decided and committed, the missed one named and left alone", async () => {
    // 51 parcels: the refresh reads by id in pages of 50 (lib/parcels/refresh.ts fetchEvidence).
    for (let n = 0; n < 50; n++) {
      const po = 10 + n;
      const orderId = String(200 + n);
      const seeded = await seedSubmission(env.pg, { orderId, lines: [line(po)], parcel: { received: "none" } });
      world.byId.push({
        id: `RET ${seeded.registrationId}`,
        order_id: `SHP ${orderId}`,
        external_id: orderId,
        internal_status: "RECEIVED",
        time_received: "2026-10-17T09:00:00",
        time_processed: "2026-10-17T09:05:00",
        items: [{ sku: `SKU-${po}`, quantity: "1", quantity_received: "1" }],
      });
    }
    world.amphoraFailsOn = (call) => call === 2;
    const report = await sweep();
    expect(world.idCalls.map((c) => c.length)).toEqual([50, 1]);
    const [missedId] = world.idCalls[1].map((amphoraId) => amphoraId.replace(/^RET /, ""));
    expect(report.evidence.amphora).toMatchObject({
      status: "partial",
      answered: 50,
      missed: [{ registrationId: missedId, class: "provider-unreadable", failure: "http" }],
      committed: { refreshed: 50, absent: 0, notWritten: 0, projected: 0 },
    });
    // The missed parcel: nothing written from a read that did not answer.
    expect((await q(`SELECT fact_version, status FROM parcel_registrations WHERE id = $1`, [missedId]))[0]).toMatchObject({ fact_version: 0, status: "PENDING" });
    expect((await investigations()).filter((i) => i.registration_id === missedId)).toEqual([]);
    expect((await healthAlerts()).map((a) => a.dedupe_key)).toEqual([
      expect.stringMatching(/^evidence-incomplete:receipt-shortfalls:amphora-registrations:partial:/),
    ]);
  });
});

describe("R1-A10: the sweep's starts and line reads within its one budget", () => {
  it("every parcel's unreserved lines in ONE read; a parcel without any maps to []", async () => {
    const { unreservedLinesOf } = await import("@/lib/parcels/receipt");
    const other = "00000000-0000-4000-8000-0000000000aa";
    const lines = await unreservedLinesOf([reg, other]);
    expect(Array.from(lines.keys()).sort()).toEqual([reg, other].sort());
    expect(lines.get(reg)!.map((l) => l.productsorderId)).toEqual([1, 2]);
    expect(lines.get(other)).toEqual([]);
    expect(await unreservedLinesOf([])).toEqual(new Map());
  });

  /** A parcel the sweep observes (an open short case) whose stored status is behind Amphora's RECEIVED: its refresh records the received milestone. */
  const behindReceived = async () => {
    await sweep(); // opens the short case, so the parcel is observed again
    // Its first observation may already have recorded the milestone: start from none.
    await q(`DELETE FROM shipment_effects WHERE registration_id = $1`, [reg]);
    await q(`UPDATE parcel_registrations SET status = 'APROVED' WHERE id = $1`, [reg]);
    startedEffects.length = 0;
  };
  const milestones = () => q(`SELECT id, state, command_key FROM shipment_effects WHERE registration_id = $1 AND kind = 'notify'`, [reg]);

  it("within the budget: the milestone a refresh recorded is started", async () => {
    await behindReceived();
    await sweep();
    const recorded = await milestones();
    expect(recorded.length).toBeGreaterThan(0);
    expect(startedEffects.sort()).toEqual(recorded.map((r) => String(r.id)).sort());
  });

  it("the budget spent by the Amphora read: the milestone is recorded (durable, undispatched) and never started — recovery's", async () => {
    await behindReceived();
    let t = 0;
    world.onAmphora = () => void (t = 45_000);
    await sweep(new Date(), Budget.of(45_000, () => t));
    const recorded = await milestones();
    expect(recorded.length).toBeGreaterThan(0);
    expect(recorded.every((e) => e.state === "undispatched")).toBe(true);
    expect(startedEffects).toEqual([]);
  });
});
