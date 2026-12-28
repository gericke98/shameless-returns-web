import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// F4 cutover B4 (plan 2026-12-16 R2-6, Rev 3 D6-A): ONE provider identity
// invariant for Amphora stock holds, through reconciliation, adoption,
// observation, operator attachment and release (lib/server/amphoraIdentity.ts).
// The acceptance rows of codex_plan_r2.md §6 D6: duplicate correlation, stored
// id A versus observed id B, adoption, conflicting attachment, accepted
// creation without an id, and release confirmation. Real migrations
// (PGlite, through drizzle/0032), real engine, Amphora faked at its transport.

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

// R1-A4: a decision's wake starts the owner's waiting effects (recorded, not run).
const woken = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => {
    woken.push(effectId);
  },
}));

import { runEffect, type LifecycleScope } from "@/lib/lifecycle/effects";
import { specOf } from "@/lib/lifecycle/steps";
import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { unplannedEffectsToRecover } from "@/lib/lifecycle/recovery";
import { systemTarget, type VerifiedOrderId } from "@/lib/server/identity";
import { holdStartStatement } from "@/lib/stockHolds/start";
import { holdReleaseStatement } from "@/lib/stockHolds/release";
import { observeStockHolds } from "@/lib/stockHolds/observe";
import { resolveStockHold } from "@/lib/stockHolds/resolve";
import { againstBinding, correlateRecords } from "@/lib/server/amphoraIdentity";
import { resolveIdentityConflict } from "@/lib/server/identityConflicts";

const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
const V = "gid://shopify/ProductVariant/11";
const started: string[] = [];
const deps = {
  mint: (orderId: string) => systemTarget(orderId, "test"),
  start: async (_job: VerifiedOrderId, effectId: string) => {
    started.push(effectId);
  },
  reenter: (job: VerifiedOrderId, effectId: string) => dispatchEffect(job, { effectId, orderId: job }),
};
const observe = () => observeStockHolds(deps, { deadline: Date.now() + 60_000 });

type Sub = { id: string; orderId: string };
const accepted = (orderId = "100") =>
  seedSubmission(env.pg, { orderId, lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 }), line(2)] });
const start = (s: Sub) => env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
const holdOf = async (s: Sub) => (await q(`SELECT * FROM amphora_stock_holds WHERE submission_id = $1`, [s.id]))[0];
const effectOf = async (holdId: string, kind: string) =>
  (await q(`SELECT * FROM shipment_effects WHERE stock_hold_id = $1 AND kind = $2`, [holdId, kind]))[0];
const scopeOf = (s: Sub): LifecycleScope => ({ submissionId: s.id, orderId: s.orderId, generation: null, job: systemTarget(s.orderId, "test") });
const run = (s: Sub, e: any) => runEffect(specOf(scopeOf(s), { shipmentId: String(e.shipment_id), kind: e.kind, commandKey: String(e.command_key) }));
const releaseFor = (s: Sub, reason = "cancelled") =>
  env.transact([holdReleaseStatement(sql`h.submission_id = ${s.id}`, sql`${reason}::text`)]);
const conflicts = () => q(`SELECT stock_hold_id, resource, correlation_key, kind, bound_id, observed_ids, source FROM provider_identity_conflicts ORDER BY first_seen_at, id`);
const alertKeys = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((r) => r.dedupe_key);
/** Plant an order at Amphora (bypassing our POST): a second one under our name, or a stray. */
const plant = (id: string, name: string, status = "NEW") => providers.amphoraOrders.set(id, { id, name, internal_status: status });

/** The hold started and its reserve sent: Amphora answers `201 {}` (no id). */
async function sent(s: Sub, status = "NEW") {
  await start(s);
  const hold = await holdOf(s);
  providers.behaviour.amphoraOrderStatus = status;
  expect(await run(s, await effectOf(hold.id, "amphora_reserve"))).toMatchObject({ status: "confirmed", externalId: null });
  return hold;
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  providers.reset();
  started.length = 0;
  woken.length = 0;
  process.env.AMPHORA_API_KEY = "amphora-key";
});

