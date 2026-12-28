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

const ref = (n: number) => String(610000000000 + n);
const link = (n: number) => `https://mygls.gls-spain.es/e/${ref(n)}/36201`;

const order = (n: number, over: Partial<import("@/lib/server/pickupStore").DiscoveredOrder> = {}) => ({
  amphoraOrderId: `SHP ${n}`,
  shopifyOrderId: String(n),
  name: `#${n}`,
  carrier: "GLS",
  carrierNumber: ref(n),
  carrierUrl: link(n),
  shippedAt: "2026-12-18T12:00:00Z",
  status: "SHIPPED",
  ...over,
});

const q = async (text: string) => (await env.pg.query<any>(text)).rows;

/** The reader's answer for order n in `day`'s run (the run is created if needed). */
async function observe(n: number, fixture: string, edit?: (f: any) => void, day = TODAY, reference = ref(n)) {
  await store.ensureRun(cap, day);
  const work = (await reader.readerWork(grant, day))!;
  const item = work.items.find((i) => i.orderId === `SHP ${n}`);
  if (!item) throw new Error(`SHP ${n} not assigned on ${day}`);
  return reader.recordGlsObservation(grant, { runId: work.runId, orderId: item.orderId, url: item.url }, reference, obs(fixture, edit));
}

async function proposeAll(today = TODAY) {
  const ids: string[] = [];
  for (const c of await store.proposalCandidates(today)) {
    const id = await store.insertProposal(cap, {
      candidate: c,
      recipient: "customer@example.com",
      locale: "es",
      content: { deadline: c.reading.deadline, point: c.reading.point },
      contentHash: "h",
    }, today);
    if (id) ids.push(id);
  }
  return ids;
}

async function proposeAndApprove(today = TODAY) {
  const ids = await proposeAll(today);
  await store.approveProposals(cap, ids, "santi");
  return ids;
}

