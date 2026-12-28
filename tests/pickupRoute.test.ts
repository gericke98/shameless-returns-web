import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pickupDatabase } from "./support/pickupDb";

// The pickup cron end to end (plan 2026-12-23-f4-pickup-integration.md §5.1,
// §5.2, §5.6) on PGlite with the pickup schema and the ops-alert outbox, with
// only the outside transports controlled: Amphora (the transport under the one
// paged reader), Shopify (the recipient), Postmark — and the clock.

const env = pickupDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  })
);

const io = vi.hoisted(() => ({
  /** Amphora's answer to one request (url, query) → page, or an Error to throw. */
  amphora: (_url: string, _query: any): any => ({ orders: [], next_url: null }),
  amphoraCalls: [] as any[],
  recipient: { email: "customer@example.com", customerLocale: "es-ES" } as any,
  shopifyCalls: [] as any[],
  shopify: null as null | (() => any),
  postmark: [] as any[],
  postmarkAnswer: null as null | ((payload: any, opts: any) => any),
}));
vi.mock("@/lib/server/amphoraTransport", () => ({
  amphoraCall: async (_cfg: any, _m: string, url: string, opts: any) => {
    io.amphoraCalls.push({ url, query: opts.query, timeout: opts.timeout });
    const page = io.amphora(url, opts.query);
    if (page instanceof Error) throw page;
    return page;
  },
}));
vi.mock("@/lib/settlement/shopify", () => ({
  shopifyGraphQL: async (_q: string, _v: any, timeoutMs?: number) => {
    io.shopifyCalls.push({ timeoutMs });
    if (io.shopify) return io.shopify();
    return { kind: "answer", body: { data: { order: io.recipient } } };
  },
  graphQLErrors: () => null,
}));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      post: async (_url: string, payload: any, opts: any) => {
        io.postmark.push({ payload, timeout: opts?.timeout });
        if (io.postmarkAnswer) return io.postmarkAnswer(payload, opts);
        return { status: 200, data: { ErrorCode: 0, MessageID: `msg-${io.postmark.length}` } };
      },
    },
  };
});
vi.mock("@/lib/server/opsAlertOutbox", async () => {
  const { opsAlertInsert } = await import("@/db/opsAlertInsert");
  return {
    enqueueOpsAlert: async (alert: any) => ((await env.transact([opsAlertInsert(alert)]))[0] ?? []).length === 1,
  };
});

const { GET } = await import("@/app/api/cron/pickup/route");
const store = await import("@/lib/server/pickupStore");
const reader = await import("@/lib/server/pickupReaderStore");
const { allowListGls } = await import("@/lib/pickup/glsObservation");

const cap = { job: "test" } as any;
const grant = { reader: "mac" } as any;
const OPEN_FROM = new Date("2026-12-10T00:00:00Z");
const ORDERS = "https://api.amphora.test/v1/Shameless/orders";

const q = async (text: string) => (await env.pg.query<any>(text)).rows;
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((r) => r.dedupe_key);
const evidenceAlerts = async () => (await alerts()).filter((k) => k.startsWith("evidence-incomplete:"));
const run = async () => (await GET(new Request("https://x.test/api/cron/pickup", { headers: { authorization: "Bearer cron" } }))).json();
/** The clock: the route and its budget read Date.now(). */
const at = (iso: string) => vi.setSystemTime(new Date(iso));
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

const amphoraOrder = (n: number, over: any = {}) => ({
  id: `SHP ${n}`,
  name: `#${n}`,
  time: "2026-12-18T10:00:00+00:00",
  time_shipping: "2026-12-18T12:00:00+00:00",
  internal_status: "SHIPPED",
  carrier: "GLS",
  carrier_number: String(610000000000 + n),
  carrier_url: `https://mygls.gls-spain.es/e/${610000000000 + n}/36201`,
  ...over,
});
/** Amphora answers discovery with `since` and each id batch with the asked ids found in `byId`. */
function amphoraAnswers(since: any[] | Error, byId: Record<string, any> = {}) {
  io.amphora = (_url, query) => {
    if (query?.created_after) return since instanceof Error ? since : { orders: since, next_url: null };
    if (query?.ids) return { orders: String(query.ids).split(",").flatMap((id) => (byId[id] ? [byId[id]] : [])), next_url: null };
    return new Error("unexpected request");
  };
}
const http503 = () => Object.assign(new Error("503"), { response: { status: 503 } });

