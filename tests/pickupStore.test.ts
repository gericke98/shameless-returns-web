import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pickupDatabase } from "./support/pickupDb";

// The pickup ledger on a real Postgres (PGlite), plan
// docs/superpowers/plans/2026-12-20-pickup-point-mac-reader.md: discovery,
// the reader's assigned-only writes, evidence versions, and the fenced
// dispatch, including the Codex round-2 acceptance cases.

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

const store = await import("@/lib/server/pickupStore");
const reader = await import("@/lib/server/pickupReaderStore");
const { allowListGls } = await import("@/lib/pickup/glsObservation");

const cap = { job: "test" } as any;
const grant = { reader: "mac-test" } as any;
const TODAY = "2026-12-20";
const OPEN_FROM = new Date("2026-12-10T00:00:00Z");

const glsFixture = (name: string) =>
  JSON.parse(readFileSync(`docs/superpowers/plans/2026-12-20-pickup-point-alert/fixtures/gls-v5-${name}.json`, "utf8"));
const obs = (name: string, edit?: (f: any) => void) => {
  const body = glsFixture(name);
  edit?.(body.found);
  const r = allowListGls(body);
  if (!r.ok) throw new Error(r.detail);
  return r.observation;
};

const order = (n: number, over: Partial<import("@/lib/server/pickupStore").DiscoveredOrder> = {}) => ({
  amphoraOrderId: `SHP ${n}`,
  shopifyOrderId: String(n),
  name: `#${n}`,
  carrier: "GLS",
  carrierNumber: `CN${n}`,
  carrierUrl: `https://mygls.gls-spain.es/e/${n}/00000`,
  shippedAt: "2026-12-18T12:00:00Z",
  status: "SHIPPED",
  ...over,
});

const q = async (text: string) => (await env.pg.query<any>(text)).rows;

async function observe(n: number, fixture: string, edit?: (f: any) => void) {
  const work = await reader.readerWork(grant, TODAY);
  const item = work!.items.find((i) => i.orderId === `SHP ${n}`)!;
  return reader.recordGlsObservation(grant, { runId: work!.runId, orderId: item.orderId, url: item.url }, obs(fixture, edit));
}

/** A fresh run for a later day, so the same order can be observed again. */
async function nextDay(day: string) {
  await store.ensureRun(cap, day);
  const work = await reader.readerWork(grant, day);
  return work!;
}

async function proposeAll(today = TODAY, approvedBy: string | null = "santi") {
  const ids: string[] = [];
  for (const c of await store.proposalCandidates(today)) {
    const id = await store.insertProposal(cap, {
      candidate: c,
      recipient: "customer@example.com",
      locale: "es",
      content: { deadline: c.reading.deadline, point: c.reading.point },
      contentHash: "h",
      approvedBy,
    });
    if (id) ids.push(id);
  }
  return ids;
}

beforeAll(async () => {
  await env.ready;
});
afterAll(async () => {
  await env.pg.close();
});
beforeEach(async () => {
  await env.reset();
});