const ME = "00000000-0000-0000-0000-000000000001";
const CUSTOMER = { recipient: "customer@example.com", locale: "es" as const };
const LOCK_MS = 5_000;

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
    expect((await store.liveOrderIds()).sort()).toEqual(["SHP 1", "SHP 3"]);
    // An older order that ships today is found when re-read by id.
    await store.refreshOrders(cap, [order(3, { shippedAt: "2026-12-20T08:00:00Z" })], OPEN_FROM);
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
    // The packed order ships later and opens; an open order Amphora then cancels is closed.
    await store.recordDiscovered(cap, [order(1), order(4)], OPEN_FROM);
    await store.recordDiscovered(cap, [order(4, { status: "CANCELLED" })], OPEN_FROM);
    expect(await q(`SELECT amphora_order_id, stage FROM outbound_orders WHERE amphora_order_id IN ('SHP 1','SHP 4') ORDER BY 1`)).toEqual([
      { amphora_order_id: "SHP 1", stage: "open" },
      { amphora_order_id: "SHP 4", stage: "closed" },
    ]);
  });

  it("an order with no Shopify reference is read, and at a pickup point goes to a person, never to an email", async () => {
    const id = "API 8D0F0EC5-#314365-REP";
    await store.recordDiscovered(cap, [order(7, { amphoraOrderId: id, shopifyOrderId: null })], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
    const work = (await reader.readerWork(grant, TODAY))!;
    const item = work.items.find((i) => i.orderId === id)!;
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: id, url: item.url }, ref(7), obs("waiting-at-shop"))).toBe(true);
    expect(await store.proposalCandidates(TODAY)).toEqual([]);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "no_recipient_source" }]);
  });

  it("an open CTT parcel, or a GLS link the reader does not read, is a manual case never assigned", async () => {
    await store.recordDiscovered(cap, [
      order(1, { carrier: "CTT", carrierUrl: "https://appserver.ctt.pt/x" }),
      order(2, { carrierUrl: "https://gls-group.eu/track/12345678" }),
    ], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
    expect(await q(`SELECT amphora_order_id, reason FROM parcel_reviews ORDER BY 1`)).toEqual([
      { amphora_order_id: "SHP 1", reason: "manual_carrier" },
      { amphora_order_id: "SHP 2", reason: "manual_carrier" },
    ]);
    expect((await reader.readerWork(grant, TODAY))!.items).toEqual([]);
    expect((await store.readDigest(TODAY, null)).manualCarriers.map((m) => m.order_name)).toEqual(["#1", "#2"]);
  });

  it("a second Amphora carrier number sends the order to review and voids its approval (B6)", async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await observe(1, "waiting-at-shop");
    const [id] = await proposeAndApprove();
    await store.recordDiscovered(cap, [order(1, { carrierNumber: "610000099999" })], OPEN_FROM);
    expect(await q(`SELECT stage FROM outbound_orders`)).toEqual([{ stage: "review" }]);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "carrier_reference_changed" }]);
    expect(await q(`SELECT state FROM pickup_proposals WHERE id = '${id}'`)).toEqual([{ state: "superseded" }]);
  });

  it("a new tracking link voids an approval made for the old one (B5)", async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await observe(1, "waiting-at-shop");
    const [id] = await proposeAndApprove();
    await store.recordDiscovered(cap, [order(1, { carrierUrl: `https://mygls.gls-spain.es/e/${ref(1)}/28001` })], OPEN_FROM);
    expect(await q(`SELECT state FROM pickup_proposals WHERE id = '${id}'`)).toEqual([{ state: "superseded" }]);
  });

  it("after a link change nothing is proposed, claimed or sent on the old link's read, until the new link is read (standing B1)", async () => {
    await store.setPolicy(cap, "santi", OPEN_FROM);
    await store.grantStandingApproval(cap, "santi");
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await observe(1, "waiting-at-shop");
    await proposeAll();
    const newLink = `https://mygls.gls-spain.es/e/${ref(1)}/28001`;
    await store.recordDiscovered(cap, [order(1, { carrierUrl: newLink })], OPEN_FROM);
    expect(await store.proposalCandidates(TODAY)).toEqual([]);
    expect(await proposeAll()).toEqual([]);
    expect(await store.claimProposal(cap, ME, TODAY)).toBeNull();
    // Tomorrow's run is assigned the new link; its read makes the parcel eligible again.
    const TOMORROW = "2026-12-21";
    await observe(1, "waiting-at-shop", undefined, TOMORROW);
    expect(await q(`SELECT carrier_url FROM reader_run_items ri JOIN reader_runs r ON r.id = ri.run_id WHERE r.madrid_date = '${TOMORROW}'`))
      .toEqual([{ carrier_url: newLink }]);
    expect(await proposeAll(TOMORROW)).toHaveLength(1);
  });
});