const facts = (n: number) => ({
  amphoraOrderId: `SHP ${n}`, shopifyOrderId: String(n), name: `#${n}`, carrier: "GLS", carrierNumber: String(610000000000 + n),
  carrierUrl: `https://mygls.gls-spain.es/e/${610000000000 + n}/36201`, shippedAt: "2026-12-18T12:00:00Z", status: "SHIPPED",
});

async function waitingParcel(n: number | number[] = 1, today = "2026-12-20") {
  const ns = Array.isArray(n) ? n : [n];
  await store.recordDiscovered(cap, ns.map((k) => ({ ...facts(k), createdAt: "2026-12-18T10:00:00Z" })), OPEN_FROM);
  await store.ensureRun(cap, today);
  const work = (await reader.readerWork(grant, today))!;
  const body = JSON.parse(readFileSync("docs/superpowers/plans/2026-12-20-pickup-point-alert/fixtures/gls-v5-waiting-at-shop.json", "utf8"));
  const r = allowListGls(body);
  if (!r.ok) throw new Error(r.detail);
  for (const k of ns) {
    const item = work.items.find((i) => i.orderId === `SHP ${k}`)!;
    await reader.recordGlsObservation(grant, { runId: work.runId, orderId: item.orderId, url: item.url }, String(610000000000 + k), r.observation);
  }
}