describe("the correlation and binding rule (pure)", () => {
  const rec = (id: string, name: string) => ({ id, name });
  const key = (r: { name: string }) => r.name === "#RSV-1";
  const idOf = (r: { id: string }) => r.id;

  it("a complete read is none, one or ambiguous — never a first match", () => {
    expect(correlateRecords([rec("A", "#RSV-2")], key, idOf)).toEqual({ kind: "none" });
    expect(correlateRecords([rec("A", "#RSV-1"), rec("Z", "#RSV-2")], key, idOf)).toMatchObject({ kind: "one", providerId: "A" });
    expect(correlateRecords([rec("B", "#RSV-1"), rec("A", "#RSV-1")], key, idOf)).toEqual({ kind: "ambiguous", providerIds: ["A", "B"] });
  });

  it("against a binding: agrees, mismatch, ambiguous, taken; incomplete stays incomplete", () => {
    const one = correlateRecords([rec("B", "#RSV-1")], key, idOf);
    expect(againstBinding(null, one)).toMatchObject({ kind: "agrees", providerId: "B" });
    expect(againstBinding("B", one)).toMatchObject({ kind: "agrees", providerId: "B" });
    expect(againstBinding("A", one)).toEqual({ kind: "conflict", conflict: { kind: "mismatch", boundId: "A", observedIds: ["B"] } });
    expect(againstBinding(null, one, (id) => id === "B")).toEqual({ kind: "conflict", conflict: { kind: "taken", boundId: null, observedIds: ["B"] } });
    expect(againstBinding("A", { kind: "ambiguous", providerIds: ["A", "B"] })).toEqual({
      kind: "conflict",
      conflict: { kind: "ambiguous", boundId: "A", observedIds: ["A", "B"] },
    });
    const failure = { kind: "budget-exhausted", resource: "orders", page: 1, detail: "x", tenant: null, caller: "stock-hold-observe" } as const;
    expect(againstBinding("A", { kind: "incomplete", failure })).toEqual({ kind: "incomplete", failure });
  });
});

describe("accepted creation without an id (201 {})", () => {
  it("is acknowledged-unbound: no Amphora id, no proven owner — its release waits; a later read of exactly one order binds it", async () => {
    const s = await accepted();
    const hold = await sent(s);
    expect(await holdOf(s)).toMatchObject({ amphora_order_id: null, state: "requested" });
    expect((await holdOf(s)).reserve_acknowledged_at).not.toBeNull();
    expect((await effectOf(hold.id, "amphora_reserve")).evidence).toEqual({ acknowledged: true, bound: false });
    // A release decided now cannot run: nothing proves which Amphora order is ours.
    await releaseFor(s);
    const release = await effectOf(hold.id, "amphora_reserve_release");
    expect(await run(s, release)).toMatchObject({ status: "waiting" });
    expect(providers.count("amphora", "cancel-order")).toBe(0);
    // The observer reads exactly one order under our name: bound, and the waiting release starts.
    await observe();
    expect((await holdOf(s)).amphora_order_id).toBe(`API 8D0F0EC5-RSV-${hold.id}`);
    expect(started).toEqual([release.id]);
  });
});

describe("duplicate correlation", () => {
  it("reserve reconcile: two orders under our name → unknown, ambiguous conflict on the hold, nothing bound, never re-sent", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s);
    providers.behaviour.amphoraReserveLost = true; // created, the answer lost
    plant("API STRAY", hold.amphora_name);
    expect(await run(s, await effectOf(hold.id, "amphora_reserve"))).toMatchObject({ status: "unknown" });
    expect(await holdOf(s)).toMatchObject({ amphora_order_id: null });
    expect(await conflicts()).toEqual([
      {
        stock_hold_id: hold.id,
        resource: "orders",
        correlation_key: hold.amphora_name,
        kind: "ambiguous",
        bound_id: null,
        observed_ids: [`API 8D0F0EC5-RSV-${hold.id}`, "API STRAY"].sort(),
        source: "amphora-reserve",
      },
    ]);
    expect(providers.count("amphora", "reserve")).toBe(1);
  });

  it("observer: two orders under our name → conflict recorded and alerted once; no status moves, no id bound", async () => {
    const s = await accepted();
    const hold = await sent(s, "PROCESSING_RESERVED_STOCK");
    plant("API STRAY", hold.amphora_name, "EXCEPTION");
    const report = await observe();
    expect(report.conflicts).toEqual([{ hold: hold.id, kind: "ambiguous" }]);
    expect(report.reserved).toEqual([]);
    expect(report.short).toEqual([]);
    expect(await holdOf(s)).toMatchObject({ state: "requested", amphora_order_id: null, amphora_status: null });
    // A second pass sees the same evidence: one row (last_seen_at moves), one alert.
    await observe();
    expect(await conflicts()).toHaveLength(1);
    expect((await alertKeys()).filter((k) => k.startsWith(`stock-hold-identity-conflict:${hold.id}`))).toHaveLength(1);
  });
});