describe("discovery", () => {
  it("opens shipped orders from the go-live date, closes older ones, waits on unshipped ones", async () => {
    await store.recordDiscovered(cap, [
      order(1),
      order(2, { shippedAt: "2026-11-01T00:00:00Z" }),
      order(3, { carrierUrl: null, carrierNumber: null, shippedAt: null, status: "PROCESSING" }),
    ], OPEN_FROM);
    expect(await q(`SELECT amphora_order_id, stage FROM outbound_orders ORDER BY 1`)).toEqual([
      { amphora_order_id: "SHP 1", stage: "open" },
      { amphora_order_id: "SHP 2", stage: "closed" },
      { amphora_order_id: "SHP 3", stage: "unshipped" },
    ]);
    expect(await store.unshippedOrderIds()).toEqual(["SHP 3"]);
    // An older order that ships today is found when re-read by id.
    await store.recordDiscovered(cap, [order(3, { shippedAt: "2026-12-20T08:00:00Z" })], OPEN_FROM);
    expect(await q(`SELECT stage FROM outbound_orders WHERE amphora_order_id = 'SHP 3'`)).toEqual([{ stage: "open" }]);
  });

  it("shipped means Amphora's shipping stamp: a link alone is not shipped, a cancelled order is closed", async () => {
    await store.recordDiscovered(cap, [
      // Being packed already has a tracking link (46 of 1,083 live orders, 20 Dec).
      order(1, { shippedAt: null, status: "PROCESSING" }),
      order(2, { carrierUrl: null, carrierNumber: null, shippedAt: null, status: "CANCELLED" }),
      // Shipped from the go-live date with no link: a person looks, it is never re-read forever.
      order(3, { carrierUrl: null, carrierNumber: null }),
    ], OPEN_FROM);
    expect(await q(`SELECT amphora_order_id, stage FROM outbound_orders ORDER BY 1`)).toEqual([
      { amphora_order_id: "SHP 1", stage: "unshipped" },
      { amphora_order_id: "SHP 2", stage: "closed" },
      { amphora_order_id: "SHP 3", stage: "review" },
    ]);
    expect(await q(`SELECT amphora_order_id, reason FROM parcel_reviews`)).toEqual([
      { amphora_order_id: "SHP 3", reason: "no_tracking_link" },
    ]);
    expect(await store.unshippedOrderIds()).toEqual(["SHP 1"]);
    // The packed order ships later and opens; a later cancel of a waiting order closes it.
    await store.recordDiscovered(cap, [order(1), order(4, { shippedAt: null, status: "PROCESSING" })], OPEN_FROM);
    await store.recordDiscovered(cap, [order(4, { shippedAt: null, status: "CANCELLED" })], OPEN_FROM);
    expect(await q(`SELECT amphora_order_id, stage FROM outbound_orders WHERE amphora_order_id IN ('SHP 1','SHP 4') ORDER BY 1`)).toEqual([
      { amphora_order_id: "SHP 1", stage: "open" },
      { amphora_order_id: "SHP 4", stage: "closed" },
    ]);
  });

  it("an order with no Shopify reference is read, and at a pickup point goes to a person, never to an email", async () => {
    await store.recordDiscovered(cap, [order(7, { amphoraOrderId: "API 8D0F0EC5-#314365-REP", shopifyOrderId: null })], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
    const work = (await reader.readerWork(grant, TODAY))!;
    const item = work.items.find((i) => i.orderId === "API 8D0F0EC5-#314365-REP")!;
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: item.orderId, url: item.url }, obs("waiting-at-shop"))).toBe(true);
    expect(await store.proposalCandidates(TODAY)).toEqual([]);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "no_recipient_source" }]);
  });

  it("a second Amphora carrier number sends the order to review, never to a second email", async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await store.recordDiscovered(cap, [order(1, { carrierNumber: "RELABEL" })], OPEN_FROM);
    expect(await q(`SELECT stage FROM outbound_orders`)).toEqual([{ stage: "review" }]);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "carrier_reference_changed" }]);
  });

  it("an open CTT parcel is a durable manual case and is never assigned to the reader", async () => {
    await store.recordDiscovered(cap, [order(1, { carrier: "CTT", carrierUrl: "https://appserver.ctt.pt/x" })], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "manual_carrier" }]);
    expect((await reader.readerWork(grant, TODAY))!.items).toEqual([]);
  });
});

