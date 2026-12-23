import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pickupDatabase } from "./support/pickupDb";

// Proposing and sending, end to end on PGlite, with only the outside
// transports mocked: Shopify (the recipient) and Postmark.

const env = pickupDatabase();
/** A hook around each write transaction: `before` may throw (as Postgres would), `after` sees it committed. */
const tx = vi.hoisted(() => ({
  before: null as null | ((sqlText: string) => void),
  after: null as null | ((sqlText: string) => void | Promise<void>),
}));
vi.mock("@/db/drizzle", async () => {
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const text = (s: any[]) => s.map((x) => dialect.sqlToQuery(x).sql).join("\n;\n");
  return (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: async (s: any) => {
      tx.before?.(text(s));
      const out = await env.transact(s);
      await tx.after?.(text(s));
      return out;
    },
    readQuery: (s: any) => env.readQuery(s),
  });
});

const io = vi.hoisted(() => ({
  recipient: { email: "customer@example.com", customerLocale: "es-ES" } as any,
  postmark: [] as any[],
  postmarkOpts: [] as any[],
  postmarkAnswer: { status: 200, data: { ErrorCode: 0, MessageID: "msg-1" } } as any,
  shopifyCalls: [] as any[],
  onShopify: null as null | (() => void),
  /** When set, the transport's result instead of an answer carrying `recipient` (a typed no-answer, S2). */
  shopifyAnswer: null as any,
}));
vi.mock("@/lib/settlement/shopify", () => ({
  shopifyGraphQL: async (_q: string, _v: any, timeoutMs?: number) => {
    io.shopifyCalls.push({ timeoutMs });
    io.onShopify?.();
    return io.shopifyAnswer ?? { kind: "answer", body: { data: { order: io.recipient } } };
  },
  graphQLErrors: () => null,
}));
vi.mock("axios", () => ({
  default: {
    post: async (_url: string, payload: any, opts: any) => {
      io.postmark.push(payload);
      io.postmarkOpts.push(opts);
      if (io.postmarkAnswer instanceof Error) throw io.postmarkAnswer;
      return io.postmarkAnswer;
    },
  },
}));

const store = await import("@/lib/server/pickupStore");
const reader = await import("@/lib/server/pickupReaderStore");
const notices = await import("@/lib/server/pickupNotices");
const { allowListGls } = await import("@/lib/pickup/glsObservation");

const { Budget, CALL_TIMEOUT_MS } = await import("@/lib/budget");

const cap = { job: "test" } as any;
const grant = { reader: "mac" } as any;
const TODAY = "2026-12-20";
/** A budget as plentiful as the route's whole work budget. */
const plenty = () => Budget.of(240_000);

async function waitingParcel(ns: number[] = [1]) {
  await store.recordDiscovered(cap, ns.map((n) => ({
    amphoraOrderId: `SHP ${n}`, shopifyOrderId: String(n), name: n === 1 ? "#315090" : `#${n}`, carrier: "GLS",
    carrierNumber: String(610000000000 + n), carrierUrl: `https://mygls.gls-spain.es/e/${610000000000 + n}/36201`,
    shippedAt: "2026-12-18T12:00:00Z", status: "SHIPPED",
  })), new Date("2026-12-10T00:00:00Z"));
  await store.ensureRun(cap, TODAY);
  const work = (await reader.readerWork(grant, TODAY))!;
  const body = JSON.parse(readFileSync("docs/superpowers/plans/2026-12-20-pickup-point-alert/fixtures/gls-v5-waiting-at-shop.json", "utf8"));
  const r = allowListGls(body);
  if (!r.ok) throw new Error(r.detail);
  for (const n of ns) {
    const item = work.items.find((i) => i.orderId === `SHP ${n}`)!;
    await reader.recordGlsObservation(grant, { runId: work.runId, orderId: item.orderId, url: item.url }, String(610000000000 + n), r.observation);
  }
}

async function proposeAndApprove() {
  await notices.proposeDue(cap, TODAY, plenty());
  const ids = (await env.pg.query<any>(`SELECT id FROM pickup_proposals WHERE state = 'proposed'`)).rows.map((r) => r.id);
  await store.approveProposals(cap, ids, "santi");
}

