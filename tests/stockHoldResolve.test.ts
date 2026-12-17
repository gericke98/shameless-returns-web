import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// Whole-branch review P1-1 / P1-2 / P3: a hold the system cannot end by
// itself is ended by an operator's recorded decision (scripts/
// resolve-stock-hold.ts); a release refused before it is sent holds settlement
// like any refusal; a replacement order blocked by a hold for over 6 h is
// alerted once. Real migrations (PGlite), real engine, Amphora faked at its transport.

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

import { runEffect } from "@/lib/lifecycle/effects";
import { specOf } from "@/lib/lifecycle/steps";
import { unplannedEffectsToRecover } from "@/lib/lifecycle/recovery";
import { systemTarget } from "@/lib/server/identity";
import { holdStartStatement } from "@/lib/stockHolds/start";
import { holdReleaseStatement } from "@/lib/stockHolds/release";
import { resolveStockHold } from "@/lib/stockHolds/resolve";
import { alertExchangesBlockedByHolds } from "@/lib/stockHolds/blocked";

const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
const V = "gid://shopify/ProductVariant/11";
const ops = systemTarget("ops");
const accepted = () => seedSubmission(env.pg, { orderId: "100", lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 }), line(2)] });
const holdOf = async (submissionId: string) => (await q(`SELECT * FROM amphora_stock_holds WHERE submission_id = $1`, [submissionId]))[0];
const effectOf = async (holdId: string, kind: string) =>
  (await q(`SELECT * FROM shipment_effects WHERE stock_hold_id = $1 AND kind = $2`, [holdId, kind]))[0];
const run = (s: { id: string; orderId: string }, e: any) =>
  runEffect(
    specOf({ submissionId: s.id, orderId: s.orderId, generation: null, job: systemTarget(s.orderId, "test") }, {
      shipmentId: String(e.shipment_id),
      kind: e.kind,
      commandKey: String(e.command_key),
    })
  );
const release = (submissionId: string, reason = "settled") =>
  env.transact([holdReleaseStatement(sql`h.submission_id = ${submissionId}`, sql`${reason}::text`)]);
const decide = (holdId: string, d: any, write = true) => resolveStockHold(ops, holdId, { by: "santi", evidence: "seen in Amphora", ...d }, { write });

/** A reserved hold whose reserve was sent (Amphora's order exists, PROCESSING_RESERVED_STOCK). */
async function reserved() {
  const s = await accepted();
  await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
  const hold = await holdOf(s.id);
  providers.behaviour.amphoraOrderStatus = "PROCESSING_RESERVED_STOCK";
  await run(s, await effectOf(hold.id, "amphora_reserve"));
  const [order] = [...providers.amphoraOrders.values()];
  await q(`UPDATE amphora_stock_holds SET state = 'reserved', reserved_at = now(), amphora_order_id = $2 WHERE id = $1`, [hold.id, order.id]);
  return { s, hold, order };
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  providers.reset();
});