describe("cursor ownership: only a complete discovery moves the cursor (plan 2026-12-23 §5.1, appendix A)", () => {
  const cursor = () => store.discoveryCursor(OPEN_FROM);
  const at = (iso: string) => ({ createdAt: iso });

  it("a reread with a later creation time for a live order does not move the cursor; its mutable facts still refresh", async () => {
    await store.recordDiscovered(cap, [order(1, { ...at("2026-12-20T12:00:00Z"), shippedAt: null, status: "PROCESSING" })], OPEN_FROM);
    const before = await cursor();
    // Discovery fails (nothing recorded); the reread answers a changed creation time.
    await store.refreshOrders(cap, [order(1, { ...at("2026-12-23T12:00:00Z"), status: "SHIPPED" })], OPEN_FROM);
    expect(await cursor()).toEqual(before);
    expect(await q(`SELECT amphora_status, stage, amphora_created_at FROM outbound_orders`)).toEqual([
      { amphora_status: "SHIPPED", stage: "open", amphora_created_at: new Date("2026-12-20T12:00:00Z") },
    ]);
  });

  it("a reread never fills a creation time discovery did not record", async () => {
    await store.recordDiscovered(cap, [order(1, { ...at("2026-12-20T12:00:00Z") }), order(2, { createdAt: null, shippedAt: null })], OPEN_FROM);
    const before = await cursor();
    await store.refreshOrders(cap, [order(2, { ...at("2026-12-23T12:00:00Z") })], OPEN_FROM);
    expect(await cursor()).toEqual(before);
    expect(await q(`SELECT amphora_created_at, stage FROM outbound_orders WHERE amphora_order_id = 'SHP 2'`)).toEqual([
      { amphora_created_at: null, stage: "open" },
    ]);
  });

  it("a reread never inserts an order: an id it was not asked about writes nothing", async () => {
    await store.recordDiscovered(cap, [order(1, { ...at("2026-12-20T12:00:00Z") })], OPEN_FROM);
    const before = await cursor();
    await store.refreshOrders(cap, [order(9, { ...at("2026-12-23T12:00:00Z"), carrierNumber: null })], OPEN_FROM);
    expect(await q(`SELECT amphora_order_id FROM outbound_orders ORDER BY 1`)).toEqual([{ amphora_order_id: "SHP 1" }]);
    expect(await cursor()).toEqual(before);
  });

  it("an unchanged creation time: the cursor stays and the facts refresh", async () => {
    await store.recordDiscovered(cap, [order(1, { ...at("2026-12-20T12:00:00Z"), shippedAt: null, status: "PROCESSING" })], OPEN_FROM);
    const before = await cursor();
    await store.refreshOrders(cap, [order(1, { ...at("2026-12-20T12:00:00Z"), status: "CANCELLED", shippedAt: null })], OPEN_FROM);
    expect(await cursor()).toEqual(before);
    expect(await q(`SELECT stage, amphora_status FROM outbound_orders`)).toEqual([{ stage: "closed", amphora_status: "CANCELLED" }]);
  });

  it("a complete discovery is the cursor's writer: a newer creation time moves it", async () => {
    await store.recordDiscovered(cap, [order(1, { ...at("2026-12-20T12:00:00Z") })], OPEN_FROM);
    await store.recordDiscovered(cap, [order(2, { ...at("2026-12-22T12:00:00Z") })], OPEN_FROM);
    expect(await cursor()).toEqual(new Date("2026-12-21T12:00:00Z"));
  });

  it("the reread keeps the shared consequences: a new link voids an approval, a second number sends the order to review", async () => {
    await store.recordDiscovered(cap, [order(1), order(2)], OPEN_FROM);
    await observe(1, "waiting-at-shop");
    const [id] = await proposeAndApprove();
    await store.refreshOrders(cap, [order(1, { carrierUrl: `https://mygls.gls-spain.es/e/${ref(1)}/28001` })], OPEN_FROM);
    expect(await q(`SELECT state FROM pickup_proposals WHERE id = '${id}'`)).toEqual([{ state: "superseded" }]);
    await store.refreshOrders(cap, [order(2, { carrierNumber: "610000099999" })], OPEN_FROM);
    expect(await q(`SELECT stage FROM outbound_orders WHERE amphora_order_id = 'SHP 2'`)).toEqual([{ stage: "review" }]);
  });
});

