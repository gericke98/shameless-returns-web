import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { processingSubmission } from "./support/lifecycleFixture";
import { transactionsOver } from "@/db/transactions";

// F4-2 T3, layer "races": the SELF tracking writers under real concurrent
// connections (PostgreSQL 16, local and throwaway — tests/support/pg16.ts).
//   1. the customer's submit, ops' confirm and ops' reject on ONE attempt;
//   2. a duplicate submit (two tabs, a retried POST);
//   3. a crash after the attempt's commit: recovery finds the approval and
//      the executor sends it exactly once, however many run it.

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

describe.skipIf(!pg16Available)("SELF tracking under two connections (PostgreSQL 16)", () => {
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

  const attempt = (verifiedBy: string | null) => ({
    carrier: "NACEX",
    number: "7280/13972666", // the locator (17track R4-9)
    carrierUrl: "https://nacex/7280",
    carrierOption: "NACEX",
    autoCheck: false,
    verifiedBy,
    why: verifiedBy ? null : "NACEX did not answer our check",
    orderNumber: "#900",
    email: "c@example.com",
    dashboardLink: "https://dash",
  });

  it("submit vs confirm vs reject on one attempt: one decision, and every open attempt is consistent with its effects", async () => {
    const { systemTarget } = await import("@/lib/server/identity");
    const st = await import("@/lib/selfTracking");
    for (let round = 0; round < 6; round++) {
      await env.reset();
      const { sub, shipmentId } = await processingSubmission(q, "900", "SELF");
      const first = (await st.submitTrackingAttempt(sub, attempt(null))) as any;
      expect(first.kind).toBe("submitted");

      const [confirm, reject, resubmit] = await Promise.all([
        st.confirmTrackingAttempt(systemTarget("900", "t"), first.attemptId, "ops-a"),
        st.rejectTrackingAttempt(systemTarget("900", "t"), first.attemptId, "ops-b"),
        st.submitTrackingAttempt(sub, attempt("carrier:nacex")),
      ]);
      // Exactly one decision on the attempt.
      expect([confirm.kind, reject.kind].filter((k) => k !== "refused")).toHaveLength(1);
      const [decided] = await q(`SELECT state FROM tracking_attempts WHERE id = $1`, [first.attemptId]);
      const effects = await q(`SELECT kind, command_key FROM shipment_effects WHERE shipment_id = $1 AND seq IS NULL ORDER BY kind, command_key`, [shipmentId]);
      if (confirm.kind === "confirmed") {
        expect(decided.state).toBe("verified");
        expect(resubmit).toEqual({ kind: "refused", reason: "already-submitted" });
        expect(effects).toEqual([{ kind: "amphora_approve", command_key: first.attemptId }]);
      } else {
        expect(decided.state).toBe("rejected");
        // The reject's email; the resubmit, if it ran after the reject, verified a new attempt with its approval.
        const approvals = effects.filter((e: any) => e.kind === "amphora_approve");
        expect(effects.filter((e: any) => e.kind === "notify")).toEqual([{ kind: "notify", command_key: `tracking-rejected:${first.attemptId}` }]);
        if (resubmit.kind === "verified") expect(approvals).toEqual([{ kind: "amphora_approve", command_key: resubmit.attemptId }]);
        else expect(approvals).toEqual([]);
      }
      // Never two open attempts on the shipment; one exactly when a decision or the resubmit left one.
      const open = await q(`SELECT count(*)::int AS n FROM tracking_attempts WHERE shipment_id = $1 AND state IN ('submitted', 'verified')`, [shipmentId]);
      expect(open[0].n).toBe(confirm.kind === "confirmed" || resubmit.kind === "verified" ? 1 : 0);
    }
  });

  it("a duplicate submit: one attempt, the other is already-submitted", async () => {
    const st = await import("@/lib/selfTracking");
    for (let round = 0; round < 6; round++) {
      await env.reset();
      const { sub, shipmentId } = await processingSubmission(q, "900", "SELF");
      const results = await Promise.all([st.submitTrackingAttempt(sub, attempt("carrier:nacex")), st.submitTrackingAttempt(sub, attempt("carrier:nacex"))]);
      expect(results.map((r) => r.kind).sort()).toEqual(["refused", "verified"]);
      expect(results.find((r) => r.kind === "refused")).toEqual({ kind: "refused", reason: "already-submitted" });
      expect(await q(`SELECT count(*)::int AS n FROM tracking_attempts WHERE shipment_id = $1`, [shipmentId])).toEqual([{ n: 1 }]);
      expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_approve'`, [shipmentId])).toEqual([{ n: 1 }]);
    }
  });

  it("a crash after the attempt's commit: recovery finds the approval, and the executor sends it exactly once", async () => {
    const { systemTarget } = await import("@/lib/server/identity");
    const st = await import("@/lib/selfTracking");
    const { unplannedEffectsToRecover } = await import("@/lib/lifecycle/recovery");
    const { dispatchEffect } = await import("@/lib/lifecycle/dispatch");
    const { sub, shipmentId } = await processingSubmission(q, "900", "SELF");
    const [sh] = await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [shipmentId]);
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 7' WHERE id = $1`, [sh.registration_id]);
    await q(`UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), generation = 0, request = '{}'::jsonb,
               dispatched_at = now(), outcome_at = now() WHERE shipment_id = $1 AND kind = 'amphora_create'`, [shipmentId]);
    // The submit commits; the process dies before it starts the executor.
    const out = (await st.submitTrackingAttempt(sub, attempt("carrier:nacex"))) as any;
    await q(`UPDATE shipment_effects SET created_at = now() - interval '5 minutes' WHERE id = $1`, [out.approveEffectId]);

    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).toEqual([out.approveEffectId]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // Amphora as it is: PENDING until the one approve lands, then pinned to our number.
    let approved = false;
    amphora.approve.mockImplementation(async () => {
      await gate;
      approved = true;
      return { id: "RET 7", internal_status: "APPROVED", carrier_number: "7280/13972666" };
    });
    amphora.byIds.mockImplementation(async () => [
      approved
        ? { id: "RET 7", internal_status: "APPROVED", carrier: "NACEX", carrier_number: "7280/13972666" }
        : { id: "RET 7", internal_status: "PENDING", carrier: null, carrier_number: null },
    ]);
    // Recovery and a late producer both run it.
    const runs = [1, 2, 3].map(() => dispatchEffect(systemTarget("900", "t"), { effectId: out.approveEffectId, orderId: "900" }));
    await new Promise((r) => setTimeout(r, 200));
    release();
    const results = await Promise.all(runs);
    expect(amphora.approve).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.status === "confirmed").length).toBeGreaterThanOrEqual(1);
    expect(await q(`SELECT state FROM shipment_effects WHERE id = $1`, [out.approveEffectId])).toEqual([{ state: "confirmed" }]);
  });
});