describe("P1-1: a refused release no longer blocks the exchange forever", () => {
  it("Amphora refuses the cancel → settlement held; cancelled-by-hand releases the hold (manual), recorded; the claim precondition holds again", async () => {
    const { s, hold, order } = await reserved();
    await release(s.id);
    order.internal_status = "PROCESSING";
    providers.behaviour.amphoraCancelStatus = 400;
    expect(await run(s, await effectOf(hold.id, "amphora_reserve_release"))).toMatchObject({ status: "rejected" });
    const [held] = await q(`SELECT id FROM settlement_holds WHERE submission_id = $1`, [s.id]);
    const [alert] = await q(`SELECT body FROM ops_alerts WHERE dedupe_key = $1`, [`settlement-held:${held.id}`]);
    expect(alert.body).toContain(`scripts/resolve-stock-hold.ts --hold ${hold.id} --cancelled-by-hand`);

    // Dry run first: nothing written.
    expect(await decide(hold.id, { verb: "cancelled-by-hand" }, false)).toMatchObject({ ok: true, written: false });
    expect(await q(`SELECT count(*)::int AS n FROM stock_hold_decisions`)).toEqual([{ n: 0 }]);
    const out = await decide(hold.id, { verb: "cancelled-by-hand" });
    expect(out).toMatchObject({ ok: true, written: true });
    expect(await holdOf(s.id)).toMatchObject({ state: "released", release_reason: "manual" });
    expect(await q(`SELECT id, hold_id, decision, decided_by, evidence FROM stock_hold_decisions`)).toEqual([
      { id: (out as any).decisionId, hold_id: hold.id, decision: "cancelled-by-hand", decided_by: "santi", evidence: "seen in Amphora" },
    ]);
    // The claim precondition holds now (the settlement hold is released by its own command).
    const [{ n }] = await q(`SELECT count(*)::int AS n FROM amphora_stock_holds WHERE submission_id = $1 AND state <> 'released'`, [s.id]);
    expect(n).toBe(0);
    // A released hold takes no second decision.
    expect(await decide(hold.id, { verb: "cancelled-by-hand" })).toMatchObject({ ok: false });
  });

  it("P3: a release refused BEFORE it is sent holds settlement too, and its alert says nothing reached Amphora", async () => {
    const { s, hold } = await reserved();
    await release(s.id);
    const row = await effectOf(hold.id, "amphora_reserve_release");
    const { amphoraReserveReleaseEffect } = await import("@/lib/lifecycle/providers/amphoraReserveRelease");
    const { FatalError } = await import("workflow");
    const scope = { submissionId: s.id, orderId: s.orderId, generation: null, job: systemTarget(s.orderId, "test") };
    const ref = { shipmentId: String(row.shipment_id), kind: "amphora_reserve_release" as const, commandKey: String(row.command_key) };
    const provider = amphoraReserveReleaseEffect(scope, ref.shipmentId, ref.commandKey);
    const out = await runEffect({
      ...provider,
      ref,
      scope,
      prepare: async () => {
        throw new FatalError("the release's frozen request cannot be built");
      },
    } as any);
    expect(out).toMatchObject({ status: "rejected", state: "refused" });
    expect(providers.count("amphora", "cancel-order")).toBe(0);
    const [held] = await q(`SELECT id, cause FROM settlement_holds WHERE submission_id = $1`, [s.id]);
    expect(held.cause).toBe("stock-hold-release-refused");
    const bodies = (await q(`SELECT dedupe_key, body FROM ops_alerts ORDER BY dedupe_key`)).map((r) => `${r.dedupe_key}: ${r.body}`).join("\n");
    expect(bodies).toContain("refused BEFORE it was sent");
    expect(bodies).not.toContain("The submission is failed");
  });
});