describe("the reader writes only what it was assigned to it", () => {
  beforeEach(async () => {
    await store.recordDiscovered(cap, [order(1), order(2)], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
  });

  it("records an assigned observation once", async () => {
    expect(await observe(1, "waiting-at-shop")).toBe(true);
    const work = await reader.readerWork(grant, TODAY);
    expect(work!.items.map((i) => i.orderId)).toEqual(["SHP 2"]);
    expect(await q(`SELECT reading->>'kind' AS kind, evidence_version, to_char(observed_on, 'YYYY-MM-DD') AS on FROM parcel_state`)).toEqual([
      { kind: "at_point", evidence_version: 1, on: TODAY },
    ]);
  });

  it("refuses an unassigned order, a wrong link, and a second submission", async () => {
    const work = (await reader.readerWork(grant, TODAY))!;
    const o = obs("waiting-at-shop");
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: "SHP 99", url: "x" }, ref(1), o)).toBe(false);
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: "SHP 1", url: "https://evil" }, ref(1), o)).toBe(false);
    const item = work.items[0];
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: item.orderId, url: item.url }, ref(1), o)).toBe(true);
    expect(await reader.recordGlsObservation(grant, { runId: work.runId, orderId: item.orderId, url: item.url }, ref(1), o)).toBe(false);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_observations`)).toEqual([{ n: 1 }]);
  });

  it("an answer for another parcel's carrier number writes nothing (B3)", async () => {
    expect(await observe(1, "waiting-at-shop", undefined, TODAY, ref(2))).toBe(false);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_observations`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_state`)).toEqual([{ n: 0 }]);
  });

  it("another reader can neither take the run nor write to its items (B4)", async () => {
    const work = (await reader.readerWork(grant, TODAY))!;
    const other = { reader: "someone-else" } as any;
    expect(await reader.readerWork(other, TODAY)).toBeNull();
    const item = { runId: work.runId, orderId: "SHP 1", url: work.items[0].url };
    expect(await reader.recordReadFailure(other, item, "no_answer")).toBe(false);
    expect(await reader.recordGlsObservation(other, item, ref(1), obs("waiting-at-shop"))).toBe(false);
    expect(await q(`SELECT outcome FROM reader_run_items WHERE amphora_order_id = 'SHP 1'`)).toEqual([{ outcome: "pending" }]);
  });

  it("a failure consumes the item: a later answer for it writes nothing at all (B4)", async () => {
    const work = (await reader.readerWork(grant, TODAY))!;
    const item = { runId: work.runId, orderId: "SHP 1", url: work.items[0].url };
    expect(await reader.recordReadFailure(grant, item, "no_answer")).toBe(true);
    expect(await reader.recordGlsObservation(grant, item, ref(1), obs("waiting-at-shop"))).toBe(false);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_observations`)).toEqual([{ n: 0 }]);
  });

  it("the run's items are fixed once the reader starts; coverage comes from outcomes", async () => {
    await reader.readerWork(grant, TODAY);
    await store.recordDiscovered(cap, [order(3)], OPEN_FROM);
    await store.ensureRun(cap, TODAY);
    await observe(1, "waiting-at-shop");
    const work = (await reader.readerWork(grant, TODAY))!;
    await reader.recordReadFailure(grant, { runId: work.runId, orderId: "SHP 2", url: work.items[0].url }, "no_answer");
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

  it("a second GLS expedition for one order sends it to review and voids its approval", async () => {
    await observe(1, "waiting-at-shop");
    const [id] = await proposeAndApprove();
    await observe(1, "waiting-at-shop", (f) => (f.expeditionCode = 123), "2026-12-21");
    expect(await q(`SELECT stage FROM outbound_orders WHERE amphora_order_id = 'SHP 1'`)).toEqual([{ stage: "review" }]);
    expect(await q(`SELECT state FROM pickup_proposals WHERE id = '${id}'`)).toEqual([{ state: "superseded" }]);
  });
});

