import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { processingSubmission } from "./support/lifecycleFixture";
import { transactionsOver } from "@/db/transactions";
import { acceptTrackingNumber } from "@/lib/trackingNumber";

// F4-3 T8 (§8, Q6), layer "races" on real concurrent connections
// (PostgreSQL 16): Amphora's override supersedes a verified SELF attempt, and
// the old number's claim survives it.
//   1. override A → B while another return presents A, then again after the
//      override committed: A is refused `tracking-in-use` every time;
//   2. the override and another return claiming B at the same moment: the
//      claim index lets exactly one hold B; the loser writes nothing half.

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/server/opsAlertOutbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/opsAlertOutbox")>()),
  enqueueOpsAlert: async () => true,
}));
const amphora = vi.hoisted(() => ({ approve: vi.fn(), byIds: vi.fn() }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  approveAmphoraReturn: amphora.approve,
  getAmphoraReturnsByIds: amphora.byIds,
}));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async () => ({ runId: "r" }),
}));

const target: { db: any; transact: (s: any) => Promise<any>; readQuery: (s: any) => Promise<any> } = {
  db: null,
  transact: async () => [],
  readQuery: async () => ({ rows: [] }),
};
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({
  get default() {
    return target.db;
  },
  transact: (s: any) => target.transact(s),
  readQuery: (s: any) => target.readQuery(s),
}))()));

