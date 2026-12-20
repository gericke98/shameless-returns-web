import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { settlementDatabase } from "./support/settlementDb";
import { censusRun } from "./support/decisions";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// Exchange reservation plan R2-1, R2-3 (confirmed by live checks L1/L2,
// 2026-12-07), R3-1: the ONE observer of Amphora stock holds — every terminal
// clause releases, the cancellation lock does not, expiry releases and
// alerts, Amphora's status moves a requested hold, an EXCEPTION is released
// at once, and an accepted cancel is confirmed only when it reads CANCELLED.
// Real migrations (PGlite), real engine, Amphora faked at its transport.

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
import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { systemTarget, type VerifiedOrderId } from "@/lib/server/identity";
import { holdStartStatement } from "@/lib/stockHolds/start";
import { observeStockHolds } from "@/lib/stockHolds/observe";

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

async function accepted(orderId = "100") {
  return seedSubmission(env.pg, { orderId, lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 }), line(2)] });
}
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
const alertKeys = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((r) => r.dedupe_key);

/** Start the hold and send its reserve (Amphora's order reads `status`). */
async function sent(s: { id: string; orderId: string }, status = "NEW") {
  await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
  const hold = await holdOf(s.id);
  providers.behaviour.amphoraOrderStatus = status;
  await run(s, await effectOf(hold.id, "amphora_reserve"));
  return hold;
}
/** A hold the observer has seen reserved. */
async function reserved(s: { id: string; orderId: string }) {
  const hold = await sent(s, "PROCESSING_RESERVED_STOCK");
  await observe();
  expect(await holdOf(s.id)).toMatchObject({ state: "reserved" });
  return hold;
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  providers.reset();
  started.length = 0;
  process.env.AMPHORA_API_KEY = "amphora-key";
});

describe("status (R2-3, live checks L1/L2)", () => {
  it("PROCESSING_RESERVED_STOCK → reserved, with Amphora's id", async () => {
    const s = await accepted();
    const hold = await sent(s, "PROCESSING_RESERVED_STOCK");
    const report = await observe();
    expect(report.reserved).toEqual([hold.id]);
    expect(await holdOf(s.id)).toMatchObject({
      state: "reserved",
      amphora_order_id: `API 8D0F0EC5-RSV-${hold.id}`,
      amphora_status: "PROCESSING_RESERVED_STOCK",
    });
  });

  it("L1: EXCEPTION → short, its release dispatched at once, alerted; the release cancels and is confirmed on CANCELLED", async () => {
    const s = await accepted();
    const hold = await sent(s, "EXCEPTION");
    const report = await observe();
    expect(report.short).toEqual([hold.id]);
    expect(await holdOf(s.id)).toMatchObject({ state: "short", release_reason: "short" });
    const release = await effectOf(hold.id, "amphora_reserve_release");
    expect(release).toMatchObject({ state: "undispatched" });
    expect(started).toEqual([release.id]);
    expect(await alertKeys()).toContain(`stock-hold-short:${hold.id}`);
    // The executor the observer started:
    expect(await dispatchEffect(systemTarget(s.orderId, "test"), { effectId: release.id, orderId: s.orderId })).toMatchObject({ status: "confirmed" });
    expect(providers.count("amphora", "cancel-order")).toBe(1);
    expect(await holdOf(s.id)).toMatchObject({ state: "released", release_reason: "short" });
  });

  it("NEW: still requested before 30 minutes (Amphora's id stored); unknown and alerted after — never short", async () => {
    const s = await accepted();
    const hold = await sent(s, "NEW");
    await observe();
    expect(await holdOf(s.id)).toMatchObject({ state: "requested", amphora_order_id: `API 8D0F0EC5-RSV-${hold.id}` });
    await q(`UPDATE shipment_effects SET dispatched_at = now() - interval '31 minutes' WHERE stock_hold_id = $1`, [hold.id]);
    expect((await observe()).unknown).toEqual([hold.id]);
    expect(await holdOf(s.id)).toMatchObject({ state: "unknown" });
    expect(await alertKeys()).toEqual([`stock-hold-unknown:${hold.id}`]);
  });

  it("P2-1: an unknown hold is classified like a requested one — later PROCESSING_RESERVED_STOCK → reserved", async () => {
    const s = await accepted();
    const hold = await sent(s, "NEW");
    await q(`UPDATE shipment_effects SET dispatched_at = now() - interval '31 minutes' WHERE stock_hold_id = $1`, [hold.id]);
    await observe();
    expect(await holdOf(s.id)).toMatchObject({ state: "unknown" });
    [...providers.amphoraOrders.values()][0].internal_status = "PROCESSING_RESERVED_STOCK";
    expect((await observe()).reserved).toEqual([hold.id]);
    expect(await holdOf(s.id)).toMatchObject({ state: "reserved" });
  });

  it("P2-1: an unknown hold that turns EXCEPTION → short and its release started at once", async () => {
    const s = await accepted();
    const hold = await sent(s, "NEW");
    await q(`UPDATE shipment_effects SET dispatched_at = now() - interval '31 minutes' WHERE stock_hold_id = $1`, [hold.id]);
    await observe();
    [...providers.amphoraOrders.values()][0].internal_status = "EXCEPTION";
    expect((await observe()).short).toEqual([hold.id]);
    expect(await holdOf(s.id)).toMatchObject({ state: "short", release_reason: "short" });
    expect(started).toEqual([(await effectOf(hold.id, "amphora_reserve_release")).id]);
  });

  it("a reserve not yet sent is not read", async () => {
    const s = await accepted();
    await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
    await observe();
    expect(providers.count("amphora", "orders")).toBe(0);
  });
});