describe("evidence versions and freshness", () => {
  beforeEach(async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await observe(1, "waiting-at-shop");
  });

  it("a corrected deadline with an unchanged event moves the version and supersedes an approved email", async () => {
    const [id] = await proposeAndApprove();
    await observe(1, "waiting-at-shop", (f) => (f.state.parcelShopExpirationDate = "2026-12-27"), "2026-12-21");
    expect(await q(`SELECT evidence_version FROM parcel_state`)).toEqual([{ evidence_version: 2 }]);
    expect(await q(`SELECT state FROM pickup_proposals WHERE id = '${id}'`)).toEqual([{ state: "superseded" }]);
    expect(await proposeAll("2026-12-21")).toHaveLength(1);
  });

  it("an older carrier event never moves the state back, and does not count as today's read (M3)", async () => {
    await observe(1, "picked-in-transit", undefined, "2026-12-21");
    expect(await q(`SELECT reading->>'kind' AS kind, evidence_version, to_char(observed_on, 'YYYY-MM-DD') AS on FROM parcel_state`)).toEqual([
      { kind: "at_point", evidence_version: 1, on: TODAY },
    ]);
  });

  it("an answer with no events never replaces one that had them (M3)", async () => {
    await observe(1, "waiting-at-shop", (f) => {
      f.tracking = [];
      f.state.parcelShopExpirationDate = "2026-12-30";
    }, "2026-12-21");
    expect(await q(`SELECT reading->>'deadline' AS deadline FROM parcel_state`)).toEqual([{ deadline: "2026-12-26" }]);
  });

  it("an approval never travels on yesterday's read: no read today, no claim (B1)", async () => {
    await proposeAndApprove();
    // The next day's run exists, but the parcel has not been read in it.
    await store.ensureRun(cap, "2026-12-21");
    expect(await store.claimProposal(cap, ME, "2026-12-21")).toBeNull();
    expect(await store.proposalCandidates("2026-12-21")).toEqual([]);
    // A failed read today is no read either.
    const work = (await reader.readerWork(grant, "2026-12-21"))!;
    await reader.recordReadFailure(grant, { runId: work.runId, orderId: "SHP 1", url: work.items[0].url }, "no_answer");
    expect(await store.claimProposal(cap, ME, "2026-12-21")).toBeNull();
  });

  it("a claim made before today's read went stale cannot dispatch after the day turns (B1)", async () => {
    await proposeAndApprove();
    const c = (await store.claimProposal(cap, ME, TODAY))!;
    expect(await store.dispatchProposal(cap, c, ME, "2026-12-21", CUSTOMER, LOCK_MS)).toBe("invalid");
  });
});

