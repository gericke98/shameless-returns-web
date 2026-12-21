import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pickupDatabase } from "./support/pickupDb";

// Proposing and sending, end to end on PGlite, with only the outside
// transports mocked: Shopify (the recipient) and Postmark.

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
  recipient: { email: "customer@example.com", customerLocale: "es-ES" } as any,
  postmark: [] as any[],
  postmarkAnswer: { status: 200, data: { ErrorCode: 0, MessageID: "msg-1" } } as any,
}));
vi.mock("@/lib/settlement/shopify", () => ({
  shopifyGraphQL: async () => ({ kind: "answer", body: { data: { order: io.recipient } } }),
  graphQLErrors: () => null,
}));
vi.mock("axios", () => ({
  default: {
    post: async (_url: string, payload: any) => {
      io.postmark.push(payload);
      if (io.postmarkAnswer instanceof Error) throw io.postmarkAnswer;
      return io.postmarkAnswer;
    },
  },
}));

const store = await import("@/lib/server/pickupStore");
const reader = await import("@/lib/server/pickupReaderStore");
const notices = await import("@/lib/server/pickupNotices");
const { allowListGls } = await import("@/lib/pickup/glsObservation");

const cap = { job: "test" } as any;
const grant = { reader: "mac" } as any;
const TODAY = "2026-12-20";

async function waitingParcel() {
  await store.recordDiscovered(cap, [{
    amphoraOrderId: "SHP 1", shopifyOrderId: "1", name: "#315090", carrier: "GLS", carrierNumber: "610000000001",
    carrierUrl: "https://mygls.gls-spain.es/e/610000000001/36201", shippedAt: "2026-12-18T12:00:00Z", status: "SHIPPED",
  }], new Date("2026-12-10T00:00:00Z"));
  await store.ensureRun(cap, TODAY);
  const work = (await reader.readerWork(grant, TODAY))!;
  const body = JSON.parse(readFileSync("docs/superpowers/plans/2026-12-20-pickup-point-alert/fixtures/gls-v5-waiting-at-shop.json", "utf8"));
  const r = allowListGls(body);
  if (!r.ok) throw new Error(r.detail);
  await reader.recordGlsObservation(grant, { runId: work.runId, orderId: "SHP 1", url: work.items[0].url }, "610000000001", r.observation);
}

async function proposeAndApprove() {
  await notices.proposeDue(cap, TODAY);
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
    expect((await notices.sendViaPostmark({}, "t")).kind).toBe(kind);
  });
});

describe("propose, approve, send", () => {
  it("nothing is sent until an operator approves the version by id", async () => {
    await waitingParcel();
    expect((await notices.proposeDue(cap, TODAY)).proposed).toBe(1);
    expect(await notices.dispatchDue(cap, TODAY, 10)).toEqual({ sent: 0, superseded: 0, refused: 0, uncertain: 0 });
    const [p] = (await env.pg.query<any>(`SELECT id FROM pickup_proposals`)).rows;
    await store.approveProposals(cap, [p.id], "santi");
    expect((await notices.dispatchDue(cap, TODAY, 10)).sent).toBe(1);
    expect(io.postmark).toHaveLength(1);
    expect(io.postmark[0].To).toBe("customer@example.com");
    expect(io.postmark[0].Subject).toBe("Tu pedido #315090 te espera en un punto de recogida");
    // Never twice.
    expect((await notices.proposeDue(cap, TODAY)).proposed).toBe(0);
    expect((await notices.dispatchDue(cap, TODAY, 10)).sent).toBe(0);
    expect(io.postmark).toHaveLength(1);
    expect((await env.pg.query<any>(`SELECT message_id FROM pickup_proposals`)).rows).toEqual([{ message_id: "msg-1" }]);
  });

  it("with the standing approval, the day's email goes out with no approval by id, once", async () => {
    await store.setPolicy(cap, "santi", new Date("2026-12-10T00:00:00Z"));
    const sa = await store.grantStandingApproval(cap, "santi");
    await waitingParcel();
    expect((await notices.proposeDue(cap, TODAY)).proposed).toBe(1);
    expect((await notices.dispatchDue(cap, TODAY, 10)).sent).toBe(1);
    expect(io.postmark).toHaveLength(1);
    expect(io.postmark[0].To).toBe("customer@example.com");
    expect((await notices.proposeDue(cap, TODAY)).proposed).toBe(0);
    expect((await notices.dispatchDue(cap, TODAY, 10)).sent).toBe(0);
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
    await notices.proposeDue(cap, TODAY);
    io.recipient = { email: "changed@example.com", customerLocale: "es-ES" };
    expect(await notices.dispatchDue(cap, TODAY, 10)).toMatchObject({ sent: 0, superseded: 1 });
    expect(io.postmark).toHaveLength(0);
  });

  it("a changed recipient before the send supersedes the version: nothing is sent", async () => {
    await waitingParcel();
    await proposeAndApprove();
    io.recipient = { email: "new@example.com", customerLocale: "es" };
    expect(await notices.dispatchDue(cap, TODAY, 10)).toMatchObject({ sent: 0, superseded: 1 });
    expect(io.postmark).toHaveLength(0);
  });

  it("an uncertain send is never repeated", async () => {
    await waitingParcel();
    await proposeAndApprove();
    io.postmarkAnswer = new Error("ETIMEDOUT");
    expect((await notices.dispatchDue(cap, TODAY, 10)).uncertain).toBe(1);
    io.postmarkAnswer = { status: 200, data: { ErrorCode: 0, MessageID: "m" } };
    await proposeAndApprove();
    expect((await notices.dispatchDue(cap, TODAY, 10)).sent).toBe(0);
    expect(io.postmark).toHaveLength(1);
  });

  it("a customer with an English locale gets English", async () => {
    io.recipient = { email: "c@example.com", customerLocale: "en" };
    await waitingParcel();
    await proposeAndApprove();
    await notices.dispatchDue(cap, TODAY, 10);
    expect(io.postmark[0].Subject).toBe("Your order #315090 is waiting at a pickup point");
  });

  it("a Shopify order with no email becomes a durable review, not a line in one run's report (M9)", async () => {
    io.recipient = { email: null, customerLocale: "es" };
    await waitingParcel();
    expect((await notices.proposeDue(cap, TODAY)).proposed).toBe(0);
    expect((await env.pg.query<any>(`SELECT reason FROM parcel_reviews`)).rows).toEqual([{ reason: "no_recipient" }]);
  });

  it("a changed customer language voids the approval: nothing is sent (B5)", async () => {
    await waitingParcel();
    await proposeAndApprove();
    io.recipient = { email: "customer@example.com", customerLocale: "en" };
    expect(await notices.dispatchDue(cap, TODAY, 10)).toMatchObject({ sent: 0, superseded: 1 });
    expect(io.postmark).toHaveLength(0);
  });
});
