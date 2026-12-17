import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StockFailure } from "@/lib/stockCoverage";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import type { SubmissionLineRow } from "@/lib/settlement/ledger";
import { configureShopify } from "./support/serviceEnv";

// Exchange reservation plan R2-5 / R3-2: the settlement swap. Admission ends
// the submission's Amphora holds in its own statement (reason `settled`), and
// the replacement order is never claimed — so never sent — until every hold
// is released, i.e. its cancel read back CANCELLED. Real ledger SQL (PGlite),
// Shopify at lib/settlement/shopify.ts, Amphora's stock at its reader and its
// orders at the transport.

configureShopify();
process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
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
const answers: Record<string, (variables: any) => any> = {};
const sent: Array<{ name: string; variables: any }> = [];
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string, variables: any) => {
      const name = /(?:query|mutation) (\w+)/.exec(query)![1];
      sent.push({ name, variables });
      const answer = answers[name];
      return answer ? { kind: "answer", body: answer(variables) } : { kind: "no-answer", error: "timeout" };
    },
  };
});
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as StockFailure | null, reads: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));
const providers = await vi.hoisted(async () => (await import("./support/fakeProviders")).fakeProviders());
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, isAxiosError: actual.isAxiosError, request: providers.request, post: providers.post } };
});
const started = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => {
    started.push(effectId);
    return { runId: `run-${effectId}` };
  },
}));

import { runEffect } from "@/lib/lifecycle/effects";
import { specOf } from "@/lib/lifecycle/steps";
import { systemTarget } from "@/lib/server/identity";

const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
const V = "gid://shopify/ProductVariant/11";
const exchangeLine = (po = 1, over: Partial<SubmissionLineRow> = {}) => line(po, { action: "CAMBIO", newVariantId: V, payCents: 0, ...over });
const mintOrder = (orderId: string) => systemTarget(orderId, "test");
const admit = async (id: string, lines: number[]) =>
  (await import("@/lib/settlement/admission")).admit(sys, id, lines, undefined, undefined, mintOrder);
const runOp = async (id: string) => (await import("@/lib/settlement/run")).run(sys, id);

function shopifyReturn(lines: SubmissionLineRow[], orderId = "100") {
  answers.SettlementAdmissionReturn = () => ({
    data: {
      return: {
        id: "gid://shopify/Return/1",
        status: "OPEN",
        exchangeLineItems: { nodes: [] },
        returnLineItems: {
          pageInfo: { hasNextPage: false },
          nodes: lines.map((l) => ({ id: l.returnLineItemId, quantity: l.quantity, processedQuantity: 0, fulfillmentLineItem: { id: l.fulfillmentLineItemId } })),
        },
        reverseFulfillmentOrders: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              lineItems: {
                pageInfo: { hasNextPage: false },
                nodes: lines.map((l) => ({
                  id: `gid://shopify/ReverseFulfillmentOrderLineItem/${l.productsorderId}`,
                  totalQuantity: l.quantity,
                  fulfillmentLineItem: { id: l.fulfillmentLineItemId },
                })),
              },
            },
          ],
        },
        order: { id: `gid://shopify/Order/${orderId}`, customer: { id: "gid://shopify/Customer/9" }, totalPriceSet: null },
      },
    },
  });
}