beforeAll(async () => {
  await env.ready;
  process.env.POSTMARK_SERVER_TOKEN = "test-token";
});
afterAll(async () => {
  await env.pg.close();
});
beforeEach(async () => {
  await env.reset();
  io.postmark = [];
  io.postmarkOpts = [];
  io.shopifyCalls = [];
  io.onShopify = null;
  io.shopifyAnswer = null;
  tx.before = null;
  tx.after = null;
  io.recipient = { email: "customer@example.com", customerLocale: "es-ES" };
  io.postmarkAnswer = { status: 200, data: { ErrorCode: 0, MessageID: "msg-1" } };
});

describe("sendViaPostmark classifies Postmark's answer", () => {
  it.each([
    [{ status: 200, data: { ErrorCode: 0, MessageID: "m" } }, "accepted"],
    [{ status: 422, data: { ErrorCode: 406, Message: "Inactive recipient" } }, "rejected"],
    [{ status: 200, data: { ErrorCode: 0 } }, "uncertain"],
    [{ status: 500, data: {} }, "uncertain"],
    [new Error("ECONNRESET"), "uncertain"],
  ])("%j → %s", async (answer, kind) => {
    io.postmarkAnswer = answer;
    expect((await notices.sendViaPostmark({}, "t", { ms: 10_000, setBy: "call-cap" })).kind).toBe(kind);
  });
});

describe("readRecipient keeps Shopify's typed cause (Codex review S2)", () => {
  let t = 0;
  const clock = () => t;
  const timeoutError = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

  beforeEach(() => {
    t = 0;
  });

  it("the transport's own TimeoutError on a deadline-set allocation is the budget's", async () => {
    io.shopifyAnswer = { kind: "no-answer", error: "TimeoutError", cause: "transport", thrown: timeoutError() };
    const r = await notices.readRecipient("1", Budget.of(4_000, clock));
    expect(io.shopifyCalls).toEqual([{ timeoutMs: 4_000 }]);
    expect(r).toMatchObject({ lasting: false, exhausted: true });
  });

  it("the deadline's abort counts even when the clock has not yet crossed the deadline", async () => {
    io.shopifyAnswer = { kind: "no-answer", error: "TimeoutError", cause: "transport", thrown: timeoutError() };
    // The clock never moves: no reading of it afterwards could say "exhausted".
    expect(await notices.readRecipient("1", Budget.of(4_000, clock))).toMatchObject({ exhausted: true });
  });

  it("an HTTP 503 Shopify answered is Shopify's, even when the deadline has passed by the time it is classified", async () => {
    io.shopifyAnswer = { kind: "no-answer", error: "HTTP 503", cause: "http", status: 503 };
    io.onShopify = () => {
      t += 5_000; // response processing crosses the 4 s deadline
    };
    const r = await notices.readRecipient("1", Budget.of(4_000, clock));
    expect(r).toEqual({ error: "shopify: HTTP 503", lasting: false });
  });

  it("a network failure on a deadline-set allocation is Shopify's", async () => {
    const reset = Object.assign(new Error("fetch failed"), { name: "TypeError" });
    io.shopifyAnswer = { kind: "no-answer", error: "fetch failed", cause: "transport", thrown: reset };
    io.onShopify = () => {
      t += 5_000;
    };
    expect(await notices.readRecipient("1", Budget.of(4_000, clock))).toEqual({ error: "shopify: fetch failed", lasting: false });
  });

  it("a time-out at the 10 s per-call cap, with deadline left, is Shopify's", async () => {
    io.shopifyAnswer = { kind: "no-answer", error: "TimeoutError", cause: "transport", thrown: timeoutError() };
    const r = await notices.readRecipient("1", Budget.of(240_000, clock));
    expect(io.shopifyCalls).toEqual([{ timeoutMs: CALL_TIMEOUT_MS }]);
    expect(r).toEqual({ error: "shopify: TimeoutError", lasting: false });
  });
});