describe.skipIf(!pg16Available)("SELF supersession under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

  beforeAll(async () => {
    env = await startPg16();
    target.db = new Proxy(env.db, {
      get: (db, key) =>
        key === "execute" ? async (statement: any) => ({ rows: (await target.transact([statement]))[0] ?? [] }) : Reflect.get(db, key),
    });
    target.readQuery = (s) => env.readQuery(s);
    target.transact = transactionsOver(async (statements, mode) => {
      const client = await env.pool.connect();
      try {
        await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED${mode.readOnly ? " READ ONLY" : ""}`);
        const out: any[][] = [];
        for (const s of statements) out.push((await client.query(s.sql, s.params as any[])).rows);
        await client.query("COMMIT");
        return out;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }).transact;
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
    amphora.approve.mockReset();
    amphora.byIds.mockReset();
  });

  const attempt = (number: string, orderNumber: string) => ({
    carrier: "NACEX",
    number,
    carrierUrl: `https://nacex/${number}`,
    carrierOption: "NACEX",
    autoCheck: false,
    verifiedBy: "carrier:nacex",
    why: null,
    orderNumber,
    email: "c@example.com",
    dashboardLink: "https://dash",
  });
  const amphoraSays = (number: string) =>
    amphora.byIds.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({ id, external_id: "x", items: [], internal_status: "APROVED", carrier: "NACEX", carrier_number: number }))
    );

  /** Order 900's SELF parcel with attempt A verified, its Amphora record stored. */
  async function verifiedSelf(number: string) {
    const st = await import("@/lib/selfTracking");
    const { sub, shipmentId } = await processingSubmission(q, "900", "SELF");
    const [sh] = await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [shipmentId]);
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 7' WHERE id = $1`, [sh.registration_id]);
    const out = (await st.submitTrackingAttempt(sub, attempt(number, "#900"))) as any;
    expect(out.kind).toBe("verified");
    return { registrationId: String(sh.registration_id), shipmentId, attemptId: String(out.attemptId) };
  }
  const claims = async (number: string) =>
    (await q(`SELECT state, source FROM tracking_attempts WHERE carrier = 'NACEX' AND number_key = upper($1)
                AND state IN ('verified', 'superseded') AND number_released_at IS NULL ORDER BY source`, [number]));

  it("Amphora overrides A → B, then another return presents A: refused tracking-in-use (A stays claimed)", async () => {
    const { refreshRegistration } = await import("@/lib/parcels/refresh");
    const { Budget } = await import("@/lib/budget");
    const st = await import("@/lib/selfTracking");
    const job = { job: "race" } as any;
    for (let round = 0; round < 6; round++) {
      await env.reset();
      const a = await verifiedSelf("A111");
      amphoraSays("B222");
      const other = (await processingSubmission(q, "901", "SELF")).sub;

      // The override and the other return's submit of A, concurrently.
      const [refreshed, presented] = await Promise.all([
        refreshRegistration(job, a.registrationId, Budget.of(60_000)),
        st.submitTrackingAttempt(other, attempt("A111", "#901")),
      ]);
      expect(refreshed.kind).toBe("refreshed");
      expect(presented).toEqual({ kind: "refused", reason: "tracking-in-use" });
      expect(await q(`SELECT state FROM tracking_attempts WHERE id = $1`, [a.attemptId])).toEqual([{ state: "superseded" }]);

      // And after the override committed: A is still refused.
      const again = await st.submitTrackingAttempt(other, attempt("A111", "#901"));
      expect(again).toEqual({ kind: "refused", reason: "already-submitted" }); // its first (held) attempt waits for ops
      const third = (await processingSubmission(q, "902", "SELF")).sub;
      // 17track R4-7: another spelling of A is A (the handler canonicalises it).
      expect(await st.submitTrackingAttempt(third, attempt(acceptTrackingNumber("a 111")!, "#902"))).toEqual({ kind: "refused", reason: "tracking-in-use" });
      expect(await claims("A111")).toEqual([{ state: "superseded", source: "portal" }]);
      expect(await claims("B222")).toEqual([{ state: "verified", source: "amphora_override" }]);
    }
  });

  it("the override and another return claiming B at the same time: B is claimed exactly once, nothing half-written", async () => {
    const { refreshRegistration } = await import("@/lib/parcels/refresh");
    const { Budget } = await import("@/lib/budget");
    const st = await import("@/lib/selfTracking");
    const job = { job: "race" } as any;
    for (let round = 0; round < 8; round++) {
      await env.reset();
      const a = await verifiedSelf("A111");
      amphoraSays("B222");
      const other = (await processingSubmission(q, "901", "SELF")).sub;

      const [refreshed, presented] = await Promise.all([
        refreshRegistration(job, a.registrationId, Budget.of(60_000)),
        st.submitTrackingAttempt(other, attempt("B222", "#901")),
      ]);
      const bClaims = await claims("B222");
      expect(bClaims).toHaveLength(1);
      // A keeps its claim whatever happened to the override.
      expect(await claims("A111")).toHaveLength(1);
      const [old] = await q(`SELECT state, superseded_by FROM tracking_attempts WHERE id = $1`, [a.attemptId]);
      if (bClaims[0].source === "portal") {
        // The other return won B. The override either saw it held (a submitted override for ops) or lost the index
        // race and wrote nothing.
        expect(presented.kind).toBe("verified");
        if (refreshed.kind === "number-claim-lost") {
          expect(old).toEqual({ state: "verified", superseded_by: null });
          expect(await q(`SELECT fact_version FROM parcel_registrations WHERE id = $1`, [a.registrationId])).toEqual([{ fact_version: 0 }]);
        } else {
          expect(refreshed.kind).toBe("refreshed");
          expect((refreshed as any).superseded).toMatchObject({ byState: "submitted" });
          expect(old.state).toBe("superseded");
        }
      } else {
        expect(refreshed.kind).toBe("refreshed");
        expect(presented).toEqual({ kind: "refused", reason: "tracking-in-use" });
        expect(old.state).toBe("superseded");
      }
    }
  });

  it("the override waits on another return's uncommitted claim of B, which then commits: number-claim-lost, nothing written", async () => {
    const { refreshRegistration } = await import("@/lib/parcels/refresh");
    const { Budget } = await import("@/lib/budget");
    const a = await verifiedSelf("A111");
    amphoraSays("B222");
    const { shipmentId: otherShipment } = await processingSubmission(q, "901", "SELF");

    // Another transaction holds B in the claim index, not yet committed.
    const holder = await env.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, source, state, decided_by, decided_at)
         VALUES ($1, 'B222', 'NACEX', 'https://nacex/B222', 'portal', 'verified', 'carrier:nacex', now())`,
        [otherShipment]
      );
      const pending = refreshRegistration({ job: "race" } as any, a.registrationId, Budget.of(60_000));
      await new Promise((r) => setTimeout(r, 300)); // the override is now blocked on the index entry
      await holder.query("COMMIT");
      expect(await pending).toEqual({ kind: "number-claim-lost", registrationId: a.registrationId, orderId: "900" });
    } finally {
      holder.release();
    }
    expect(await q(`SELECT state, superseded_by FROM tracking_attempts WHERE id = $1`, [a.attemptId])).toEqual([
      { state: "verified", superseded_by: null },
    ]);
    expect(await q(`SELECT fact_version, locator FROM parcel_registrations WHERE id = $1`, [a.registrationId])).toEqual([
      { fact_version: 0, locator: null },
    ]);
    expect(await claims("B222")).toEqual([{ state: "verified", source: "portal" }]);
  });
});