describe("release confirmed ONLY on CANCELLED (R2-5, L2)", () => {
  it("cancel 200 while still PROCESSING_RESERVED_STOCK → not released; the observer reads again; CANCELLED → released", async () => {
    const s = await accepted();
    const hold = await reserved(s);
    await q(`UPDATE productsorder SET refunded = true WHERE id = 1`);
    await observe(); // ends: release effect inserted and started
    const release = await effectOf(hold.id, "amphora_reserve_release");
    providers.behaviour.amphoraCancelNotApplied = true;
    expect(await run(s, release)).toMatchObject({ status: "dispatched" });
    expect(await holdOf(s.id)).toMatchObject({ state: "reserved" });
    const again = await observe();
    expect(again.releasesAwaiting).toEqual([release.id]);
    expect(await holdOf(s.id)).toMatchObject({ state: "reserved" });
    const [order] = [...providers.amphoraOrders.values()];
    order.internal_status = "CANCELLED";
    expect((await observe()).releasesConfirmed).toEqual([release.id]);
    expect(await holdOf(s.id)).toMatchObject({ state: "released", release_reason: "refunded", amphora_status: "CANCELLED" });
    expect(providers.count("amphora", "cancel-order")).toBe(1);
  });
});

describe("ends (R3-1): every terminal clause releases; the cancellation lock does not", () => {
  const op = (s: { id: string }, state: string) =>
    q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
       VALUES (gen_random_uuid(), $1::uuid, 'exchange_order', 'x:' || $1::text, '{1}', '{}', $2)`,
      [s.id, state]
    );
  const clauses: Array<[string, (s: { id: string; orderId: string }) => Promise<unknown>]> = [
    ["cancelled", (s) => q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [s.id])],
    ["settled", (s) => q(`UPDATE submission_lines SET settled_at = now() WHERE submission_id = $1`, [s.id])],
    ["refunded", () => q(`UPDATE productsorder SET refunded = true WHERE id = 1`)],
    [
      "approved",
      (s) =>
        q(`INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
           VALUES (1, $1, 'unpaid', 100, 100, 'santi')`, [s.id]),
    ],
    ["voided", (s) => op(s, "void")],
    [
      "manual",
      (s) =>
        q(`INSERT INTO settlement_holds (id, submission_id, cause, detail, taken_by, taken_at, resolution, resolved_at, resolved_by, evidence)
           VALUES (gen_random_uuid(), $1, 'operator', '{}', 'santi', now(), 'manual', now(), 'santi', 'paid by hand')`, [s.id]),
    ],
    [
      "disposition",
      async (s) =>
        q(`INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
           VALUES (1, $1, 'paid-outside', '{}', 'santi', gen_random_uuid(), '{}'::jsonb, $2)`, [s.orderId, await censusRun(q, { only: [1] })]),
    ],
  ];
  for (const [reason, end] of clauses) {
    it(`${reason}: the reserved hold's release is inserted with that reason and started`, async () => {
      const s = await accepted();
      const hold = await reserved(s);
      await end(s);
      const report = await observe();
      expect(report.ended).toEqual([{ hold: hold.id, reason }]);
      expect(await holdOf(s.id)).toMatchObject({ state: "reserved", release_reason: reason });
      const release = await effectOf(hold.id, "amphora_reserve_release");
      expect(started).toEqual([release.id]);
      // Once: the next pass decides nothing again.
      expect((await observe()).ended).toEqual([]);
    });
  }

  it("P2-2: a hold taken by hand before admission (resolve-hold --take) releases the hold (reason manual)", async () => {
    const s = await accepted();
    const hold = await reserved(s);
    const { openHold, resolveHold } = await import("@/lib/settlement/holdResolution");
    const ops = systemTarget("ops");
    expect(await openHold(ops, s.id, { by: "santi", evidence: "paid by hand" }, { write: true })).toMatchObject({ ok: true, written: true });
    const [settlementHold] = await q(`SELECT id FROM settlement_holds WHERE submission_id = $1`, [s.id]);
    expect(await resolveHold(ops, settlementHold.id, { verb: "take", by: "santi", evidence: "" }, { write: true })).toMatchObject({ ok: true, written: true });
    expect((await observe()).ended).toEqual([{ hold: hold.id, reason: "manual" }]);
    expect(await holdOf(s.id)).toMatchObject({ release_reason: "manual" });
  });

  it("a failed submission's hold is released with reason failed", async () => {
    const s = await accepted();
    const hold = await reserved(s);
    await q(`UPDATE return_submissions SET state = 'failed', failed_at = now(), failed_reason = 'x' WHERE id = $1`, [s.id]);
    expect((await observe()).ended).toEqual([{ hold: hold.id, reason: "failed" }]);
  });

  it("a failed cancel (the cancellation's holder handed back) keeps the hold", async () => {
    const s = await accepted();
    const hold = await reserved(s);
    await q(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now() WHERE id = $1`, [s.id]);
    expect((await observe()).ended).toEqual([]);
    await q(`UPDATE return_submissions SET holder = NULL, holder_since = NULL WHERE id = $1`, [s.id]);
    expect((await observe()).ended).toEqual([]);
    expect(await holdOf(s.id)).toMatchObject({ state: "reserved", release_reason: null });
    expect(await effectOf(hold.id, "amphora_reserve_release")).toBeUndefined();
  });

  it("a line that ends before its reserve was sent: released here, the reserve superseded, nothing sent", async () => {
    const s = await accepted();
    await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
    await q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [s.id]);
    await observe();
    const hold = await holdOf(s.id);
    expect(hold).toMatchObject({ state: "released", release_reason: "cancelled" });
    expect(await effectOf(hold.id, "amphora_reserve")).toMatchObject({ state: "superseded" });
    expect(providers.count("amphora")).toBe(0);
  });
});

describe("expiry (R2-1): released at unblock_at − 7 days, alerted, never renewed", () => {
  it("releases and alerts once", async () => {
    const s = await accepted();
    const hold = await reserved(s);
    await q(`UPDATE amphora_stock_holds SET unblock_at = now() + interval '8 days' WHERE id = $1`, [hold.id]);
    expect((await observe()).expired).toEqual([]);
    await q(`UPDATE amphora_stock_holds SET unblock_at = now() + interval '6 days' WHERE id = $1`, [hold.id]);
    expect((await observe()).expired).toEqual([hold.id]);
    expect(await holdOf(s.id)).toMatchObject({ release_reason: "expired" });
    expect(await alertKeys()).toEqual([`stock-hold-expired:${hold.id}`]);
    expect(providers.count("amphora", "reserve")).toBe(1); // never renewed
  });
});

describe("configuration", () => {
  it("without Amphora keys: ends are still decided, nothing is read", async () => {
    const s = await accepted();
    await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
    delete process.env.AMPHORA_API_KEY;
    await q(`UPDATE productsorder SET refunded = true WHERE id = 1`);
    const report = await observe();
    expect(report.notConfigured).toBe(true);
    expect(report.ended).toHaveLength(1);
    expect(providers.count("amphora")).toBe(0);
  });
});

describe("R1-A9: the observer's durable rotation", () => {
  it("limit 2, three holds Amphora keeps NEW (each stays eligible): the third is read on the second pass", async () => {
    const holds = [];
    providers.behaviour.amphoraOrderStatus = "NEW";
    for (const [k, order] of ["100", "101", "102"].entries()) {
      const po = 10 * (k + 1) + 1;
      const s = await seedSubmission(env.pg, { orderId: order, lines: [line(po, { action: "CAMBIO", newVariantId: V, payCents: 0 }), line(po + 1)] });
      await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: po, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
      const hold = await holdOf(s.id);
      await run(s, await effectOf(hold.id, "amphora_reserve"));
      holds.push(hold);
    }
    const observedIds = async () =>
      (await q(`SELECT id FROM amphora_stock_holds WHERE observed_at IS NOT NULL ORDER BY id`)).map((r) => String(r.id));
    const lastRead = () => {
      const asked = providers.sent.filter((r) => r.provider === "amphora" && r.op === "orders").at(-1);
      return JSON.stringify(asked?.body ?? "");
    };
    await observeStockHolds(deps, { deadline: Date.now() + 60_000, limit: 2 });
    expect(await observedIds()).toEqual([holds[0].id, holds[1].id].map(String).sort());
    expect(lastRead()).not.toContain(String(holds[2].id));
    // Before the fix every pass read the same oldest two (created_at, id).
    await observeStockHolds(deps, { deadline: Date.now() + 60_000, limit: 2 });
    expect(await observedIds()).toEqual(holds.map((h) => String(h.id)).sort());
    expect(lastRead()).toContain(String(holds[2].id));
    for (const h of holds) expect(await holdOf(String(h.submission_id))).toMatchObject({ state: "requested" });
  });
});