describe("dispatch", () => {
  beforeEach(async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await observe(1, "waiting-at-shop");
  });

  it("without a standing approval every version is proposed; an unapproved one is never claimed (B2)", async () => {
    await proposeAll();
    expect(await q(`SELECT state, approved_by FROM pickup_proposals`)).toEqual([{ state: "proposed", approved_by: null }]);
    expect(await store.claimProposal(cap, ME, TODAY)).toBeNull();
  });

  it("with a standing approval in force, a version is created approved and names it; a person's approval stays separate", async () => {
    await store.setPolicy(cap, "santi", OPEN_FROM);
    const sa = await store.grantStandingApproval(cap, "santi");
    expect(sa).toMatch(/^[0-9a-f-]{36}$/);
    expect((await store.readPolicy())?.standingApproval).toMatchObject({ id: sa, grantedBy: "santi" });
    // A second grant while one is in force records nothing new.
    expect(await store.grantStandingApproval(cap, "someone")).toBe(sa);
    expect(await q(`SELECT count(*)::int AS n FROM pickup_standing_approvals`)).toEqual([{ n: 1 }]);
    await proposeAll();
    const [p] = await q(`SELECT state, approved_by, standing_approval_id, approved_at FROM pickup_proposals`);
    expect(p).toMatchObject({ state: "approved", approved_by: null, standing_approval_id: sa });
    expect(p.approved_at).not.toBeNull();
    expect(await store.claimProposal(cap, ME, TODAY)).not.toBeNull();
  });

  it("revocation is kept and prospective: an approved, unclaimed version stays claimable; a new version waits for a person", async () => {
    await store.setPolicy(cap, "santi", OPEN_FROM);
    const sa = await store.grantStandingApproval(cap, "santi");
    await proposeAll();
    expect(await store.revokeStandingApproval(cap, "ops")).toBe(sa);
    expect(await store.revokeStandingApproval(cap, "ops")).toBeNull();
    expect(await q(`SELECT granted_by, revoked_by, revoked_at IS NOT NULL AS revoked FROM pickup_standing_approvals`)).toEqual([
      { granted_by: "santi", revoked_by: "ops", revoked: true },
    ]);
    expect((await store.readPolicy())?.standingApproval).toBeNull();
    // Already approved before the revocation: still claimable.
    expect(await store.claimProposal(cap, ME, TODAY)).not.toBeNull();

    // A new version after the revocation (new evidence supersedes the old one) is proposed.
    await env.reset();
    await store.setPolicy(cap, "santi", OPEN_FROM);
    await store.grantStandingApproval(cap, "santi");
    await store.revokeStandingApproval(cap, "ops");
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await observe(1, "waiting-at-shop");
    await proposeAll();
    expect(await q(`SELECT state, approved_by, standing_approval_id FROM pickup_proposals`)).toEqual([
      { state: "proposed", approved_by: null, standing_approval_id: null },
    ]);
    expect(await store.claimProposal(cap, ME, TODAY)).toBeNull();

    // A new grant is a new decision with a new id; the revoked one is kept.
    const again = await store.grantStandingApproval(cap, "santi");
    expect(again).not.toBe(sa);
    expect(await q(`SELECT count(*)::int AS n FROM pickup_standing_approvals`)).toEqual([{ n: 2 }]);
  });

  it("the schema refuses a half-recorded revocation and an approval by both a person and a standing approval", async () => {
    await store.setPolicy(cap, "santi", OPEN_FROM);
    const sa = await store.grantStandingApproval(cap, "santi");
    await expect(env.pg.query(`UPDATE pickup_standing_approvals SET revoked_by = 'x'`)).rejects.toThrow();
    await expect(env.pg.query(`UPDATE pickup_standing_approvals SET revoked_at = now()`)).rejects.toThrow();
    await proposeAll();
    await expect(env.pg.query(`UPDATE pickup_proposals SET approved_by = 'santi'`)).rejects.toThrow();
    expect(await q(`SELECT standing_approval_id FROM pickup_proposals`)).toEqual([{ standing_approval_id: sa }]);
  });

  it("a standing approval cannot be recorded before the go-live policy exists", async () => {
    expect(await store.grantStandingApproval(cap, "santi")).toBeNull();
    await proposeAll();
    expect(await q(`SELECT state FROM pickup_proposals`)).toEqual([{ state: "proposed" }]);
  });

  it("under a standing approval every fence still holds: no read today, no claim; an expired lease is a new attempt", async () => {
    await store.setPolicy(cap, "santi", OPEN_FROM);
    await store.grantStandingApproval(cap, "santi");
    await proposeAll();
    // The next Madrid day, before that day's read: nothing is claimable.
    expect(await store.claimProposal(cap, ME, "2026-12-21")).toBeNull();
    const first = await store.claimProposal(cap, ME, TODAY);
    expect(first).not.toBeNull();
    await env.pg.query(`UPDATE pickup_proposals SET lease_until = now() - interval '1 minute'`);
    const OTHER = "00000000-0000-0000-0000-000000000002";
    const second = await store.claimProposal(cap, OTHER, TODAY);
    expect(second?.attemptId).not.toBe(first?.attemptId);
    expect(await store.dispatchProposal(cap, first!, ME, TODAY, CUSTOMER, LOCK_MS)).toBe("fence-lost");
  });

  it("claim, dispatch, accept: the entitlement is spent, the attempt kept, nothing proposed again", async () => {
    await proposeAndApprove();
    const c = (await store.claimProposal(cap, ME, TODAY))!;
    expect(await store.dispatchProposal(cap, c, ME, TODAY, CUSTOMER, LOCK_MS)).toBe("dispatched");
    expect(await store.recordOutcome(cap, c, ME, { kind: "accepted", messageId: "m1" })).toBe(true);
    expect(await q(`SELECT state FROM pickup_entitlements`)).toEqual([{ state: "spent" }]);
    expect(await q(`SELECT outcome, message_id, dispatched_at IS NOT NULL AS sent FROM pickup_attempts`)).toEqual([
      { outcome: "accepted", message_id: "m1", sent: true },
    ]);
    expect(await store.proposalCandidates(TODAY)).toEqual([]);
  });

  it("collection between claim and dispatch: no send", async () => {
    await proposeAndApprove();
    const c = (await store.claimProposal(cap, ME, TODAY))!;
    await observe(1, "collected-from-shop", undefined, "2026-12-21");
    // The reader's answer already superseded the claimed version under the order lock.
    expect(await store.dispatchProposal(cap, c, ME, TODAY, CUSTOMER, LOCK_MS)).toBe("fence-lost");
    expect(await q(`SELECT state FROM pickup_proposals`)).toEqual([{ state: "superseded" }]);
  });

  it("a changed recipient or language: no send under the old version (B5)", async () => {
    await proposeAndApprove();
    const c = (await store.claimProposal(cap, ME, TODAY))!;
    expect(await store.dispatchProposal(cap, c, ME, TODAY, { recipient: "new@example.com", locale: "es" }, LOCK_MS)).toBe("invalid");
    expect(await store.dispatchProposal(cap, c, ME, TODAY, { recipient: "customer@example.com", locale: "en" }, LOCK_MS)).toBe("invalid");
    await store.supersedeClaimed(cap, c, ME);
    expect(await q(`SELECT state FROM pickup_proposals`)).toEqual([{ state: "superseded" }]);
    expect(await q(`SELECT outcome FROM pickup_attempts`)).toEqual([{ outcome: "superseded" }]);
  });

  it("a crash before dispatch is re-claimed as a new attempt; a taken-over worker can neither dispatch nor record (M6)", async () => {
    await proposeAndApprove();
    const a = "00000000-0000-0000-0000-00000000000a";
    const b = "00000000-0000-0000-0000-00000000000b";
    const ca = (await store.claimProposal(cap, a, TODAY))!;
    await env.pg.exec(`UPDATE pickup_proposals SET lease_until = now() - interval '1 minute'`);
    const cb = (await store.claimProposal(cap, b, TODAY))!;
    expect(cb.leaseGen).toBe(ca.leaseGen + 1);
    expect(cb.attemptId).not.toBe(ca.attemptId);
    expect(await store.dispatchProposal(cap, ca, a, TODAY, CUSTOMER, LOCK_MS)).toBe("fence-lost");
    expect(await store.dispatchProposal(cap, cb, b, TODAY, CUSTOMER, LOCK_MS)).toBe("dispatched");
    expect(await store.recordOutcome(cap, ca, a, { kind: "accepted", messageId: "x" })).toBe(false);
    expect(await store.recordOutcome(cap, cb, b, { kind: "accepted", messageId: "m" })).toBe(true);
    expect(await q(`SELECT lease_gen, outcome FROM pickup_attempts ORDER BY lease_gen`)).toEqual([
      { lease_gen: ca.leaseGen, outcome: "expired" },
      { lease_gen: cb.leaseGen, outcome: "accepted" },
    ]);
  });

  it("dispatched with no outcome becomes uncertain, goes to a person, and is never resent", async () => {
    await proposeAndApprove();
    const c = (await store.claimProposal(cap, ME, TODAY))!;
    await store.dispatchProposal(cap, c, ME, TODAY, CUSTOMER, LOCK_MS);
    await env.pg.exec(`UPDATE pickup_proposals SET lease_until = now() - interval '1 hour'`);
    expect(await store.settleAbandonedDispatches(cap)).toBe(1);
    expect(await q(`SELECT state FROM pickup_entitlements`)).toEqual([{ state: "uncertain" }]);
    expect(await q(`SELECT outcome FROM pickup_attempts`)).toEqual([{ outcome: "uncertain" }]);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "notice_uncertain" }]);
    expect(await store.claimProposal(cap, ME, TODAY)).toBeNull();
    expect(await store.proposalCandidates(TODAY)).toEqual([]);
  });

  it("a Postmark refusal refuses the entitlement and opens a review", async () => {
    await proposeAndApprove();
    const c = (await store.claimProposal(cap, ME, TODAY))!;
    await store.dispatchProposal(cap, c, ME, TODAY, CUSTOMER, LOCK_MS);
    await store.recordOutcome(cap, c, ME, { kind: "rejected", errorCode: 406, error: "inactive recipient" });
    expect(await q(`SELECT state FROM pickup_entitlements`)).toEqual([{ state: "refused" }]);
    expect(await q(`SELECT reason FROM parcel_reviews`)).toEqual([{ reason: "notice_rejected" }]);
  });

  it("past the deadline: nothing is proposed, claimed or sent (M6)", async () => {
    await proposeAndApprove();
    await observe(1, "waiting-at-shop", undefined, "2026-12-27");
    expect(await store.claimProposal(cap, ME, "2026-12-27")).toBeNull();
    expect(await store.proposalCandidates("2026-12-27")).toEqual([]);
  });
});

