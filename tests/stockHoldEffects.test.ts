import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// Exchange reservation plan D2, R2-1, R2-3, R2-5: a hold's start statement, its
// reserve and release effects through the REAL effect engine on the REAL
// migrations (PGlite), Amphora faked at its transport (axios.request,
// tests/support/fakeProviders.ts) — every request recorded, so sends are counted.

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";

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
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const providers = await vi.hoisted(async () => (await import("./support/fakeProviders")).fakeProviders());
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, isAxiosError: actual.isAxiosError, request: providers.request, post: providers.post } };
});

import { runEffect, type LifecycleScope } from "@/lib/lifecycle/effects";
import { specOf } from "@/lib/lifecycle/steps";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { unplannedEffectsToRecover } from "@/lib/lifecycle/recovery";
import { systemTarget } from "@/lib/server/identity";
import { holdStartStatement } from "@/lib/stockHolds/start";
import { holdReleaseStatement } from "@/lib/stockHolds/release";

const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
const V = "gid://shopify/ProductVariant/11";
const ORDER = "100";
const job = () => systemTarget(ORDER, "test");

/** An accepted exchange (row 1) with a refund sibling (row 2). */
async function accepted(orderId = ORDER) {
  return seedSubmission(env.pg, {
    orderId,
    lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 }), line(2)],
  });
}
const start = (s: { id: string; orderId: string }, sku = "SKU-REPL") =>
  env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku }], sql`true`)]).then((r) => r[0]);
const holdOf = async (submissionId: string) => (await q(`SELECT * FROM amphora_stock_holds WHERE submission_id = $1`, [submissionId]))[0];
const effectOf = async (holdId: string, kind: string) =>
  (await q(`SELECT * FROM shipment_effects WHERE stock_hold_id = $1 AND kind = $2`, [holdId, kind]))[0];
const scopeOf = (s: { id: string; orderId: string }): LifecycleScope => ({ submissionId: s.id, orderId: s.orderId, generation: null, job: job() });
const run = (s: { id: string; orderId: string }, e: any) =>
  runEffect(specOf(scopeOf(s), { shipmentId: String(e.shipment_id), kind: e.kind, commandKey: String(e.command_key) }));
const releaseFor = (submissionId: string, reason = "cancelled") =>
  env.transact([holdReleaseStatement(sql`h.submission_id = ${submissionId}`, sql`${reason}::text`)]).then((r) => r[0]);
const alerts = () => q(`SELECT dedupe_key, subject, body FROM ops_alerts ORDER BY dedupe_key`);

/** A hold the observer saw allocated: Amphora's order exists and reads PROCESSING_RESERVED_STOCK. */
async function reserved(s: { id: string; orderId: string }) {
  await start(s);
  const hold = await holdOf(s.id);
  providers.behaviour.amphoraOrderStatus = "PROCESSING_RESERVED_STOCK";
  await run(s, await effectOf(hold.id, "amphora_reserve"));
  const [order] = [...providers.amphoraOrders.values()];
  await q(`UPDATE amphora_stock_holds SET state = 'reserved', reserved_at = now(), amphora_order_id = $2 WHERE id = $1`, [hold.id, order.id]);
  return { hold: await holdOf(s.id), order };
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  providers.reset();
});

