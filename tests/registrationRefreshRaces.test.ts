import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { Budget } from "@/lib/budget";

// F4-3 §7 / R1, layer "races": refresh vs refresh on two real connections
// (PostgreSQL 16). Both read fact_version v, both fetch, then both write: the
// CAS on v lets exactly one land; the other is stale-observation and writes
// nothing — no milestone either. Stored facts never move to an older fetch.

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
// Each call answers its own status, and waits until BOTH reads have been made
// (both refreshes hold v) before either answers.
const amphora = vi.hoisted(() => ({ statuses: [] as string[], waiting: 0, release: null as null | (() => void) }));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => {
    const status = amphora.statuses.shift()!;
    amphora.waiting += 1;
    await new Promise<void>((resolve) => {
      if (amphora.waiting === 2) {
        amphora.release?.();
        resolve();
      } else amphora.release = resolve;
    });
    return ids.map((id) => ({ id, external_id: "x", items: [], internal_status: status }));
  },
}));

const q = async (sql: string, params: any[] = []) => (await env.pool.query(sql, params)).rows;
const ROUNDS = 10;

describe.skipIf(!pg16Available)("refresh vs refresh on PostgreSQL 16", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
  });

  it("both read v and fetch: exactly one write lands at v+1, the other is stale-observation, one milestone", async () => {
    const { refreshRegistration } = await import("@/lib/parcels/refresh");
    const job = { job: "race" } as any;
    for (let i = 0; i < ROUNDS; i += 1) {
      await env.reset();
      const s = await seedSubmission(env.pool as any, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
      await q(`UPDATE parcel_registrations SET locator = '1Z', carrier = 'UPS', status = 'APROVED' WHERE id = $1`, [s.registrationId]);
      amphora.statuses = ["TRAVELLING", "RECEIVED"];
      amphora.waiting = 0;
      amphora.release = null;

      const outcomes = await Promise.all([
        refreshRegistration(job, s.registrationId!, Budget.of(60_000)),
        refreshRegistration(job, s.registrationId!, Budget.of(60_000)),
      ]);
      const kinds = outcomes.map((o) => o.kind).sort();
      expect(kinds).toEqual(["refreshed", "stale-observation"]);
      const won = outcomes.find((o) => o.kind === "refreshed") as any;
      const [row] = await q(`SELECT status, fact_version FROM parcel_registrations WHERE id = $1`, [s.registrationId]);
      expect(row).toEqual({ status: won.record.internal_status, fact_version: 1 });
      const keys = (await q(`SELECT command_key FROM shipment_effects WHERE registration_id = $1`, [s.registrationId])).map((r: any) => r.command_key);
      expect(keys).toEqual([won.record.internal_status === "RECEIVED" ? "milestone:received" : "milestone:in_transit"]);
    }
  }, 120_000);
});