describe("P1-2: an unknown hold with no Amphora id", () => {
  async function unknownNoId() {
    const s = await accepted();
    await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
    const hold = await holdOf(s.id);
    providers.behaviour.amphoraReserveStatus = 502;
    await run(s, await effectOf(hold.id, "amphora_reserve")); // unknown reserve, nothing read back
    await q(`UPDATE amphora_stock_holds SET state = 'unknown', unknown_at = now() WHERE id = $1`, [hold.id]);
    await release(s.id, "cancelled");
    return { s, hold };
  }

  it("attach: the operator names Amphora's order; its release becomes runnable (the normal path)", async () => {
    const { hold } = await unknownNoId();
    await q(`UPDATE shipment_effects SET created_at = now() - interval '5 minutes'`);
    expect((await unplannedEffectsToRecover(50)).map((e) => e.kind)).not.toContain("amphora_reserve_release");
    // B4 (D6-A): the attach is checked by the same identity rule — Amphora holds exactly API 9 under our name.
    providers.amphoraOrders.set("API 9", { id: "API 9", name: hold.amphora_name, internal_status: "NEW" });
    expect(await decide(hold.id, { verb: "attach", amphoraOrderId: "API 9" })).toMatchObject({ ok: true, written: true });
    expect(await q(`SELECT amphora_order_id, state FROM amphora_stock_holds`)).toEqual([{ amphora_order_id: "API 9", state: "unknown" }]);
    expect((await unplannedEffectsToRecover(50)).map((e) => e.kind)).toContain("amphora_reserve_release");
    expect(await q(`SELECT decision, amphora_order_id FROM stock_hold_decisions`)).toEqual([{ decision: "attach", amphora_order_id: "API 9" }]);
    // Attached once: a second attach is refused.
    expect(await decide(hold.id, { verb: "attach", amphoraOrderId: "API 10" })).toMatchObject({ ok: false });
  });

  it("R1-A3: nothing-at-amphora is refused while the reserve's outcome is undecided; the reserve's own decision (resolve-effect --rejected) ends the hold", async () => {
    const { hold } = await unknownNoId();
    const refused = await decide(hold.id, { verb: "nothing-at-amphora" });
    expect(refused).toMatchObject({ ok: false, reason: expect.stringContaining("a reservation may still land") });
    expect(await holdOf(hold.submission_id)).toMatchObject({ state: "unknown" });
    expect(await q(`SELECT count(*)::int AS n FROM stock_hold_decisions`)).toEqual([{ n: 0 }]);

    const { resolveEffect } = await import("@/lib/lifecycle/resolveEffect");
    const reserve = await effectOf(hold.id, "amphora_reserve");
    expect(await resolveEffect(ops, reserve.id, { verb: "rejected", by: "santi", evidence: "no #RSV order at Amphora" }, { write: true })).toMatchObject({ ok: true });
    // Released; its reason stays the one decided first (the line was cancelled).
    expect(await q(`SELECT state, release_reason FROM amphora_stock_holds`)).toEqual([{ state: "released", release_reason: "cancelled" }]);
    expect(await effectOf(hold.id, "amphora_reserve_release")).toMatchObject({ state: "superseded" });
  });

  it("nothing-at-amphora on a reserve never sent: released (not-reserved) with its evidence; the reserve superseded in the same statement", async () => {
    const s = await accepted();
    await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
    const hold = await holdOf(s.id);
    expect(await decide(hold.id, { verb: "nothing-at-amphora" })).toMatchObject({ ok: true, written: true });
    expect(await q(`SELECT state, release_reason FROM amphora_stock_holds`)).toEqual([{ state: "released", release_reason: "not-reserved" }]);
    expect(await effectOf(hold.id, "amphora_reserve")).toMatchObject({ state: "superseded" });
    // The superseded reserve can never be claimed: nothing reaches Amphora.
    expect(await run(s, await effectOf(hold.id, "amphora_reserve"))).not.toMatchObject({ status: "confirmed" });
    expect(providers.count("amphora", "reserve")).toBe(0);
  });

  it("a decision without who or evidence is refused", async () => {
    const { hold } = await unknownNoId();
    expect(await resolveStockHold(ops, hold.id, { verb: "nothing-at-amphora", by: " ", evidence: "x" }, { write: true })).toMatchObject({ ok: false });
    expect(await resolveStockHold(ops, hold.id, { verb: "nothing-at-amphora", by: "santi", evidence: "" }, { write: true })).toMatchObject({ ok: false });
  });
});