/** An accepted exchange, ready to admit, whose replacement is held at Amphora (reserved, or only requested). */
async function seeded(holdState: "reserved" | "requested-unsent" = "reserved") {
  const lines = [exchangeLine(1), line(2)];
  const s = await seedSubmission(env.pg, { lines });
  await q(
    `UPDATE orders SET shipping_name='Ana', shipping_address1='Calle 1', shipping_zip='28001', shipping_city='Madrid',
       shipping_province='Madrid', shipping_country='Spain', shipping_phone='600000000', email='c@example.com' WHERE id=$1`,
    [s.orderId]
  );
  shopifyReturn(lines, s.orderId);
  const [hold] = await q(
    `INSERT INTO amphora_stock_holds (submission_id, order_id, productsorder_id, replacement_variant_id, replacement_sku, units, unblock_at)
     VALUES ($1, $2, 1, $3, 'SKU-REPL', 1, now() + interval '90 days') RETURNING id, amphora_name`,
    [s.id, s.orderId, V]
  );
  const [sh] = await q(`SELECT id FROM return_shipments WHERE submission_id = $1`, [s.id]);
  await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, stock_hold_id) VALUES ($1, 'amphora_reserve', $2, $3)`, [
    sh.id,
    `reserve:${hold.id}`,
    hold.id,
  ]);
  if (holdState === "reserved") {
    const amphoraId = `API 8D0F0EC5-RSV-${hold.id}`;
    providers.amphoraOrders.set(amphoraId, { id: amphoraId, name: hold.amphora_name, internal_status: "PROCESSING_RESERVED_STOCK" });
    await q(
      `UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), request = '{}', dispatched_at = now(),
              outcome_at = now(), applied_at = now() WHERE stock_hold_id = $1`,
      [hold.id]
    );
    await q(`UPDATE amphora_stock_holds SET state = 'reserved', reserved_at = now(), amphora_order_id = $2 WHERE id = $1`, [hold.id, amphoraId]);
  }
  return { ...s, holdId: String(hold.id), shipmentId: String(sh.id) };
}
const holdOf = async (id: string) => (await q(`SELECT * FROM amphora_stock_holds WHERE id = $1`, [id]))[0];
const exchangeOp = async (submissionId: string) =>
  (await q(`SELECT id, state FROM settlement_operations WHERE submission_id = $1 AND kind = 'exchange_order'`, [submissionId]))[0];
const runRelease = async (s: { id: string; orderId: string; holdId: string; shipmentId: string }) =>
  runEffect(
    specOf({ submissionId: s.id, orderId: s.orderId, generation: null, job: systemTarget(s.orderId, "test") }, {
      shipmentId: s.shipmentId,
      kind: "amphora_reserve_release",
      commandKey: `release:${s.holdId}`,
    })
  );

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  for (const k of Object.keys(answers)) delete answers[k];
  sent.length = 0;
  started.length = 0;
  providers.reset();
  (await import("./support/amphoraStockMock")).resetStock(stock);
});

describe("R3-2: admission ends the holds in its own statement", () => {
  it("a reserved hold: its release (reason settled) is inserted with the admission and started after commit", async () => {
    const s = await seeded();
    stock.available[V] = 0; // the held unit left `available`: the exchange is covered by its own hold
    expect(await admit(s.id, [1, 2])).toMatchObject({ ok: true });
    expect(stock.reads).toBe(0);
    expect(await holdOf(s.holdId)).toMatchObject({ state: "reserved", release_reason: "settled" });
    const [release] = await q(`SELECT id, state FROM shipment_effects WHERE stock_hold_id = $1 AND kind = 'amphora_reserve_release'`, [s.holdId]);
    expect(release).toMatchObject({ state: "undispatched" });
    expect(started).toEqual([release.id]);
  });

  it("a hold whose reserve was never sent is released by the admission itself, and the exchange is claimable at once", async () => {
    const s = await seeded("requested-unsent");
    expect(await admit(s.id, [1, 2])).toMatchObject({ ok: true });
    expect(await holdOf(s.holdId)).toMatchObject({ state: "released", release_reason: "settled" });
    expect((await q(`SELECT state FROM shipment_effects WHERE stock_hold_id = $1`, [s.holdId])).map((r) => r.state)).toEqual(["superseded"]);
    expect(started).toEqual([]);
    expect(await runOp((await exchangeOp(s.id)).id)).not.toBe("not-claimed");
  });
});

describe("R2-5: orderCreate never claims before the reservation reads CANCELLED", () => {
  it("held → not claimed; cancel accepted but still reserved → not claimed; CANCELLED → claimed and sent", async () => {
    const s = await seeded();
    expect(await admit(s.id, [1, 2])).toMatchObject({ ok: true });
    const op = await exchangeOp(s.id);
    expect(await runOp(op.id)).toBe("not-claimed");
    expect(await exchangeOp(s.id)).toMatchObject({ state: "pending" });

    providers.behaviour.amphoraCancelNotApplied = true;
    expect(await runRelease(s)).toMatchObject({ status: "dispatched" });
    expect(await runOp(op.id)).toBe("not-claimed");
    expect(sent.some((x) => x.name === "ReplacementOrderCreate" || /orderCreate/i.test(x.name))).toBe(false);

    [...providers.amphoraOrders.values()][0].internal_status = "CANCELLED";
    expect(await runRelease(s)).toMatchObject({ status: "confirmed" });
    expect(await holdOf(s.holdId)).toMatchObject({ state: "released" });
    // The unit is back: the coverage re-check reads it, and the order is claimed and sent.
    stock.available[V] = 1;
    expect(await runOp(op.id)).toBe("in-flight");
    expect(stock.reads).toBe(1);
    expect((await exchangeOp(s.id)).state).toBe("dispatched");
  });
});

describe("P2-6 (Santi, 2026-12-07): the customer whose unit was held keeps it", () => {
  it("an earlier unheld promise plus a later held line → the held line's orderCreate proceeds; the earlier line stays stock-short", async () => {
    const later = await seeded(); // order 100: its own reserved hold
    const earlier = await seedSubmission(env.pg, { orderId: "200", lines: [exchangeLine(3)] }); // no hold
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T10:00:00Z' WHERE id = $1`, [earlier.id]);
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-21T10:00:00Z' WHERE id = $1`, [later.id]);
    shopifyReturn([exchangeLine(1), line(2)], later.orderId);
    expect(await admit(later.id, [1, 2])).toMatchObject({ ok: true });
    const [order] = [...providers.amphoraOrders.values()];
    order.internal_status = "CANCELLED";
    expect(await runRelease(later)).toMatchObject({ status: "confirmed" });
    expect(await holdOf(later.holdId)).toMatchObject({ state: "released", release_reason: "settled" });
    // The held unit is back: ONE available, and an earlier customer's unheld promise for the same SKU.
    stock.available[V] = 1;
    const op = await exchangeOp(later.id);
    expect(await runOp(op.id)).toBe("in-flight");
    expect((await exchangeOp(later.id)).state).toBe("dispatched");
    // The earlier one, admitted next (the unit now gone), is held stock-short.
    stock.available[V] = 0;
    await q(
      `UPDATE orders SET shipping_name='Eva', shipping_address1='Calle 2', shipping_zip='28002', shipping_city='Madrid',
         shipping_province='Madrid', shipping_country='Spain', shipping_phone='600000001', email='e@example.com' WHERE id='200'`
    );
    shopifyReturn([exchangeLine(3)], "200");
    expect(await admit(earlier.id, [3])).toMatchObject({ ok: false, refusal: { kind: "stock-short" } });
  });
});