describe("stored id A versus observed id B (the Codex round-2 counterexample)", () => {
  it("bound to A, the one order under our name is B with EXCEPTION → mismatch recorded; A kept; no short, no release; A's release is blocked", async () => {
    const s = await accepted();
    const hold = await sent(s, "NEW");
    // Bound to A (an operator's attach, checked: exactly A under our name).
    const ours = `API 8D0F0EC5-RSV-${hold.id}`;
    expect(await resolveStockHold(systemTarget("ops"), hold.id, { verb: "attach", amphoraOrderId: ours, by: "santi", evidence: "seen" }, { write: true }))
      .toMatchObject({ ok: true, written: true });
    // Amphora now shows ONE order under our name — but it is B, in EXCEPTION.
    providers.amphoraOrders.delete(ours);
    plant("API B", hold.amphora_name, "EXCEPTION");
    const report = await observe();
    expect(report.conflicts).toEqual([{ hold: hold.id, kind: "mismatch" }]);
    expect(report.short).toEqual([]);
    expect(await holdOf(s)).toMatchObject({ amphora_order_id: ours, state: "requested", release_requested_at: null, amphora_status: null });
    expect(await effectOf(hold.id, "amphora_reserve_release")).toBeUndefined();
    expect(await conflicts()).toMatchObject([{ kind: "mismatch", bound_id: ours, observed_ids: ["API B"], source: "stock-hold-observe" }]);
    expect(await alertKeys()).toContain(`stock-hold-identity-conflict:${hold.id}:mismatch:API B`);
    // A release decided later (the line ended) is not runnable: A is contested.
    await releaseFor(s);
    const release = await effectOf(hold.id, "amphora_reserve_release");
    await q(`UPDATE shipment_effects SET created_at = now() - interval '5 minutes'`);
    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).not.toContain(release.id);
    expect(await run(s, release)).toMatchObject({ status: "waiting" });
    expect(providers.count("amphora", "cancel-order")).toBe(0);
  });

  it("reserve reconcile: bound to A while the read shows one(B) → unknown with the mismatch; A kept", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s);
    await q(`UPDATE amphora_stock_holds SET amphora_order_id = 'API A' WHERE id = $1`, [hold.id]);
    providers.behaviour.amphoraReserveLost = true;
    expect(await run(s, await effectOf(hold.id, "amphora_reserve"))).toMatchObject({ status: "unknown" });
    expect((await holdOf(s)).amphora_order_id).toBe("API A");
    expect(await conflicts()).toMatchObject([{ kind: "mismatch", bound_id: "API A", source: "amphora-reserve" }]);
  });
});

describe("adoption", () => {
  it("an operator's --confirmed is refused while two orders carry our name; adopted once exactly that one remains", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s);
    providers.behaviour.amphoraReserveStatus = 502; // nothing created, nothing readable
    const reserve = await effectOf(hold.id, "amphora_reserve");
    expect(await run(s, reserve)).toMatchObject({ status: "unknown" });
    plant("API 77", hold.amphora_name);
    plant("API 78", hold.amphora_name);
    const decide = () =>
      resolveEffect(systemTarget("ops"), String(reserve.id), { verb: "confirmed", externalId: "API 77", by: "santi", evidence: "seen" }, { write: true });
    expect(await decide()).toMatchObject({ ok: true });
    expect(await run(s, reserve)).toMatchObject({ status: "unknown" });
    expect((await effectOf(hold.id, "amphora_reserve")).last_error).toMatch(/adoption refused: .*2 records under our key/);
    expect((await holdOf(s)).amphora_order_id).toBeNull();
    providers.amphoraOrders.delete("API 78");
    expect(await decide()).toMatchObject({ ok: true });
    expect(await run(s, reserve)).toMatchObject({ status: "confirmed", externalId: "API 77" });
    expect((await holdOf(s)).amphora_order_id).toBe("API 77");
  });
});