describe("P1-2: an exchange blocked by a hold for over 6 h is alerted once per op", () => {
  it("alerts once, naming the hold's commands; not before 6 h, not after the hold is released", async () => {
    const { s, hold } = await reserved();
    await release(s.id);
    const [op] = await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
       VALUES (gen_random_uuid(), $1::uuid, 'exchange_order', 'x:' || $1::text, '{1}', '{}', 'pending') RETURNING id`,
      [s.id]
    );
    expect(await alertExchangesBlockedByHolds()).toEqual([]);
    await q(`UPDATE amphora_stock_holds SET release_requested_at = now() - interval '7 hours' WHERE id = $1`, [hold.id]);
    expect(await alertExchangesBlockedByHolds()).toEqual([op.id]);
    expect(await alertExchangesBlockedByHolds()).toEqual([op.id]);
    const alerts = await q(`SELECT dedupe_key, body FROM ops_alerts WHERE dedupe_key LIKE 'exchange-blocked-by-stock-hold:%'`);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].dedupe_key).toBe(`exchange-blocked-by-stock-hold:${op.id}`);
    expect(alerts[0].body).toContain(`--hold ${hold.id} --cancelled-by-hand`);
    await decide(hold.id, { verb: "cancelled-by-hand" });
    expect(await alertExchangesBlockedByHolds()).toEqual([]);
  });
});

describe("R1-A3 — an operator's ending is a transition of the hold AND its reserve: nothing orphans a reservation", () => {
  async function startedHold() {
    const s = await accepted();
    await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
    return { s, hold: await holdOf(s.id) };
  }
  /** The reserve claimed and its POST outstanding: dispatched, no outcome yet. */
  async function inFlight() {
    const { s, hold } = await startedHold();
    providers.behaviour.amphoraReserveStatus = 502;
    await run(s, await effectOf(hold.id, "amphora_reserve")); // unknown
    await q(`UPDATE shipment_effects SET state = 'dispatched', outcome_at = NULL, last_error = NULL WHERE stock_hold_id = $1 AND kind = 'amphora_reserve'`, [hold.id]);
    return { s, hold };
  }
  const liveHolds = async (submissionId: string) =>
    (await q(`SELECT count(*)::int AS n FROM amphora_stock_holds WHERE submission_id = $1 AND state <> 'released'`, [submissionId]))[0].n;

  for (const verb of ["nothing-at-amphora", "cancelled-by-hand"] as const) {
    it(`${verb} against an outstanding reserve is refused: the hold stays live, so the exchange stays blocked`, async () => {
      const { s, hold } = await inFlight();
      expect(await decide(hold.id, { verb })).toMatchObject({ ok: false, reason: expect.stringContaining("may still land") });
      expect(await liveHolds(s.id)).toBe(1);
      expect(await q(`SELECT count(*)::int AS n FROM stock_hold_decisions`)).toEqual([{ n: 0 }]);
    });
  }

  it("the reserve is claimed between the operator's read and the decision: the decision, re-decided under the locks, writes nothing", async () => {
    const { s, hold } = await startedHold();
    // The operator's read sees a sendable reserve (nothing-at-amphora allowed) …
    const realTransact = env.transact;
    let raced = false;
    (env as any).transact = async (statements: any[]) => {
      if (!raced) {
        raced = true;
        // … and the reserve's claim lands first (the same locks; its commit is the boundary).
        await q(`UPDATE shipment_effects SET state = 'dispatched', claim_token = gen_random_uuid(), generation = 1, dispatched_at = now(), request = '{}'::jsonb
                  WHERE stock_hold_id = $1 AND kind = 'amphora_reserve'`, [hold.id]);
      }
      return realTransact(statements);
    };
    try {
      expect(await decide(hold.id, { verb: "nothing-at-amphora" })).toMatchObject({ ok: false, reason: expect.stringContaining("changed while deciding") });
    } finally {
      (env as any).transact = realTransact;
    }
    expect(await liveHolds(s.id)).toBe(1);
    expect(await effectOf(hold.id, "amphora_reserve")).toMatchObject({ state: "dispatched" });
  });

  it("a reserve Amphora acknowledged (201 {}) contradicts nothing-at-amphora; cancelled-by-hand needs the order bound first", async () => {
    const { s, hold } = await startedHold();
    await run(s, await effectOf(hold.id, "amphora_reserve")); // confirmed, acknowledged-unbound
    expect(await holdOf(s.id)).toMatchObject({ amphora_order_id: null });
    expect(await decide(hold.id, { verb: "nothing-at-amphora" })).toMatchObject({ ok: false, reason: expect.stringContaining("contradicts") });
    expect(await decide(hold.id, { verb: "cancelled-by-hand" })).toMatchObject({ ok: false, reason: expect.stringContaining("attach the order") });
    expect(await liveHolds(s.id)).toBe(1);
  });

  it("attach is refused while the reserve could still be sent (it would give the hold a second order)", async () => {
    const { s, hold } = await startedHold();
    providers.amphoraOrders.set("API 9", { id: "API 9", name: hold.amphora_name, internal_status: "NEW" });
    expect(await decide(hold.id, { verb: "attach", amphoraOrderId: "API 9" })).toMatchObject({ ok: false, reason: expect.stringContaining("second one") });
    expect(await holdOf(s.id)).toMatchObject({ amphora_order_id: null });
  });
});