describe("reviews", () => {
  it("a resolved review cannot be resolved again, and a second call moves nothing (B6)", async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await store.recordDiscovered(cap, [order(1, { carrierNumber: "610000099999" })], OPEN_FROM);
    const [{ id }] = await q(`SELECT id FROM parcel_reviews`);
    expect(await store.resolveReview(cap, id, "santi", "no_action", "checked")).toBe(true);
    expect(await store.resolveReview(cap, id, "santi", "reopen", "again")).toBe(false);
    expect(await q(`SELECT stage FROM outbound_orders`)).toEqual([{ stage: "review" }]);
  });

  it("reopen puts the order back under the reader; a new email needs a new read and a new approval", async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await observe(1, "waiting-at-shop");
    const [old] = await proposeAndApprove();
    await store.recordDiscovered(cap, [order(1, { carrierNumber: "610000099999" })], OPEN_FROM);
    const [{ id }] = await q(`SELECT id FROM parcel_reviews`);
    expect(await store.resolveReview(cap, id, "santi", "reopen", "same parcel")).toBe(true);
    expect(await q(`SELECT stage FROM outbound_orders`)).toEqual([{ stage: "open" }]);
    expect(await q(`SELECT state FROM pickup_proposals WHERE id = '${old}'`)).toEqual([{ state: "superseded" }]);
    expect(await store.claimProposal(cap, ME, TODAY)).toBeNull();
  });
});