describe("propose, approve, send", () => {
  it("nothing is sent until an operator approves the version by id", async () => {
    await waitingParcel();
    expect((await notices.proposeDue(cap, TODAY, plenty())).proposed).toBe(1);
    expect(await notices.dispatchDue(cap, TODAY, 10, plenty())).toMatchObject({ sent: 0, superseded: 0, refused: 0, uncertain: 0, stopped: null });
    const [p] = (await env.pg.query<any>(`SELECT id FROM pickup_proposals`)).rows;
    await store.approveProposals(cap, [p.id], "santi");
    expect((await notices.dispatchDue(cap, TODAY, 10, plenty())).sent).toBe(1);
    expect(io.postmark).toHaveLength(1);
    expect(io.postmark[0].To).toBe("customer@example.com");
    expect(io.postmark[0].Subject).toBe("Tu pedido #315090 te espera en un punto de recogida");
    // Never twice.
    expect((await notices.proposeDue(cap, TODAY, plenty())).proposed).toBe(0);
    expect((await notices.dispatchDue(cap, TODAY, 10, plenty())).sent).toBe(0);
    expect(io.postmark).toHaveLength(1);
    expect((await env.pg.query<any>(`SELECT message_id FROM pickup_proposals`)).rows).toEqual([{ message_id: "msg-1" }]);
  });

  it("with the standing approval, the day's email goes out with no approval by id, once", async () => {
    await store.setPolicy(cap, "santi", new Date("2026-12-10T00:00:00Z"));
    const sa = await store.grantStandingApproval(cap, "santi");
    await waitingParcel();
    expect((await notices.proposeDue(cap, TODAY, plenty())).proposed).toBe(1);
    expect((await notices.dispatchDue(cap, TODAY, 10, plenty())).sent).toBe(1);
    expect(io.postmark).toHaveLength(1);
    expect(io.postmark[0].To).toBe("customer@example.com");
    expect((await notices.proposeDue(cap, TODAY, plenty())).proposed).toBe(0);
    expect((await notices.dispatchDue(cap, TODAY, 10, plenty())).sent).toBe(0);
    expect((await env.pg.query<any>(`SELECT approved_by, standing_approval_id, message_id FROM pickup_proposals`)).rows).toEqual([
      { approved_by: null, standing_approval_id: sa, message_id: "msg-1" },
    ]);
    // The evening digest reads the attempt ledger by the Madrid date of the dispatch.
    const { madridDate } = await import("@/lib/returnWindow");
    const digest = await store.readSendDigest(madridDate(new Date()));
    expect(digest.dispatched).toEqual([
      expect.objectContaining({ order_name: "#315090", purpose: "first", outcome: "accepted", message_id: "msg-1", locale: "es" }),
    ]);
    expect(digest.notSent).toEqual([]);
  });

  it("under a standing approval a changed recipient before the send still supersedes: nothing is sent", async () => {
    await store.setPolicy(cap, "santi", new Date("2026-12-10T00:00:00Z"));
    await store.grantStandingApproval(cap, "santi");
    await waitingParcel();
    await notices.proposeDue(cap, TODAY, plenty());
    io.recipient = { email: "changed@example.com", customerLocale: "es-ES" };
    expect(await notices.dispatchDue(cap, TODAY, 10, plenty())).toMatchObject({ sent: 0, superseded: 1 });
    expect(io.postmark).toHaveLength(0);
  });

  it("a changed recipient before the send supersedes the version: nothing is sent", async () => {
    await waitingParcel();
    await proposeAndApprove();
    io.recipient = { email: "new@example.com", customerLocale: "es" };
    expect(await notices.dispatchDue(cap, TODAY, 10, plenty())).toMatchObject({ sent: 0, superseded: 1 });
    expect(io.postmark).toHaveLength(0);
  });

  it("an uncertain send is never repeated", async () => {
    await waitingParcel();
    await proposeAndApprove();
    io.postmarkAnswer = new Error("ETIMEDOUT");
    expect((await notices.dispatchDue(cap, TODAY, 10, plenty())).uncertain).toBe(1);
    io.postmarkAnswer = { status: 200, data: { ErrorCode: 0, MessageID: "m" } };
    await proposeAndApprove();
    expect((await notices.dispatchDue(cap, TODAY, 10, plenty())).sent).toBe(0);
    expect(io.postmark).toHaveLength(1);
  });

  it("a customer with an English locale gets English", async () => {
    io.recipient = { email: "c@example.com", customerLocale: "en" };
    await waitingParcel();
    await proposeAndApprove();
    await notices.dispatchDue(cap, TODAY, 10, plenty());
    expect(io.postmark[0].Subject).toBe("Your order #315090 is waiting at a pickup point");
  });

  it("a Shopify order with no email becomes a durable review, not a line in one run's report (M9)", async () => {
    io.recipient = { email: null, customerLocale: "es" };
    await waitingParcel();
    expect((await notices.proposeDue(cap, TODAY, plenty())).proposed).toBe(0);
    expect((await env.pg.query<any>(`SELECT reason FROM parcel_reviews`)).rows).toEqual([{ reason: "no_recipient" }]);
  });

  it("a changed customer language voids the approval: nothing is sent (B5)", async () => {
    await waitingParcel();
    await proposeAndApprove();
    io.recipient = { email: "customer@example.com", customerLocale: "en" };
    expect(await notices.dispatchDue(cap, TODAY, 10, plenty())).toMatchObject({ sent: 0, superseded: 1 });
    expect(io.postmark).toHaveLength(0);
  });
});