describe("start (R2-1): one hold and one reserve per open exchange line, once", () => {
  it("holds the CAMBIO line only, with the replacement SKU, accepted + 90 days, and names it from the effect", async () => {
    const s = await accepted();
    const effects = await start(s);
    expect(effects).toHaveLength(1);
    const hold = await holdOf(s.id);
    expect(hold).toMatchObject({
      productsorder_id: 1,
      replacement_variant_id: V,
      replacement_sku: "SKU-REPL",
      units: 1,
      state: "requested",
      amphora_name: `#RSV-${hold.id}`,
    });
    const [{ days }] = await q(
      `SELECT extract(day FROM h.unblock_at - s.accepted_at)::int AS days FROM amphora_stock_holds h JOIN return_submissions s ON s.id = h.submission_id`
    );
    expect(days).toBe(90);
    expect(await effectOf(hold.id, "amphora_reserve")).toMatchObject({ state: "undispatched", seq: null, command_key: `reserve:${hold.id}` });
    // Again: nothing new — once per line, ever (even after the hold ends).
    expect(await start(s)).toEqual([]);
    await releaseFor(s.id);
    expect(await start(s)).toEqual([]);
  });

  it("P2-3: a submission accepted 83 days ago or more gets no hold (it would be released at once)", async () => {
    const s = await accepted();
    await q(`UPDATE return_submissions SET accepted_at = now() - interval '83 days' WHERE id = $1`, [s.id]);
    expect(await start(s)).toEqual([]);
    await q(`UPDATE return_submissions SET accepted_at = now() - interval '82 days' WHERE id = $1`, [s.id]);
    expect(await start(s)).toHaveLength(1);
  });

  it("an ended line, or a submission settlement already holds, gets no hold", async () => {
    const s = await accepted();
    await q(`UPDATE productsorder SET refunded = true WHERE id = 1`);
    expect(await start(s)).toEqual([]);
    await env.reset();
    const t = await accepted();
    await q(`UPDATE return_submissions SET holder = 'settlement', holder_since = now() WHERE id = $1`, [t.id]);
    expect(await start(t)).toEqual([]);
  });
});

describe("the reserve (D2, R2-3): effect confirmation is not allocation", () => {
  it("POSTs one B2B reserve_stock order to Amphora's own warehouse, confirmed on the 201", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s.id);
    expect(await run(s, await effectOf(hold.id, "amphora_reserve"))).toMatchObject({ status: "confirmed", externalId: null });
    expect(providers.count("amphora", "reserve")).toBe(1);
    const body = providers.sent.find((x) => x.op === "reserve")!.body.order;
    expect(body).toMatchObject({
      id: `RSV-${hold.id}`,
      name: `#RSV-${hold.id}`,
      price: 0,
      items: [{ sku: "SKU-REPL", quantity: 1, price: "0" }],
      shipping_address: "Calle Pelaya 25",
      shipping_address_zip: "28110",
      shipping_address_city: "Algete",
      shipping_address_country_code: "ES",
      preparation_type: "B2B",
      flags: ["reserve_stock"],
      unblock_time: new Date(hold.unblock_at).toISOString(),
      warehouse_remark: "RESERVA de cambio #100, NO PREPARAR",
    });
    expect(await holdOf(s.id)).toMatchObject({ state: "requested", amphora_order_id: null });
    // Never sent twice.
    expect(await run(s, await effectOf(hold.id, "amphora_reserve"))).toMatchObject({ status: "confirmed" });
    expect(providers.count("amphora", "reserve")).toBe(1);
  });

  it("an answer lost after the create: reconciled by OUR name, Amphora's id stored", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s.id);
    providers.behaviour.amphoraReserveLost = true;
    expect(await run(s, await effectOf(hold.id, "amphora_reserve"))).toMatchObject({
      status: "confirmed",
      externalId: `API 8D0F0EC5-RSV-${hold.id}`,
    });
    expect(await holdOf(s.id)).toMatchObject({ amphora_order_id: `API 8D0F0EC5-RSV-${hold.id}`, state: "requested" });
  });

  it("unknown, then an operator's --confirmed is adopted by OUR name (and a contradicted one is refused)", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s.id);
    providers.behaviour.amphoraReserveStatus = 502; // nothing created, nothing readable
    const reserve = await effectOf(hold.id, "amphora_reserve");
    expect(await run(s, reserve)).toMatchObject({ status: "unknown" });
    const decide = (id: string) =>
      resolveEffect(systemTarget("ops"), String(reserve.id), { verb: "confirmed", externalId: id, by: "santi", evidence: "seen in Amphora" }, { write: true });
    // Contradicted: Amphora has no order of that id under our name.
    expect(await decide("API WRONG")).toMatchObject({ ok: true });
    expect(await run(s, reserve)).toMatchObject({ status: "unknown" });
    expect((await effectOf(hold.id, "amphora_reserve")).last_error).toMatch(/adoption refused/);
    // The order Amphora does hold under our name.
    providers.amphoraOrders.set("API 77", { id: "API 77", name: hold.amphora_name, internal_status: "NEW" });
    expect(await decide("API 77")).toMatchObject({ ok: true });
    expect(await run(s, reserve)).toMatchObject({ status: "confirmed", externalId: "API 77" });
    expect(await holdOf(s.id)).toMatchObject({ amphora_order_id: "API 77", state: "requested" });
  });

  it("refused (4xx) → short and released at once (nothing at Amphora), with its alert", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s.id);
    providers.behaviour.amphoraReserveStatus = 422;
    expect(await run(s, await effectOf(hold.id, "amphora_reserve"))).toMatchObject({ status: "rejected", state: "rejected" });
    expect(await holdOf(s.id)).toMatchObject({ state: "released", release_reason: "short" });
    expect((await holdOf(s.id)).short_at).not.toBeNull();
    expect((await alerts()).map((a) => a.dedupe_key)).toEqual([`effect-rejected:${(await effectOf(hold.id, "amphora_reserve")).id}`, `stock-hold-short:${hold.id}`]);
  });

  it("the line ended before the reserve was sent: released here, the reserve superseded, nothing sent", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s.id);
    expect(await releaseFor(s.id, "cancelled")).toEqual([]); // no release effect: nothing to cancel
    expect(await holdOf(s.id)).toMatchObject({ state: "released", release_reason: "cancelled" });
    expect(await run(s, await effectOf(hold.id, "amphora_reserve"))).toEqual({ status: "superseded" });
    expect(providers.count("amphora")).toBe(0);
  });
});

