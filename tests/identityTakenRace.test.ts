import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { pg16Available, startPg16 } from "./support/pg16";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// R1-A4 / Phase B §3 (D6-A), on two CONNECTIONS of a real PostgreSQL 16: two
// holds' reserves both learn, from their own complete reads, that Amphora's
// order is the SAME id, and confirm at once. Exactly one binds it
// (drizzle/0032's unique index stays the final invariant); the other's
// confirmation becomes durable `taken` evidence on its hold, in this very
// invocation — whether its write saw the winner's commit (its binding check
// wrote nothing) or raced past it into the unique index. Never a zero-row
// no-op or an exception left for another invocation to rediscover.

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let env: Awaited<ReturnType<typeof startPg16>>;
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({
      get default() {
        return env.db;
      },
      transact: (s: any) => env.transact(s),
      readQuery: (s: any) => env.readQuery(s),
    }))()
  )
);
const providers = await vi.hoisted(async () => (await import("./support/fakeProviders")).fakeProviders());
/** Every order Amphora lists reads as this one id (two holds' names, one Amphora order). */
const shared = vi.hoisted(() => ({ id: null as string | null }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      isAxiosError: actual.isAxiosError,
      request: async (config: any) => {
        await new Promise((r) => setTimeout(r, 5));
        const res = await providers.request(config);
        if (shared.id && Array.isArray(res?.data?.orders)) {
          return { ...res, data: { ...res.data, orders: res.data.orders.map((o: any) => ({ ...o, id: shared.id })) } };
        }
        return res;
      },
      post: providers.post,
    },
  };
});

import { runEffect } from "@/lib/lifecycle/effects";
import { specOf } from "@/lib/lifecycle/steps";
import { systemTarget } from "@/lib/server/identity";
import { holdStartStatement } from "@/lib/stockHolds/start";

const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;
const V = "gid://shopify/ProductVariant/11";
const ROUNDS = 8;

async function heldLine(orderId: string, row: number) {
  const s = await seedSubmission(env.pool as any, { orderId, lines: [line(row, { action: "CAMBIO", newVariantId: V, payCents: 0 })] });
  await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: row, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
  const [reserve] = await q(
    `SELECT e.id, e.shipment_id, e.command_key, e.stock_hold_id FROM shipment_effects e
       JOIN return_shipments sh ON sh.id = e.shipment_id WHERE sh.submission_id = $1 AND e.kind = 'amphora_reserve'`,
    [s.id]
  );
  return { s, reserve };
}
const runReserve = (h: Awaited<ReturnType<typeof heldLine>>) =>
  runEffect(
    specOf(
      { submissionId: h.s.id, orderId: h.s.orderId, generation: null, job: systemTarget(h.s.orderId, "test") },
      { shipmentId: String(h.reserve.shipment_id), kind: "amphora_reserve", commandKey: String(h.reserve.command_key) }
    )
  );

describe.skipIf(!pg16Available)("R1-A4 Phase B §3: one Amphora id confirmed by two holds at once (PostgreSQL 16)", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
    providers.reset();
    shared.id = null;
  });

  it("exactly one binds; the loser's confirmation is a durable `taken` conflict on its hold, its reserve unknown — every round", async () => {
    for (let i = 0; i < ROUNDS; i += 1) {
      await env.reset();
      providers.reset();
      const a = await heldLine("100", 1);
      const b = await heldLine("200", 2);
      // Each POST lands at Amphora and its answer is lost: the engine reconciles by OUR name, and both read API X.
      providers.behaviour.amphoraReserveLost = true;
      shared.id = "API X";
      const results = await Promise.all([runReserve(a), runReserve(b)]);
      shared.id = null;

      const bound = await q(`SELECT id FROM amphora_stock_holds WHERE amphora_order_id = 'API X'`);
      expect(bound).toHaveLength(1);
      const winner = String(bound[0].id);
      const loser = winner === String(a.reserve.stock_hold_id) ? b : a;
      expect(results.filter((r) => r.status === "confirmed")).toHaveLength(1);
      expect(await q(`SELECT state, last_error FROM shipment_effects WHERE id = $1`, [loser.reserve.id])).toMatchObject([
        { state: "unknown", last_error: expect.stringMatching(/identity conflict/) },
      ]);
      // The durable evidence, written by THIS invocation.
      expect(await q(`SELECT stock_hold_id, kind, bound_id, observed_ids, source, resolved_at FROM provider_identity_conflicts`)).toEqual([
        {
          stock_hold_id: String(loser.reserve.stock_hold_id),
          kind: "taken",
          bound_id: null,
          observed_ids: ["API X"],
          source: "amphora-reserve",
          resolved_at: null,
        },
      ]);
      expect((await q(`SELECT amphora_order_id FROM amphora_stock_holds WHERE id = $1`, [loser.reserve.stock_hold_id]))[0].amphora_order_id).toBeNull();
    }
  }, 120_000);
});
