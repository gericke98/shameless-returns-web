import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { sys } from "./support/verified";
import { pg16Available, startPg16 } from "./support/pg16";
import { planFor, seedSubmission, admissionIdentity } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// Whole-branch review P2-5: settlement's admission releasing a hold, racing
// the hold's reserve claim, on two CONNECTIONS of a real PostgreSQL 16. Both
// take the submission → shipment → registration prefix (R3-5), so exactly one
// order holds every round:
//   - the reserve claimed first → it is sent, and the admission inserts the
//     hold's release effect (never a release on the spot of a sent reserve);
//   - the admission first → the hold is released on the spot, the reserve is
//     superseded or withheld, and nothing reaches Amphora.

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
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
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      isAxiosError: actual.isAxiosError,
      request: async (config: any) => {
        await new Promise((r) => setTimeout(r, 10));
        return providers.request(config);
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
const ROUNDS = 15;

describe.skipIf(!pg16Available)("stock-hold races on PostgreSQL 16 (P2-5)", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
    providers.reset();
  });

  it("admission's release vs the reserve's claim: never a reserve sent with its hold released on the spot", async () => {
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    const outcomes = new Set<string>();
    for (let i = 0; i < ROUNDS; i += 1) {
      await env.reset();
      providers.reset();
      const seeded = await seedSubmission(env.pool as any, { lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 }), line(2)] });
      await env.transact([holdStartStatement(seeded.id, seeded.orderId, [{ productsorderId: 1, variantId: V, sku: "SKU-REPL" }], sql`true`)]);
      const [reserve] = await q(`SELECT id, shipment_id, command_key FROM shipment_effects WHERE kind = 'amphora_reserve'`);
      const plan = planFor(seeded);
      const scope = { submissionId: seeded.id, orderId: seeded.orderId, generation: null, job: systemTarget(seeded.orderId, "test") };
      const [admitted, sent] = await Promise.all([
        // Staggered by round, so both orders occur: the admission now, or after the reserve has a head start.
        new Promise((r) => setTimeout(r, (i % 3) * 8)).then(() =>
          insertAdmission(sys, { ...admissionIdentity(), submissionId: seeded.id, rows: [1, 2], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment })
        ),
        runEffect(specOf(scope, { shipmentId: String(reserve.shipment_id), kind: "amphora_reserve", commandKey: String(reserve.command_key) })),
      ]);
      if (!admitted.admitted) throw new Error(`not admitted: ${JSON.stringify(admitted.guard)}`);
      const [hold] = await q(`SELECT state, release_reason FROM amphora_stock_holds`);
      const [reserveNow] = await q(`SELECT state FROM shipment_effects WHERE kind = 'amphora_reserve'`);
      const releases = await q(`SELECT id FROM shipment_effects WHERE kind = 'amphora_reserve_release'`);
      const posted = providers.count("amphora", "reserve");
      expect(hold.release_reason).toBe("settled");
      if (posted === 1) {
        // The reserve won: it was sent; the admission asked for its release.
        expect(sent).toMatchObject({ status: "confirmed" });
        expect(hold.state).not.toBe("released");
        expect(releases).toHaveLength(1);
        expect(admitted.releases).toEqual([releases[0].id]);
        outcomes.add("reserve-first");
      } else {
        // The admission won: nothing reached Amphora, the hold ended on the spot.
        expect(posted).toBe(0);
        expect(hold.state).toBe("released");
        expect(releases).toHaveLength(0);
        expect(["superseded", "refused"]).toContain(reserveNow.state);
        outcomes.add("admission-first");
      }
    }
    console.log("stock-hold race outcomes", [...outcomes]);
    // Both orders occurred, and the invariant held in each.
    expect([...outcomes].sort()).toEqual(["admission-first", "reserve-first"]);
  }, 120_000);
});