describe("the reader writes only what it was assigned", () => {
  beforeEach(async () => {
    await store.recordDiscovered(cap, [order(1), order(2)], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
  });

  it("records an assigned observation once", async () => {
    expect(await observe(1, "waiting-at-shop")).toBe(true);
    const work = await reader.readerWork(grant, TODAY);
    expect(work!.items.map((i) => i.orderId)).toEqual(["SHP 2"]);
    expect(await q(`SELECT reading->>'kind' AS kind, evidence_version FROM parcel_state`)).toEqual([
      { kind: "at_point", evidence_version: 1 },
    ]);
  });

  it("refuses an unassigned order, a wrong link, and a second submission", async () => {
    const work = (await reader.readerWork(grant, TODAY))!;
    const o = obs("waiting-at-shop");
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: "SHP 99", url: "x" }, o)).toBe(false);
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: "SHP 1", url: "https://evil" }, o)).toBe(false);
    const item = work.items[0];
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: item.orderId, url: item.url }, o)).toBe(true);
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: item.orderId, url: item.url }, o)).toBe(false);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_observations`)).toEqual([{ n: 1 }]);
  });

  it("the run's items are fixed once the reader starts; coverage comes from outcomes", async () => {
    await reader.readerWork(grant, TODAY);
    await store.recordDiscovered(cap, [order(3)], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
    await observe(1, "waiting-at-shop");
    const work = (await reader.readerWork(grant, TODAY))!;
    await reader.recordReadFailure(grant, { runId: work.runId, orderId: "SHP 2", url: work.items[0].url }, "timeout");
    expect(await store.runCoverage(TODAY)).toMatchObject({ total: 2, observed: 1, failed: 1, pending: 0 });
  });

  it("a delivered report closes the order; an unknown state opens a review", async () => {
    await observe(1, "collected-from-shop");
    await observe(2, "waiting-at-shop", (f) => (f.state.code = "returnedToSender"));
    expect(await q(`SELECT amphora_order_id, stage FROM outbound_orders ORDER BY 1`)).toEqual([
      { amphora_order_id: "SHP 1", stage: "closed" },
      { amphora_order_id: "SHP 2", stage: "open" },
    ]);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "unknown_carrier_state" }]);
  });

  it("a second GLS expedition for one order sends it to review", async () => {
    await observe(1, "waiting-at-shop");
    const work = await nextDay("2026-12-21");
    const item = work.items.find((i) => i.orderId === "SHP 1")!;
    await reader.recordGlsObservation(grant, { runId: work.runId, orderId: "SHP 1", url: item.url },
      obs("waiting-at-shop", (f) => (f.expeditionCode = 123)));
    expect(await q(`SELECT stage FROM outbound_orders WHERE amphora_order_id = 'SHP 1'`)).toEqual([{ stage: "review" }]);
  });
});

describe("evidence versions", () => {
  beforeEach(async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
    await observe(1, "waiting-at-shop");
  });

  it("a corrected deadline with an unchanged event moves the version and supersedes an approved email", async () => {
    const [id] = await proposeAll();
    const work = await nextDay("2026-12-21");
    await reader.recordGlsObservation(grant, { runId: work.runId, orderId: "SHP 1", url: work.items[0].url },
      obs("waiting-at-shop", (f) => (f.state.parcelShopExpirationDate = "2026-12-27")));
    expect(await q(`SELECT evidence_version FROM parcel_state`)).toEqual([{ evidence_version: 2 }]);
    expect(await q(`SELECT state FROM pickup_proposals WHERE id = '${id}'`)).toEqual([{ state: "superseded" }]);
    // The entitlement survives: a new version may be proposed (no uniqueness violation).
    const again = await proposeAll("2026-12-21");
    expect(again).toHaveLength(1);
  });

  it("an older carrier event never moves the state back", async () => {
    const work = await nextDay("2026-12-21");
    await reader.recordGlsObservation(grant, { runId: work.runId, orderId: "SHP 1", url: work.items[0].url },
      obs("picked-in-transit"));
    expect(await q(`SELECT reading->>'kind' AS kind, evidence_version FROM parcel_state`)).toEqual([
      { kind: "at_point", evidence_version: 1 },
    ]);
  });
});

describe("dispatch", () => {
  beforeEach(async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
    await observe(1, "waiting-at-shop");
  });

  it("an unapproved version is never claimed", async () => {
    await proposeAll(TODAY, null);
    expect(await store.claimProposal(cap, "00000000-0000-0000-0000-000000000001", TODAY)).toBeNull();
  });

  it("claim, dispatch, accept: the entitlement is spent and nothing is proposed again", async () => {
    await proposeAll();
    const c = (await store.claimProposal(cap, "00000000-0000-0000-0000-000000000001", TODAY))!;
    expect(await store.dispatchProposal(cap, c, "00000000-0000-0000-0000-000000000001", TODAY, "customer@example.com")).toBe(true);
    expect(await store.recordOutcome(cap, c, "00000000-0000-0000-0000-000000000001", { kind: "accepted", messageId: "m1" })).toBe(true);
    expect(await q(`SELECT state FROM pickup_entitlements`)).toEqual([{ state: "spent" }]);
    expect(await store.proposalCandidates(TODAY)).toEqual([]);
  });

  it("collection between claim and dispatch: no send", async () => {
    await proposeAll();
    const me = "00000000-0000-0000-0000-000000000001";
    const c = (await store.claimProposal(cap, me, TODAY))!;
    const work = await nextDay("2026-12-21");
    await reader.recordGlsObservation(grant, { runId: work.runId, orderId: "SHP 1", url: work.items[0].url },
      obs("collected-from-shop"));
    expect(await store.dispatchProposal(cap, c, me, TODAY, "customer@example.com")).toBe(false);
  });

  it("a changed recipient: no send under the old version", async () => {
    await proposeAll();
    const me = "00000000-0000-0000-0000-000000000001";
    const c = (await store.claimProposal(cap, me, TODAY))!;
    expect(await store.dispatchProposal(cap, c, me, TODAY, "new@example.com")).toBe(false);
    await store.supersedeClaimed(cap, c, me);
    expect(await q(`SELECT state FROM pickup_proposals`)).toEqual([{ state: "superseded" }]);
  });

  it("a crash before dispatch is re-claimed; a taken-over worker can neither dispatch nor record", async () => {
    await proposeAll();
    const a = "00000000-0000-0000-0000-00000000000a";
    const b = "00000000-0000-0000-0000-00000000000b";
    const ca = (await store.claimProposal(cap, a, TODAY))!;
    await env.pg.exec(`UPDATE pickup_proposals SET lease_until = now() - interval '1 minute'`);
    const cb = (await store.claimProposal(cap, b, TODAY))!;
    expect(cb.leaseGen).toBe(ca.leaseGen + 1);
    expect(await store.dispatchProposal(cap, ca, a, TODAY, "customer@example.com")).toBe(false);
    expect(await store.dispatchProposal(cap, cb, b, TODAY, "customer@example.com")).toBe(true);
    expect(await store.recordOutcome(cap, ca, a, { kind: "accepted", messageId: "x" })).toBe(false);
    expect(await store.recordOutcome(cap, cb, b, { kind: "accepted", messageId: "m" })).toBe(true);
  });

  it("dispatched with no outcome becomes uncertain, goes to a person, and is never resent", async () => {
    await proposeAll();
    const me = "00000000-0000-0000-0000-000000000001";
    const c = (await store.claimProposal(cap, me, TODAY))!;
    await store.dispatchProposal(cap, c, me, TODAY, "customer@example.com");
    await env.pg.exec(`UPDATE pickup_proposals SET lease_until = now() - interval '1 hour'`);
    expect(await store.settleAbandonedDispatches(cap)).toBe(1);
    expect(await q(`SELECT state FROM pickup_entitlements`)).toEqual([{ state: "uncertain" }]);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "notice_uncertain" }]);
    expect(await store.claimProposal(cap, me, TODAY)).toBeNull();
    expect(await store.proposalCandidates(TODAY)).toEqual([]);
  });

  it("a Postmark refusal refuses the entitlement and opens a review", async () => {
    await proposeAll();
    const me = "00000000-0000-0000-0000-000000000001";
    const c = (await store.claimProposal(cap, me, TODAY))!;
    await store.dispatchProposal(cap, c, me, TODAY, "customer@example.com");
    await store.recordOutcome(cap, c, me, { kind: "rejected", errorCode: 406, error: "inactive recipient" });
    expect(await q(`SELECT state FROM pickup_entitlements`)).toEqual([{ state: "refused" }]);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "notice_rejected" }]);
  });

  it("past the deadline: nothing is proposed or sent", async () => {
    await proposeAll();
    const me = "00000000-0000-0000-0000-000000000001";
    const c = (await store.claimProposal(cap, me, "2026-12-27"))!;
    expect(await store.dispatchProposal(cap, c, me, "2026-12-27", "customer@example.com")).toBe(false);
    expect(await store.proposalCandidates("2026-12-27")).toEqual([]);
  });
});

describe("the reminder", () => {
  beforeEach(async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
    await observe(1, "waiting-at-shop"); // deadline 2026-12-26
  });

  async function sendFirst(today: string, sentAt: string) {
    await proposeAll(today);
    const me = "00000000-0000-0000-0000-000000000001";
    const c = (await store.claimProposal(cap, me, today))!;
    await store.dispatchProposal(cap, c, me, today, "customer@example.com");
    await store.recordOutcome(cap, c, me, { kind: "accepted", messageId: "m" });
    await env.pg.exec(`UPDATE pickup_proposals SET dispatched_at = '${sentAt}'`);
  }

  it("is proposed only on deadline − 2, after a first email sent on an earlier day", async () => {
    await sendFirst(TODAY, "2026-12-20T09:30:00Z");
    expect(await store.proposalCandidates("2026-12-23")).toEqual([]);
    const due = await store.proposalCandidates("2026-12-24");
    expect(due.map((c) => [c.purpose, c.sendOn])).toEqual([["reminder", "2026-12-24"]]);
  });

  it("a first email on deadline − 2 consumes that day: no same-day reminder", async () => {
    await sendFirst("2026-12-24", "2026-12-24T09:30:00Z");
    expect(await store.proposalCandidates("2026-12-24")).toEqual([]);
  });

  it("a missed reminder day is not replaced by another", async () => {
    await sendFirst(TODAY, "2026-12-20T09:30:00Z");
    expect(await store.proposalCandidates("2026-12-25")).toEqual([]);
  });
});