describe("one budget, end to end (plan 2026-12-23 §5.2)", () => {
  let t = 0;
  const clock = () => t;
  const budget = (ms: number) => Budget.of(ms, clock);
  const proposals = async () => (await env.pg.query<any>(`SELECT state, dispatched_at FROM pickup_proposals ORDER BY created_at`)).rows;

  beforeEach(() => {
    t = 0;
  });

  it("proposal construction stops when its share runs out; what it did not reach is listed and proposed next run", async () => {
    await waitingParcel([1, 2]);
    io.onShopify = () => {
      t += 61_000; // the first recipient read outlasts the 60 s share
    };
    const first = await notices.proposeDue(cap, TODAY, budget(60_000));
    expect(first).toMatchObject({ proposed: 1, exhausted: true, unattempted: ["SHP 2"] });
    expect(io.shopifyCalls).toHaveLength(1);
    io.onShopify = null;
    expect(await notices.proposeDue(cap, TODAY, budget(60_000))).toMatchObject({ proposed: 1, exhausted: false, unattempted: [] });
  });

  it("every recipient read takes its timeout from the budget: min(remaining, 10 s)", async () => {
    await waitingParcel();
    await notices.proposeDue(cap, TODAY, budget(4_000));
    expect(io.shopifyCalls).toEqual([{ timeoutMs: 4_000 }]);
  });

  it("before the claim: with 15 s left (less than two full calls) nothing is claimed, read or sent", async () => {
    await waitingParcel();
    await proposeAndApprove();
    io.shopifyCalls = [];
    expect(await notices.dispatchDue(cap, TODAY, 10, budget(15_000))).toMatchObject({ sent: 0, stopped: "budget-exhausted", leftClaimed: 0 });
    expect(io.shopifyCalls).toHaveLength(0);
    expect(io.postmark).toHaveLength(0);
    expect(await proposals()).toEqual([{ state: "approved", dispatched_at: null }]);
  });

  it("after the claim: time gone, the claim is left undispatched and unsuperseded, and recovered once its lease expires", async () => {
    await waitingParcel();
    await proposeAndApprove();
    io.shopifyCalls = [];
    tx.after = (text) => {
      if (/INSERT INTO pickup_attempts/.test(text)) t += 30_000; // the claim took 30 s of 45
    };
    expect(await notices.dispatchDue(cap, TODAY, 10, budget(45_000))).toMatchObject({ sent: 0, superseded: 0, stopped: "budget-exhausted", leftClaimed: 1 });
    expect(io.shopifyCalls).toHaveLength(0);
    expect(await proposals()).toEqual([{ state: "claimed", dispatched_at: null }]);
    tx.after = null;
    await env.pg.exec(`UPDATE pickup_proposals SET lease_until = now() - interval '1 second'`);
    expect(await notices.dispatchDue(cap, TODAY, 10, plenty())).toMatchObject({ sent: 1 });
    expect(io.postmark).toHaveLength(1);
  });

  it("during the lock: the wait is bounded by the budget (lock_timeout), and a lock time-out leaves the claim recoverable", async () => {
    await waitingParcel();
    await proposeAndApprove();
    let lockTimeout: string | null = null;
    tx.before = (text) => {
      const m = /SET LOCAL lock_timeout = (\d+)/.exec(text);
      if (m) {
        lockTimeout = m[1];
        throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
      }
    };
    expect(await notices.dispatchDue(cap, TODAY, 10, budget(60_000))).toMatchObject({ sent: 0, superseded: 0, stopped: "budget-exhausted", leftClaimed: 1 });
    expect(Number(lockTimeout)).toBe(60_000 - CALL_TIMEOUT_MS);
    expect(io.postmark).toHaveLength(0);
    expect(await proposals()).toEqual([{ state: "claimed", dispatched_at: null }]);
  });

  it("any other failure under the lock is not exhaustion: it propagates", async () => {
    await waitingParcel();
    await proposeAndApprove();
    tx.before = (text) => {
      if (/SET LOCAL lock_timeout/.test(text)) throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    };
    await expect(notices.dispatchDue(cap, TODAY, 10, plenty())).rejects.toThrow(/deadlock/);
  });

  it("after authorization: no time left at the Postmark boundary is recorded as uncertain under the fence, never sent, never resent", async () => {
    await waitingParcel();
    await proposeAndApprove();
    tx.after = (text) => {
      if (/SET LOCAL lock_timeout/.test(text)) t += 60_000;
    };
    expect(await notices.dispatchDue(cap, TODAY, 10, budget(60_000))).toMatchObject({ sent: 0, uncertain: 1 });
    expect(io.postmark).toHaveLength(0);
    expect((await env.pg.query<any>(`SELECT state, error FROM pickup_proposals`)).rows).toEqual([
      { state: "uncertain", error: expect.stringMatching(/not sent/) },
    ]);
    tx.after = null;
    await proposeAndApprove();
    expect((await notices.dispatchDue(cap, TODAY, 10, plenty())).sent).toBe(0);
    expect(io.postmark).toHaveLength(0);
  });

  it("during Postmark: its timeout is recomputed at the call (min(remaining, 10 s)); a time-out is uncertain and never resent", async () => {
    await waitingParcel();
    await proposeAndApprove();
    io.onShopify = () => {
      t += 9_000; // 16 s left after the recipient read: authorization is admitted (≥ 10 s + the lock's minimum)
    };
    tx.after = (text) => {
      if (/SET LOCAL lock_timeout/.test(text)) t += 8_000; // the authorization's statements took 8 s: 8 s left at the call
    };
    io.postmarkAnswer = Object.assign(new Error("timeout"), { code: "ECONNABORTED" });
    expect(await notices.dispatchDue(cap, TODAY, 10, budget(25_000))).toMatchObject({ sent: 0, uncertain: 1 });
    expect(io.postmarkOpts.map((o) => o.timeout)).toEqual([8_000]);
    io.postmarkAnswer = { status: 200, data: { ErrorCode: 0, MessageID: "m" } };
    tx.after = null;
    io.onShopify = null;
    expect((await notices.dispatchDue(cap, TODAY, 10, plenty())).sent).toBe(0);
    expect(io.postmark).toHaveLength(1);
  });

  it("a claim whose lease lapsed before authorization is not superseded: the version stays valid and is sent on a later claim", async () => {
    await waitingParcel();
    await proposeAndApprove();
    tx.after = async (text) => {
      if (/INSERT INTO pickup_attempts/.test(text)) {
        tx.after = null;
        await env.pg.exec(`UPDATE pickup_proposals SET lease_until = now() - interval '1 second'`);
      }
    };
    expect(await notices.dispatchDue(cap, TODAY, 1, plenty())).toMatchObject({ sent: 0, superseded: 0, fenceLost: 1 });
    expect(await proposals()).toEqual([{ state: "claimed", dispatched_at: null }]);
    expect(await notices.dispatchDue(cap, TODAY, 10, plenty())).toMatchObject({ sent: 1 });
  });

  it("a send whose outcome the fence refuses to record is not counted as sent", async () => {
    await waitingParcel();
    await proposeAndApprove();
    tx.after = async (text) => {
      if (/SET LOCAL lock_timeout/.test(text)) {
        tx.after = null;
        await env.pg.exec(`UPDATE pickup_proposals SET lease_gen = lease_gen + 1`); // taken over after authorization
      }
    };
    expect(await notices.dispatchDue(cap, TODAY, 10, plenty())).toMatchObject({ sent: 0, unrecorded: 1 });
    expect(io.postmark).toHaveLength(1);
  });

  it("the business limit holds whatever time remains", async () => {
    await waitingParcel([1, 2]);
    await proposeAndApprove();
    expect(await notices.dispatchDue(cap, TODAY, 1, plenty())).toMatchObject({ sent: 1, stopped: "limit" });
    expect(io.postmark).toHaveLength(1);
  });
});