describe("the release (R2-5): confirmed ONLY on CANCELLED read back", () => {
  it("cancel → GET CANCELLED → released", async () => {
    const s = await accepted();
    const { hold, order } = await reserved(s);
    const [effect] = await releaseFor(s.id, "settled");
    expect(await holdOf(s.id)).toMatchObject({ state: "reserved", release_reason: "settled" });
    expect(await run(s, await effectOf(hold.id, "amphora_reserve_release"))).toMatchObject({ status: "confirmed", externalId: order.id });
    expect(effect).toBeTruthy();
    expect(providers.sent.filter((x) => x.op === "cancel-order").map((x) => x.body.id)).toEqual([order.id]);
    expect(await holdOf(s.id)).toMatchObject({ state: "released", release_reason: "settled", amphora_status: "CANCELLED" });
  });

  it("waits for Amphora's id: nothing claimed, nothing sent", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s.id);
    await run(s, await effectOf(hold.id, "amphora_reserve")); // 201, no id yet
    await releaseFor(s.id);
    expect(await run(s, await effectOf(hold.id, "amphora_reserve_release"))).toMatchObject({ status: "waiting" });
    expect(providers.count("amphora", "cancel-order")).toBe(0);
    expect(await effectOf(hold.id, "amphora_reserve_release")).toMatchObject({ state: "undispatched" });
  });

  it("L2: cancel 200 while the order still reads PROCESSING_RESERVED_STOCK → stays dispatched, NOT released; CANCELLED read later → released", async () => {
    const s = await accepted();
    const { hold, order } = await reserved(s);
    await releaseFor(s.id);
    providers.behaviour.amphoraCancelNotApplied = true;
    const release = await effectOf(hold.id, "amphora_reserve_release");
    expect(await run(s, release)).toMatchObject({ status: "dispatched" });
    expect(await effectOf(hold.id, "amphora_reserve_release")).toMatchObject({ state: "dispatched" });
    // P2-4: explicit state, a column — never a flag inside the evidence.
    const sentRow = await effectOf(hold.id, "amphora_reserve_release");
    expect(sentRow.awaiting_confirmation_at).not.toBeNull();
    expect(sentRow.evidence?.awaitingConfirmation).toBeUndefined();
    expect(await holdOf(s.id)).toMatchObject({ state: "reserved" });
    expect(await alerts()).toEqual([]);
    // The observer reads again: still reserved → still dispatched; never a second cancel.
    expect(await run(s, release)).toMatchObject({ status: "dispatched" });
    expect(await holdOf(s.id)).toMatchObject({ state: "reserved" });
    // Amphora now reads CANCELLED → released.
    providers.amphoraOrders.get(order.id).internal_status = "CANCELLED";
    expect(await run(s, release)).toMatchObject({ status: "confirmed", externalId: order.id });
    expect(await holdOf(s.id)).toMatchObject({ state: "released", amphora_status: "CANCELLED" });
    expect(providers.count("amphora", "cancel-order")).toBe(1);
  });

  it("still not CANCELLED past the send fence → unknown for an operator, whose redispatch sends it again", async () => {
    const s = await accepted();
    const { hold } = await reserved(s);
    await releaseFor(s.id);
    providers.behaviour.amphoraCancelNotApplied = true;
    const release = await effectOf(hold.id, "amphora_reserve_release");
    expect(await run(s, release)).toMatchObject({ status: "dispatched" });
    await q(`UPDATE shipment_effects SET dispatched_at = now() - interval '31 minutes' WHERE id = $1`, [release.id]);
    expect(await run(s, release)).toMatchObject({ status: "unknown" });
    expect(await holdOf(s.id)).toMatchObject({ state: "reserved" });
    expect(
      await resolveEffect(systemTarget("ops"), String(release.id), { verb: "redispatch", by: "santi", evidence: "still PROCESSING_RESERVED_STOCK" }, { write: true })
    ).toMatchObject({ ok: true, written: true });
    providers.behaviour.amphoraCancelNotApplied = false;
    expect(await run(s, release)).toMatchObject({ status: "confirmed" });
    expect(providers.count("amphora", "cancel-order")).toBe(2);
    expect(await holdOf(s.id)).toMatchObject({ state: "released" });
  });

  it("refused (400, the order moved past reservation) → rejected, and settlement is HELD with its alert", async () => {
    const s = await accepted();
    const { hold, order } = await reserved(s);
    await releaseFor(s.id, "settled");
    providers.amphoraOrders.get(order.id).internal_status = "PROCESSING";
    providers.behaviour.amphoraCancelStatus = 400;
    expect(await run(s, await effectOf(hold.id, "amphora_reserve_release"))).toMatchObject({ status: "rejected" });
    expect(await holdOf(s.id)).toMatchObject({ state: "reserved" });
    const [held] = await q(`SELECT id, cause, detail FROM settlement_holds WHERE submission_id = $1`, [s.id]);
    expect(held).toMatchObject({ cause: "stock-hold-release-refused", detail: { stockHold: hold.id } });
    expect((await alerts()).map((a) => a.dedupe_key)).toContain(`settlement-held:${held.id}`);
    expect(Number((await q(`SELECT admission_seq FROM return_submissions WHERE id = $1`, [s.id]))[0].admission_seq)).toBe(1);
  });

  it("refused (400) because someone already cancelled it → confirmed (Amphora's read decides)", async () => {
    const s = await accepted();
    const { hold, order } = await reserved(s);
    await releaseFor(s.id);
    providers.amphoraOrders.get(order.id).internal_status = "CANCELLED";
    providers.behaviour.amphoraCancelStatus = 400;
    expect(await run(s, await effectOf(hold.id, "amphora_reserve_release"))).toMatchObject({ status: "confirmed" });
    expect(await holdOf(s.id)).toMatchObject({ state: "released" });
  });

  it("is sent whatever the submission's state or holder (cancelled, a cancellation holding it), and recovered so", async () => {
    const s = await accepted();
    const { hold } = await reserved(s);
    await q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [s.id]);
    await releaseFor(s.id, "cancelled");
    const release = await effectOf(hold.id, "amphora_reserve_release");
    await q(`UPDATE shipment_effects SET created_at = now() - interval '5 minutes' WHERE id = $1`, [release.id]);
    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).toEqual([release.id]);
    expect(await run(s, release)).toMatchObject({ status: "confirmed" });
    // The reserve of a cancelled submission is NOT on that allow-list.
    await env.reset();
    providers.reset();
    const t = await accepted();
    await start(t);
    await q(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now() WHERE id = $1`, [t.id]);
    await q(`UPDATE shipment_effects SET created_at = now() - interval '5 minutes'`);
    expect(await unplannedEffectsToRecover(50)).toEqual([]);
  });

  it("a release waiting for Amphora's id is not recovered until the id is known", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s.id);
    await run(s, await effectOf(hold.id, "amphora_reserve"));
    await releaseFor(s.id);
    await q(`UPDATE shipment_effects SET created_at = now() - interval '5 minutes'`);
    expect(await unplannedEffectsToRecover(50)).toEqual([]);
    await q(`UPDATE amphora_stock_holds SET amphora_order_id = 'API 1' WHERE id = $1`, [hold.id]);
    expect((await unplannedEffectsToRecover(50)).map((e) => e.kind)).toEqual(["amphora_reserve_release"]);
  });
});