describe("D9-A: the pre-arm report's execution eligibility is claim's own predicates, as data", () => {
  it("an exchange blocked by an unreleased stock hold: named by id, not claimable — and the claim agrees; released → the block is gone", async () => {
    const s = await seeded();
    expect(await admit(s.id, [1, 2])).toMatchObject({ ok: true });
    const op = await exchangeOp(s.id);
    const { outstandingOperations } = await import("@/lib/settlement/ledger");
    const eligibilityOf = async () => (await outstandingOperations()).find((o) => o.id === op.id)!.eligibility;

    expect(await eligibilityOf()).toMatchObject({
      claimableState: true,
      dependencyDone: true,
      blockingHolds: [],
      takenByHand: false,
      unreleasedStockHolds: [s.holdId],
      legacyShape: false,
      claimable: false,
    });
    // The report and the claim cannot disagree: the claim refuses the same op.
    expect(await runOp(op.id)).toBe("not-claimed");

    [...providers.amphoraOrders.values()][0].internal_status = "CANCELLED";
    expect(await runRelease(s)).toMatchObject({ status: "confirmed" });
    expect(await eligibilityOf()).toMatchObject({ unreleasedStockHolds: [], claimable: true });
    // Readiness is reported apart from eligibility (lib/settlement/readiness.ts), never folded into it.
    expect(Object.keys(await eligibilityOf())).not.toContain("readiness");
  });
});
