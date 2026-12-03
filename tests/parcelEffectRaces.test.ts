import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { Budget } from "@/lib/budget";

// F4-3 T7b, layer "races", on two real connections (PostgreSQL 16):
//  1. a registration-owned effect, claim vs claim: two executors of ONE
//     parcel email → exactly one send;
//  2. a milestone, Correos vs Amphora: tracking-sync and the Amphora refresh
//     record `milestone:in_transit` for the same parcel at once → exactly one
//     effect (UNIQUE (registration_id, command_key)), inserted by exactly one.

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
process.env.POSTMARK_SERVER_TOKEN = "pm-token";
process.env.NEXT_PUBLIC_APP_URL = "https://returns.example";
const sent = vi.hoisted(() => ({ calls: [] as any[] }));
vi.mock("@/lib/server/postmark", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/postmark")>()),
  sendPostmark: async (m: any) => {
    sent.calls.push(m);
    await new Promise((r) => setTimeout(r, 20));
    return { kind: "accepted", messageId: `pm-${sent.calls.length}` };
  },
}));
vi.mock("@/lib/server/opsAlertOutbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/opsAlertOutbox")>()),
  enqueueOpsAlert: async () => true,
}));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => ids.map((id) => ({ id, external_id: "x", items: [], internal_status: "TRAVELLING" })),
}));

const q = async (sql: string, params: any[] = []) => (await env.pool.query(sql, params)).rows;
const ROUNDS = 10;

async function liveParcel() {
  const s = await seedSubmission(env.pool as any, { lines: [line(1)], parcel: { received: "none", method: "CORREOS" } });
  await q(
    `UPDATE parcel_registrations SET locator = 'PQ1', carrier = 'Correos', amphora_return_id = 'RET 1', status = 'APROVED' WHERE id = $1`,
    [s.registrationId]
  );
  return { orderId: String(s.orderId), registrationId: String(s.registrationId) };
}

describe.skipIf(!pg16Available)("parcel email races on PostgreSQL 16", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
    sent.calls.length = 0;
  });

  it("claim vs claim on one parcel email: exactly one send", async () => {
    const { dispatchEffect } = await import("@/lib/lifecycle/dispatch");
    const { systemTarget } = await import("@/lib/server/identity");
    for (let i = 0; i < ROUNDS; i += 1) {
      await env.reset();
      sent.calls.length = 0;
      const { orderId, registrationId } = await liveParcel();
      const [e] = await q(
        `INSERT INTO shipment_effects (registration_id, order_id, kind, command_key) VALUES ($1, $2, 'notify', 'milestone:in_transit') RETURNING id`,
        [registrationId, orderId]
      );
      const job = systemTarget(orderId, "race");
      const results = await Promise.allSettled([
        dispatchEffect(job, { effectId: String(e.id), orderId }),
        dispatchEffect(job, { effectId: String(e.id), orderId }),
      ]);
      expect(sent.calls).toHaveLength(1);
      const [row] = await q(`SELECT state FROM shipment_effects WHERE id = $1`, [e.id]);
      expect(row.state).toBe("confirmed");
      expect(results.filter((r) => r.status === "fulfilled" && (r.value as any).status === "confirmed").length).toBeGreaterThanOrEqual(1);
    }
  }, 120_000);

  it("Correos vs Amphora reach in_transit at once: one effect, inserted by one of them", async () => {
    const { recordCorreosMilestone } = await import("@/lib/parcels/correosTracking");
    const { refreshRegistration } = await import("@/lib/parcels/refresh");
    const { systemTarget } = await import("@/lib/server/identity");
    for (let i = 0; i < ROUNDS; i += 1) {
      await env.reset();
      const { orderId, registrationId } = await liveParcel();
      const [correos, amphora] = await Promise.all([
        recordCorreosMilestone(systemTarget(orderId, "race"), { registrationId, orderId, locator: "PQ1", carrier: "Correos" }, "in_transit"),
        refreshRegistration({ job: "race" } as any, registrationId, Budget.of(60_000)),
      ]);
      const rows = await q(`SELECT id FROM shipment_effects WHERE registration_id = $1 AND command_key = 'milestone:in_transit'`, [registrationId]);
      expect(rows).toHaveLength(1);
      const byCorreos = correos.kind === "inserted" ? 1 : 0;
      const byAmphora = amphora.kind === "refreshed" ? amphora.effects.length : 0;
      expect(byCorreos + byAmphora).toBe(1);
    }
  }, 120_000);
});