beforeAll(async () => {
  await env.ready;
  await env.pg.exec(readFileSync("drizzle/0004_ops_alerts.sql", "utf8"));
});
afterAll(async () => {
  await env.pg.close();
});
beforeEach(async () => {
  await env.reset();
  await env.pg.exec(`DELETE FROM ops_alerts`);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("CRON_SECRET", "cron");
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", "https://api.amphora.test/v1");
  vi.stubEnv("POSTMARK_SERVER_TOKEN", "pm-token");
  vi.stubEnv("PICKUP_EMAILS_ENABLED", "true");
  io.amphoraCalls = [];
  io.shopifyCalls = [];
  io.shopify = null;
  io.postmark = [];
  io.postmarkAnswer = null;
  io.recipient = { email: "customer@example.com", customerLocale: "es-ES" };
  amphoraAnswers([]);
  await store.setPolicy(cap, "santi", OPEN_FROM);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("discovery and reread through the one reader (§5.1)", () => {
  it("an unreadable discovery records nothing, keeps the cursor, and is reported durably as unreadable", async () => {
    at("2026-12-20T05:00:00Z"); // 06:00 Madrid
    await store.recordDiscovered(cap, [{ ...facts(1), createdAt: "2026-12-18T10:00:00Z" }], OPEN_FROM);
    const before = await store.discoveryCursor(OPEN_FROM);
    amphoraAnswers(http503(), { "SHP 1": amphoraOrder(1, { time: "2026-12-23T10:00:00+00:00", internal_status: "DELIVERED_TO_CARRIER" }) });
    const report = await run();
    expect(report.discovered).toMatchObject({ status: "unreadable", failure: "http" });
    // The reread still refreshes the live order's facts, but never the cursor.
    expect(report.reread).toMatchObject({ status: "complete", requested: 1, absent: [] });
    expect(await store.discoveryCursor(OPEN_FROM)).toEqual(before);
    expect(await q(`SELECT amphora_status FROM outbound_orders`)).toEqual([{ amphora_status: "DELIVERED_TO_CARRIER" }]);
    expect(await alerts()).toEqual(["evidence-incomplete:pickup:amphora-orders-discovery:unreadable:2026-12-20"]);
  });

  it("a discovery cut by its own time share is budget-exhausted, a different status from unreadable", async () => {
    at("2026-12-20T05:00:00Z");
    io.amphora = (_url, query) => {
      if (query?.created_after) {
        advance(61_000); // the page arrives after the 60 s discovery share
        return { orders: [amphoraOrder(1)], next_url: null };
      }
      return { orders: [], next_url: null };
    };
    const report = await run();
    expect(report.discovered).toMatchObject({ status: "budget-exhausted", failure: "budget-exhausted" });
    expect(await q(`SELECT count(*)::int AS n FROM outbound_orders`)).toEqual([{ n: 0 }]);
    expect(await alerts()).toEqual(["evidence-incomplete:pickup:amphora-orders-discovery:budget-exhausted:2026-12-20"]);
  });

  // Codex review S5: the health markers' day is the run's Madrid date (CET in
  // December: Madrid midnight is 23:00 UTC), not the UTC date.
  it("two failures in one Madrid day that straddle UTC midnight share one marker (00:45 and 01:15 Madrid)", async () => {
    amphoraAnswers(http503());
    at("2026-12-20T23:45:00Z"); // 00:45 Madrid on the 21st; the 20th in UTC
    expect((await run()).discovered).toMatchObject({ status: "unreadable" });
    at("2026-12-21T00:15:00Z"); // 01:15 Madrid on the 21st; the 21st in UTC
    expect((await run()).discovered).toMatchObject({ status: "unreadable" });
    expect(await evidenceAlerts()).toEqual(["evidence-incomplete:pickup:amphora-orders-discovery:unreadable:2026-12-21"]);
  });

  it("two failures on either side of Madrid midnight within one UTC day are two markers (23:45 and 00:15 Madrid)", async () => {
    amphoraAnswers(http503());
    at("2026-12-20T22:45:00Z"); // 23:45 Madrid on the 20th
    await run();
    at("2026-12-20T23:15:00Z"); // 00:15 Madrid on the 21st; still the 20th in UTC
    await run();
    // (At 23:45 Madrid the coverage step alerts too; only the evidence markers are compared.)
    expect(await evidenceAlerts()).toEqual([
      "evidence-incomplete:pickup:amphora-orders-discovery:unreadable:2026-12-20",
      "evidence-incomplete:pickup:amphora-orders-discovery:unreadable:2026-12-21",
    ]);
  });

  it("a reread answer naming an order it was not asked about writes nothing and is unreadable; absence is reported as absence", async () => {
    at("2026-12-20T05:00:00Z");
    await store.recordDiscovered(cap, [{ ...facts(1), shippedAt: null, status: "PROCESSING" }], OPEN_FROM);
    io.amphora = (_url, query) => (query?.ids ? { orders: [amphoraOrder(1), amphoraOrder(2)], next_url: null } : { orders: [], next_url: null });
    let report = await run();
    expect(report.reread).toMatchObject({ status: "unreadable", failure: "foreign-id" });
    expect(await q(`SELECT amphora_order_id, stage FROM outbound_orders`)).toEqual([{ amphora_order_id: "SHP 1", stage: "unshipped" }]);
    expect(await alerts()).toEqual(["evidence-incomplete:pickup:amphora-orders-reread:unreadable:2026-12-20"]);
    // A complete answer without the order: successful absence, its own report.
    amphoraAnswers([], {});
    report = await run();
    expect(report.reread).toMatchObject({ status: "complete", absent: ["SHP 1"] });
    expect(await alerts()).toContain("pickup-reread-missing:2026-12-20");
  });
});

describe("one budget from the handler's first line (§5.2)", () => {
  it("every outside call is bounded by it, and a dispatch that runs out of time is reported durably and finished by the next run, once", async () => {
    at("2026-12-20T09:00:00Z"); // 10:00 Madrid
    await store.grantStandingApproval(cap, "santi");
    await waitingParcel(1);
    let first = true;
    io.shopify = () => {
      if (first) advance(225_000); // the proposal's recipient read leaves 15 s of the 240 s work budget
      first = false;
      return { kind: "answer", body: { data: { order: io.recipient } } };
    };
    const report = await run();
    expect(report.proposals).toMatchObject({ proposed: 1, exhausted: false });
    expect(report.dispatch).toMatchObject({ sent: 0, stopped: "budget-exhausted", leftClaimed: 0 });
    // Housekeeping still ran after the work budget.
    expect(report).toHaveProperty("abandoned");
    expect(report).toHaveProperty("aged");
    expect(io.postmark).toHaveLength(0);
    expect(await alerts()).toContain("pickup-budget-exhausted:dispatch:2026-12-20");
    expect(await q(`SELECT state FROM pickup_proposals`)).toEqual([{ state: "approved" }]);
    for (const c of io.shopifyCalls) expect(c.timeoutMs).toBeLessThanOrEqual(10_000);
    // The next run sends it, once; every Postmark call had at most 10 s.
    advance(15 * 60_000);
    expect((await run()).dispatch).toMatchObject({ sent: 1, stopped: null });
    expect((await run()).dispatch).toMatchObject({ sent: 0 });
    expect(io.postmark).toHaveLength(1);
    expect(io.postmark[0].timeout).toBe(10_000);
  });

  it("proposal construction stops at its share and says so durably; the rest is proposed next run", async () => {
    at("2026-12-20T09:00:00Z");
    vi.stubEnv("PICKUP_EMAILS_ENABLED", "false");
    await waitingParcel([1, 2]);
    let first = true;
    io.shopify = () => {
      if (first) advance(61_000);
      first = false;
      return { kind: "answer", body: { data: { order: io.recipient } } };
    };
    const report = await run();
    expect(report.proposals).toMatchObject({ proposed: 1, exhausted: true, unattempted: ["SHP 2"] });
    expect(await alerts()).toContain("pickup-budget-exhausted:proposals:2026-12-20");
    expect((await run()).proposals).toMatchObject({ proposed: 1, exhausted: false });
  });
});

describe("its communications: once each, by Madrid date, classified (§5.6)", () => {
  const count = async (key: string) => (await q(`SELECT count(*)::int AS n FROM ops_alerts WHERE dedupe_key = '${key}'`))[0].n;

  it("coverage is alerted once per run, the morning digest once per run, and a delivered alert is never queued again", async () => {
    at("2026-12-20T10:00:00Z"); // 11:00 Madrid
    amphoraAnswers([], { "SHP 1": amphoraOrder(1) });
    await store.recordDiscovered(cap, [{ ...facts(1), createdAt: "2026-12-18T10:00:00Z" }], OPEN_FROM);
    const first = await run();
    const runId = first.coverage.runId;
    expect(first.coverage).toMatchObject({ startedAt: null, total: 1, pending: 1 });
    await run();
    expect(await count(`pickup-coverage:${runId}`)).toBe(1);
    // The outbox delivered it; the next run still finds the marker and queues nothing.
    await env.pg.query(`UPDATE ops_alerts SET accepted_at = now()`);
    await run();
    expect(await count(`pickup-coverage:${runId}`)).toBe(1);
    // The Mac reads the parcel: coverage complete, the digest goes out once.
    await waitingParcel(1);
    await run();
    await run();
    expect(await count(`pickup:${runId}`)).toBe(1);
    expect(await alerts()).toEqual([`pickup-coverage:${runId}`, `pickup:${runId}`]);
  });

  it("the evening digest is keyed by the Madrid date: none after Madrid midnight, the next one the next Madrid evening", async () => {
    const { sendDigestKey } = await import("@/lib/pickup/selections");
    vi.stubEnv("PICKUP_EMAILS_ENABLED", "false");
    at("2026-12-20T20:30:00Z"); // 21:30 Madrid on the 20th
    await run();
    await run();
    expect(await count(sendDigestKey("2026-12-20"))).toBe(1);
    at("2026-12-20T23:30:00Z"); // 00:30 Madrid on the 21st (still the 20th in UTC)
    expect((await run()).hour).toBe(0);
    expect((await alerts()).filter((k) => k.startsWith("pickup-sent:"))).toEqual(["pickup-sent:2026-12-20"]);
    at("2026-12-21T20:30:00Z");
    await run();
    expect((await alerts()).filter((k) => k.startsWith("pickup-sent:"))).toEqual(["pickup-sent:2026-12-20", "pickup-sent:2026-12-21"]);
  });

  it("a step that throws is classified as that step's failure, once per Madrid date, and the other steps still run", async () => {
    at("2026-12-20T05:00:00Z"); // 06:00 Madrid
    await env.pg.exec(`ALTER TABLE parcel_reviews RENAME TO parcel_reviews_away`);
    try {
      const report = await run();
      expect(report.abandoned).toMatch(/^failed: /);
      expect(report.aged).toMatch(/^failed: /);
      expect(report.discovered).toMatchObject({ status: "complete" });
      await run();
    } finally {
      await env.pg.exec(`ALTER TABLE parcel_reviews_away RENAME TO parcel_reviews`);
    }
    expect(await alerts()).toEqual(["pickup-step-failed:abandoned:2026-12-20", "pickup-step-failed:aged:2026-12-20"]);
  });
});