describe("the reminder", () => {
  beforeEach(async () => {
    await store.recordDiscovered(cap, [order(1)], OPEN_FROM);
    await observe(1, "waiting-at-shop"); // deadline 2026-12-26
  });

  async function sendFirst(today: string, sentAt: string) {
    if (today !== TODAY) await observe(1, "waiting-at-shop", undefined, today);
    await proposeAndApprove(today);
    const c = (await store.claimProposal(cap, ME, today))!;
    await store.dispatchProposal(cap, c, ME, today, CUSTOMER, LOCK_MS);
    await store.recordOutcome(cap, c, ME, { kind: "accepted", messageId: "m" });
    await env.pg.exec(`UPDATE pickup_proposals SET dispatched_at = '${sentAt}'`);
  }

  it("is proposed only on deadline − 2, after a first email sent on an earlier day, on that day's read", async () => {
    await sendFirst(TODAY, "2026-12-20T09:30:00Z");
    await observe(1, "waiting-at-shop", undefined, "2026-12-23");
    expect(await store.proposalCandidates("2026-12-23")).toEqual([]);
    await observe(1, "waiting-at-shop", undefined, "2026-12-24");
    const due = await store.proposalCandidates("2026-12-24");
    expect(due.map((c) => [c.purpose, c.sendOn])).toEqual([["reminder", "2026-12-24"]]);
  });

  it("a first email on deadline − 2 consumes that day: no same-day reminder", async () => {
    await sendFirst("2026-12-24", "2026-12-24T09:30:00Z");
    expect(await store.proposalCandidates("2026-12-24")).toEqual([]);
  });

  it("a missed reminder day is not replaced by another", async () => {
    await sendFirst(TODAY, "2026-12-20T09:30:00Z");
    await observe(1, "waiting-at-shop", undefined, "2026-12-25");
    expect(await store.proposalCandidates("2026-12-25")).toEqual([]);
  });
});
