import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { pg16Available, startPg16 } from "./support/pg16";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// F4 cutover B4 (D6-A), layer "races", on two real connections (PostgreSQL 16):
// a hold's Amphora id is bound ONCE.
//  1. two confirmations bind DIFFERENT ids to one hold at once → exactly one
//     binds; the other's binding check (re-evaluated on the row's latest
//     version) writes nothing — never a merge, never an overwrite;
//  2. two holds bind the SAME id at once → exactly one binds; the other is
//     refused by drizzle/0032's unique index (exclusive ownership).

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

import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";
import { amphoraReserveEffect, type AmphoraReserveRequest } from "@/lib/lifecycle/providers/amphoraReserve";
import { holdStartStatement } from "@/lib/stockHolds/start";
import { systemTarget } from "@/lib/server/identity";

const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;
const V = "gid://shopify/ProductVariant/11";
const ROUNDS = 8;

async function heldLine(orderId: string, row: number) {
  const s = await seedSubmission(env.pool as any, { orderId, lines: [line(row, { action: "CAMBIO", newVariantId: V, payCents: 0 })] });
  await env.transact([holdStartStatement(s.id, s.orderId, [{ productsorderId: row, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
  const [hold] = await q(`SELECT h.id, h.amphora_name, sh.id AS shipment_id FROM amphora_stock_holds h
                           JOIN return_shipments sh ON sh.submission_id = h.submission_id WHERE h.submission_id = $1`, [s.id]);
  return { s, hold };
}

/** The reserve confirmation's own writes for `externalId`, under the hold's locks, guarded by the provider's binding check. */
function bindTx(h: Awaited<ReturnType<typeof heldLine>>, externalId: string) {
  const scope = { submissionId: h.s.id, orderId: h.s.orderId, generation: null, job: systemTarget(h.s.orderId, "test") };
  const provider = amphoraReserveEffect(scope, String(h.hold.shipment_id), `reserve:${h.hold.id}`);
  const request = { holdId: String(h.hold.id), amphoraName: String(h.hold.amphora_name), body: {} } as unknown as AmphoraReserveRequest;
  const { agrees } = provider.binding!(externalId, request);
  return env.transact([
    ...lifecycleLockPrefix({ submissionId: h.s.id, orderId: h.s.orderId }, String(h.hold.shipment_id)),
    ...provider.onConfirmed!({ externalId, evidence: null }, agrees, request),
  ]);
}

describe.skipIf(!pg16Available)("hold identity races on PostgreSQL 16 (B4, D6-A)", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
  });

  it("two different ids for one hold at once: exactly one is bound, the other writes nothing", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      await env.reset();
      const h = await heldLine("100", 1);
      const outcomes = await Promise.allSettled([bindTx(h, "API A"), bindTx(h, "API B")]);
      expect(outcomes.every((o) => o.status === "fulfilled")).toBe(true);
      const [{ amphora_order_id }] = await q(`SELECT amphora_order_id FROM amphora_stock_holds WHERE id = $1`, [h.hold.id]);
      expect(["API A", "API B"]).toContain(amphora_order_id);
      // The loser's binding check holds no more: a second attempt of it still writes nothing.
      const loser = amphora_order_id === "API A" ? "API B" : "API A";
      await bindTx(h, loser);
      expect((await q(`SELECT amphora_order_id FROM amphora_stock_holds WHERE id = $1`, [h.hold.id]))[0].amphora_order_id).toBe(amphora_order_id);
    }
  });

  it("one id for two holds at once: exactly one is bound; the other is refused by the unique index", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      await env.reset();
      const a = await heldLine("100", 1);
      const b = await heldLine("200", 2);
      const outcomes = await Promise.allSettled([bindTx(a, "API X"), bindTx(b, "API X")]);
      const bound = await q(`SELECT id FROM amphora_stock_holds WHERE amphora_order_id = 'API X'`);
      expect(bound).toHaveLength(1);
      const rejected = outcomes.filter((o) => o.status === "rejected") as PromiseRejectedResult[];
      // Either the loser saw the winner's commit (its check wrote nothing) or it raced past it into the index.
      for (const r of rejected) expect(String(r.reason?.message ?? r.reason)).toMatch(/amphora_stock_holds_amphora_order_uq/);
    }
  });
});