describe("operator attachment (the same identity rule)", () => {
  async function unknownNoId() {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s);
    providers.behaviour.amphoraReserveStatus = 502;
    await run(s, await effectOf(hold.id, "amphora_reserve"));
    await q(`UPDATE amphora_stock_holds SET state = 'unknown', unknown_at = now() WHERE id = $1`, [hold.id]);
    return { s, hold };
  }
  const attach = (holdId: string, amphoraOrderId: string, write = true) =>
    resolveStockHold(systemTarget("ops"), holdId, { verb: "attach", amphoraOrderId, by: "santi", evidence: "seen" }, { write });

  it("refused when Amphora holds no order under our name, or a different one than the operator names — nothing written", async () => {
    const { hold } = await unknownNoId();
    expect(await attach(hold.id, "API 9")).toMatchObject({ ok: false, reason: expect.stringMatching(/no order named/) });
    plant("API 8", hold.amphora_name);
    expect(await attach(hold.id, "API 9")).toMatchObject({ ok: false, reason: expect.stringMatching(/is API 8, not API 9/) });
    expect(await q(`SELECT count(*)::int AS n FROM stock_hold_decisions`)).toEqual([{ n: 0 }]);
    expect(await conflicts()).toEqual([]);
    expect((await holdOf({ id: hold.submission_id, orderId: hold.order_id })).amphora_order_id).toBeNull();
  });

  it("several orders under our name: refused, and the conflict is recorded (on --write only); then every attach is refused", async () => {
    const { hold } = await unknownNoId();
    plant("API 8", hold.amphora_name);
    plant("API 9", hold.amphora_name);
    expect(await attach(hold.id, "API 9", false)).toMatchObject({ ok: false, reason: expect.stringMatching(/refused: Amphora holds 2 records/) });
    expect(await conflicts()).toEqual([]);
    expect(await attach(hold.id, "API 9")).toMatchObject({ ok: false });
    expect(await conflicts()).toMatchObject([{ kind: "ambiguous", observed_ids: ["API 8", "API 9"], source: "stock-hold-attach" }]);
    providers.amphoraOrders.delete("API 8");
    expect(await attach(hold.id, "API 9")).toMatchObject({ ok: false, reason: expect.stringMatching(/undecided identity conflict/) });
  });

  it("the order is already another hold's: taken — refused, recorded; the unique index backs it", async () => {
    const { hold } = await unknownNoId();
    const other = await seedSubmission(env.pg, { orderId: "200", lines: [line(3, { action: "CAMBIO", newVariantId: V, payCents: 0 })] });
    await env.transact([holdStartStatement(other.id, other.orderId, [{ productsorderId: 3, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
    const otherHold = await holdOf(other);
    await q(`UPDATE amphora_stock_holds SET amphora_order_id = 'API 9' WHERE id = $1`, [otherHold.id]);
    plant("API 9", hold.amphora_name);
    expect(await attach(hold.id, "API 9")).toMatchObject({ ok: false, reason: expect.stringMatching(/already bound to another owner/) });
    expect(await conflicts()).toMatchObject([{ stock_hold_id: hold.id, kind: "taken", observed_ids: ["API 9"] }]);
    await expect(q(`UPDATE amphora_stock_holds SET amphora_order_id = 'API 9' WHERE id = $1`, [hold.id])).rejects.toThrow(/amphora_stock_holds_amphora_order_uq/);
  });

  it("an incomplete read cannot check the attach: refused, nothing recorded", async () => {
    const { hold } = await unknownNoId();
    plant("API 9", hold.amphora_name);
    providers.behaviour.amphoraListStatus = 500;
    expect(await attach(hold.id, "API 9")).toMatchObject({ ok: false, reason: expect.stringMatching(/could not be read completely/) });
    expect(await conflicts()).toEqual([]);
  });
});

describe("release confirmation", () => {
  /** A reserved hold bound to its one Amphora order, and its release decided. */
  async function releasing() {
    const s = await accepted();
    const hold = await sent(s, "PROCESSING_RESERVED_STOCK");
    await observe();
    expect(await holdOf(s)).toMatchObject({ state: "reserved" });
    await releaseFor(s);
    return { s, hold, release: await effectOf(hold.id, "amphora_reserve_release"), ours: `API 8D0F0EC5-RSV-${hold.id}` };
  }

  it("CANCELLED read back on exactly the stored id confirms and releases the hold", async () => {
    const { s, release } = await releasing();
    expect(await run(s, release)).toMatchObject({ status: "confirmed" });
    expect(await holdOf(s)).toMatchObject({ state: "released", amphora_status: "CANCELLED" });
  });

  it("a second order under our name at the read-back → never confirmed: unknown, the conflict recorded, the hold not released", async () => {
    const { s, hold, release, ours } = await releasing();
    plant("API STRAY", hold.amphora_name, "CANCELLED");
    expect(await run(s, release)).toMatchObject({ status: "unknown" });
    expect(providers.count("amphora", "cancel-order")).toBe(1);
    expect(await holdOf(s)).toMatchObject({ state: "reserved", amphora_order_id: ours });
    expect(await conflicts()).toMatchObject([
      { kind: "ambiguous", bound_id: ours, observed_ids: [ours, "API STRAY"].sort(), source: "amphora-reserve-release" },
    ]);
  });

  it("an incomplete read-back after an accepted cancel decides nothing: still dispatched, read again later", async () => {
    const { s, release } = await releasing();
    providers.behaviour.amphoraListStatus = 500;
    expect(await run(s, release)).toMatchObject({ status: "dispatched" });
    expect(await effectOf((await holdOf(s)).id, "amphora_reserve_release")).toMatchObject({ state: "dispatched" });
    // The observer's re-entry reads again: incomplete again → still dispatched, never unknown.
    const report = await observe();
    expect(report.releasesAwaiting).toEqual([release.id]);
    expect(await effectOf((await holdOf(s)).id, "amphora_reserve_release")).toMatchObject({ state: "dispatched", last_error: expect.stringMatching(/read incomplete/) });
    delete providers.behaviour.amphoraListStatus;
    expect((await observe()).releasesConfirmed).toEqual([release.id]);
    expect(await holdOf(s)).toMatchObject({ state: "released" });
  });
});

describe("R1-A4: one identity predicate — a conflict recorded after the claim blocks confirmation, adoption, status movement and release until decided", () => {
  /** An undecided conflict on the hold, as another reader would record it (an ambiguous sighting). */
  const contest = async (holdId: string, bound: string | null, observed: string[]) =>
    String(
      (
        await q(
          `INSERT INTO provider_identity_conflicts (stock_hold_id, resource, correlation_key, kind, bound_id, observed_ids, source)
           VALUES ($1, 'orders', 'our-key', 'ambiguous', $2, $3, 'stock-hold-observe') RETURNING id`,
          [holdId, bound, observed]
        )
      )[0].id
    );
  const decide = (conflictId: string) =>
    resolveIdentityConflict(systemTarget("ops"), conflictId, { verb: "binding-stands", by: "santi", evidence: "Amphora UI: ours" }, { write: true, mintOrder: (o: string) => systemTarget(o, "test") });

  it("release: the cancel is outstanding when the conflict is recorded → CANCELLED on the stored id is NOT confirmed, the hold is not released; decided → confirmed", async () => {
    const s = await accepted();
    const hold = await sent(s, "PROCESSING_RESERVED_STOCK");
    await observe();
    const ours = `API 8D0F0EC5-RSV-${hold.id}`;
    expect(await holdOf(s)).toMatchObject({ state: "reserved", amphora_order_id: ours });
    await releaseFor(s);
    const release = await effectOf(hold.id, "amphora_reserve_release");
    // Claimed and sent; Amphora accepted the cancel but the order still reads reserved.
    providers.behaviour.amphoraCancelNotApplied = true;
    expect(await run(s, release)).toMatchObject({ status: "dispatched" });
    // The contradiction arrives while the request is outstanding.
    const conflictId = await contest(hold.id, ours, [ours, "API OTHER"]);
    // Amphora now reads CANCELLED on exactly the stored id: the binding agrees, the owner does not.
    providers.amphoraOrders.get(ours)!.internal_status = "CANCELLED";
    expect(await run(s, release)).toMatchObject({ status: "unknown" });
    expect(await holdOf(s)).toMatchObject({ state: "reserved", released_at: null });
    expect(await effectOf(hold.id, "amphora_reserve_release")).toMatchObject({ state: "unknown", last_error: expect.stringMatching(/identity conflict/) });
    // The undecided row IS the disposition: nothing new was written for it.
    expect((await conflicts()).length).toBe(1);
    // Adoption is refused the same way while the conflict is undecided.
    expect(await resolveEffect(systemTarget("ops"), String(release.id), { verb: "confirmed", externalId: ours, by: "santi", evidence: "CANCELLED in the UI" }, { write: true }))
      .toMatchObject({ ok: true });
    expect(await run(s, release)).toMatchObject({ status: "unknown" });
    expect(await effectOf(hold.id, "amphora_reserve_release")).toMatchObject({ last_error: expect.stringMatching(/adoption refused: .*undecided identity conflict/) });
    expect(await holdOf(s)).toMatchObject({ state: "reserved" });
    // Decided: the same operator confirmation is adopted, the hold released.
    expect(await decide(conflictId)).toMatchObject({ ok: true, written: true });
    expect(await resolveEffect(systemTarget("ops"), String(release.id), { verb: "confirmed", externalId: ours, by: "santi", evidence: "CANCELLED in the UI" }, { write: true }))
      .toMatchObject({ ok: true });
    expect(await run(s, release)).toMatchObject({ status: "confirmed" });
    expect(await holdOf(s)).toMatchObject({ state: "released", amphora_status: "CANCELLED" });
  });

  it("status movement: a contested hold's agreeing read moves nothing; decided → the next read moves it", async () => {
    const s = await accepted();
    const hold = await sent(s, "PROCESSING_RESERVED_STOCK");
    const conflictId = await contest(hold.id, null, [`API 8D0F0EC5-RSV-${hold.id}`, "API OTHER"]);
    const report = await observe();
    expect(report.reserved).toEqual([]);
    expect(await holdOf(s)).toMatchObject({ state: "requested", amphora_order_id: null });
    expect(await decide(conflictId)).toMatchObject({ ok: true, written: true });
    expect((await observe()).reserved).toEqual([hold.id]);
  });

  it("claim: a contested hold's reserve waits (never claimed, never refused, nothing sent); the decision wakes it", async () => {
    const s = await accepted();
    await start(s);
    const hold = await holdOf(s);
    const conflictId = await contest(hold.id, null, ["API P", "API Q"]);
    const reserve = await effectOf(hold.id, "amphora_reserve");
    expect(await run(s, reserve)).toMatchObject({ status: "waiting", reason: "identity-contested" });
    expect(await effectOf(hold.id, "amphora_reserve")).toMatchObject({ state: "undispatched" });
    expect(providers.count("amphora", "reserve")).toBe(0);
    expect(await decide(conflictId)).toMatchObject({ ok: true, written: true });
    expect(woken).toEqual([reserve.id]);
    expect(await run(s, reserve)).toMatchObject({ status: "confirmed" });
  });

  it("a release's own read-back contradiction is persisted as read — one read, never re-read and lost", async () => {
    const s = await accepted();
    const hold = await sent(s, "PROCESSING_RESERVED_STOCK");
    await observe();
    await releaseFor(s);
    const release = await effectOf(hold.id, "amphora_reserve_release");
    plant("API STRAY", hold.amphora_name, "CANCELLED");
    const before = providers.count("amphora", "orders");
    expect(await run(s, release)).toMatchObject({ status: "unknown" });
    expect(providers.count("amphora", "orders") - before).toBe(1);
    expect(await conflicts()).toMatchObject([{ kind: "ambiguous", source: "amphora-reserve-release" }]);
  });
});
