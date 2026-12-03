import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { processingSubmission } from "./support/lifecycleFixture";
import { transactionsOver } from "@/db/transactions";

// 17track plan R4-2 … R4-8 on real PostgreSQL 16: the attempt writers that the
// automatic re-check adds or changes (submit with auto_check, the cron's
// confirmation, handoffs to ops), their arbitration with ops' confirm and
// reject under concurrent connections, and the cron end to end.

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/server/opsAlertOutbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/opsAlertOutbox")>()),
  enqueueOpsAlert: async () => true,
}));
const run = vi.hoisted(() => ({ dispatched: [] as string[], woken: [] as Array<{ submission: string; attempt: string }> }));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => {
    run.dispatched.push(effectId);
    return { runId: "r" };
  },
  wakeLifecycle: async (_job: unknown, submission: string, attempt: string) => {
    run.woken.push({ submission, attempt });
    return { woken: true, generation: 0 };
  },
}));

// 17track itself is never called: its answers are the captured ones (tests/fixtures/track17).
const t17 = vi.hoisted(() => ({ register: vi.fn(), trackInfo: vi.fn(), sent: [] as Array<{ path: string; items: any[] }> }));
vi.mock("@/lib/carrierLookup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/carrierLookup")>()),
  track17Register: async (items: any[]) => {
    t17.sent.push({ path: "register", items });
    return t17.register(items);
  },
  track17TrackInfo: async (items: any[]) => {
    t17.sent.push({ path: "gettrackinfo", items });
    return t17.trackInfo(items);
  },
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

const UPS_NUMBER = "1Z3EF3226828092006";

describe.skipIf(!pg16Available)("17track: attempt writers (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;
  const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((a: any) => a.dedupe_key);
  const row = async (id: string) =>
    (await q(`SELECT state, decided_by, auto_check, auto_until > now() + interval '71 hours' AS until_72h, carrier, carrier_option,
                     last_verdict, evidence IS NOT NULL AS has_evidence FROM tracking_attempts WHERE id = $1`, [id]))[0];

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
    run.dispatched.length = 0;
    run.woken.length = 0;
    t17.register.mockReset();
    t17.trackInfo.mockReset();
    t17.sent.length = 0;
  });

  const attempt = (o: { number?: string; autoCheck?: boolean; orderNumber?: string; verifiedBy?: string | null } = {}) => ({
    carrier: "UPS",
    carrierOption: "UPS",
    number: o.number ?? UPS_NUMBER,
    carrierUrl: `https://www.ups.com/track?tracknum=${o.number ?? UPS_NUMBER}`,
    verifiedBy: o.verifiedBy ?? null,
    autoCheck: o.autoCheck ?? true,
    why: "UPS did not answer our check",
    orderNumber: o.orderNumber ?? "#900",
    email: "c@example.com",
    dashboardLink: "https://dash",
  });
  const facts = (attemptId: string) => ({
    orderId: "900", submissionId: "s", attemptId, orderNumber: "#900", email: null,
    carrier: "UPS", number: UPS_NUMBER, carrierUrl: "u", dashboardLink: "d",
  });
  const auto = async (attemptId: string) => {
    const st = await import("@/lib/selfTracking");
    return { evidence: { number: UPS_NUMBER, carrier: 100002 }, inUse: st.inUseAlert(facts(attemptId)) };
  };

  describe("customer submit (R4-2)", () => {
    it("auto-checked: the cron's for 72 h, option stored, and NO to-confirm alert", async () => {
      const st = await import("@/lib/selfTracking");
      const { sub } = await processingSubmission(q, "900", "SELF");
      const out = (await st.submitTrackingAttempt(sub, { ...attempt(), carrier: "DHL", carrierOption: "DHL_PARCEL_ES" })) as any;
      expect(out).toEqual({ kind: "submitted", attemptId: out.attemptId, autoCheck: true });
      expect(await row(out.attemptId)).toMatchObject({ state: "submitted", auto_check: true, until_72h: true, carrier: "DHL", carrier_option: "DHL_PARCEL_ES" });
      expect(await alerts()).toEqual([]);
    });

    it("not auto-checked: today's path — ops' to-confirm alert at once", async () => {
      const st = await import("@/lib/selfTracking");
      const { sub } = await processingSubmission(q, "900", "SELF");
      const out = (await st.submitTrackingAttempt(sub, attempt({ autoCheck: false }))) as any;
      expect(out.autoCheck).toBe(false);
      expect(await row(out.attemptId)).toMatchObject({ state: "submitted", auto_check: false, until_72h: null });
      expect(await alerts()).toEqual([`self-tracking-to-confirm:${out.attemptId}`]);
    });

    it("a number another return holds is never the cron's: ops is told at once", async () => {
      const st = await import("@/lib/selfTracking");
      await st.submitTrackingAttempt((await processingSubmission(q, "901", "SELF")).sub, attempt({ verifiedBy: "carrier:track17", orderNumber: "#901" }));
      const { shipmentId, sub } = await processingSubmission(q, "900", "SELF");
      expect(await st.submitTrackingAttempt(sub, attempt())).toEqual({ kind: "refused", reason: "tracking-in-use" });
      const [held] = await q(`SELECT id, auto_check FROM tracking_attempts WHERE shipment_id = $1`, [shipmentId]);
      expect(held.auto_check).toBe(false);
      expect(await alerts()).toEqual([`self-tracking-to-confirm:${held.id}`, `tracking-in-use:${held.id}`]);
    });
  });

  describe("the cron's confirmation (R4-2, R4-3)", () => {
    it("verifies with the frozen evidence and its approval; a second one is not-pending", async () => {
      const { systemTarget } = await import("@/lib/server/identity");
      const st = await import("@/lib/selfTracking");
      const { sub, shipmentId } = await processingSubmission(q, "900", "SELF");
      const { attemptId } = (await st.submitTrackingAttempt(sub, attempt())) as any;
      const out = await st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "carrier:track17", await auto(attemptId));
      expect(out.kind).toBe("confirmed");
      expect(await row(attemptId)).toMatchObject({ state: "verified", decided_by: "carrier:track17", auto_check: false, last_verdict: "verified", has_evidence: true });
      expect(await q(`SELECT command_key FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_approve'`, [shipmentId])).toEqual([{ command_key: attemptId }]);
      expect(await st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "carrier:track17", await auto(attemptId))).toEqual({ kind: "refused", reason: "not-pending" });
    });

    it("never re-decides what ops took: after ops' reject, or on an attempt that is not the cron's, it is not-pending", async () => {
      const { systemTarget } = await import("@/lib/server/identity");
      const st = await import("@/lib/selfTracking");
      const a = await processingSubmission(q, "900", "SELF");
      const rejected = (await st.submitTrackingAttempt(a.sub, attempt())) as any;
      expect((await st.rejectTrackingAttempt(systemTarget("900", "t"), rejected.attemptId, "ops")).kind).toBe("rejected");
      expect(await row(rejected.attemptId)).toMatchObject({ state: "rejected", auto_check: false });
      expect(await st.confirmTrackingAttempt(systemTarget("900", "t"), rejected.attemptId, "carrier:track17", await auto(rejected.attemptId))).toEqual({ kind: "refused", reason: "not-pending" });
      // The customer's new attempt after the reject is untouched by a stale lookup of the old one.
      const fresh = (await st.submitTrackingAttempt(a.sub, attempt())) as any;
      expect(await row(fresh.attemptId)).toMatchObject({ state: "submitted", auto_check: true, last_verdict: null });

      const b = await processingSubmission(q, "901", "SELF");
      const manual = (await st.submitTrackingAttempt(b.sub, attempt({ autoCheck: false, number: "1Z999AA10123456784", orderNumber: "#901" }))) as any;
      expect(await st.confirmTrackingAttempt(systemTarget("901", "t"), manual.attemptId, "carrier:track17", await auto(manual.attemptId))).toEqual({ kind: "refused", reason: "not-pending" });
      expect(await row(manual.attemptId)).toMatchObject({ state: "submitted" });
    });

    it("a held number: not verified; ops' in one statement (auto_check off, in-use, alert)", async () => {
      const { systemTarget } = await import("@/lib/server/identity");
      const st = await import("@/lib/selfTracking");
      const { sub } = await processingSubmission(q, "900", "SELF");
      const { attemptId } = (await st.submitTrackingAttempt(sub, attempt())) as any;
      // Another return verifies the same number after this one was submitted.
      await st.submitTrackingAttempt((await processingSubmission(q, "901", "SELF")).sub, attempt({ verifiedBy: "carrier:track17", orderNumber: "#901" }));
      expect(await st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "carrier:track17", await auto(attemptId))).toEqual({ kind: "refused", reason: "tracking-in-use" });
      expect(await row(attemptId)).toMatchObject({ state: "submitted", auto_check: false, last_verdict: "in-use" });
      expect(await alerts()).toEqual([`tracking-in-use:${attemptId}`]);
    });

    it("cron confirm vs ops' confirm vs ops' reject on one attempt: one decision, at most one approval", async () => {
      const { systemTarget } = await import("@/lib/server/identity");
      const st = await import("@/lib/selfTracking");
      const winners = new Set<string>();
      for (let round = 0; round < 8; round++) {
        await env.reset();
        const { sub, shipmentId } = await processingSubmission(q, "900", "SELF");
        const { attemptId } = (await st.submitTrackingAttempt(sub, attempt())) as any;
        const [cron, confirm, reject] = await Promise.all([
          st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "carrier:track17", await auto(attemptId)),
          st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "ops-a"),
          st.rejectTrackingAttempt(systemTarget("900", "t"), attemptId, "ops-b"),
        ]);
        const decided = [cron, confirm, reject].filter((o) => o.kind !== "refused");
        expect(decided).toHaveLength(1);
        const r = await row(attemptId);
        winners.add(r.decided_by);
        expect(r.auto_check).toBe(false);
        const approvals = await q(`SELECT command_key FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_approve'`, [shipmentId]);
        expect(approvals).toEqual(r.state === "verified" ? [{ command_key: attemptId }] : []);
        expect(r.has_evidence).toBe(r.decided_by === "carrier:track17");
      }
      // Each writer can win (both winners of the cron/ops arbitration observed).
      expect(winners.size).toBeGreaterThan(1);
    });
  });

  describe("handoff to ops (R4-4, R4-5, R4-8)", () => {
    it("only while the cron owns the attempt; once, however many times it is asked", async () => {
      const { systemTarget } = await import("@/lib/server/identity");
      const st = await import("@/lib/selfTracking");
      const { sub } = await processingSubmission(q, "900", "SELF");
      const { attemptId } = (await st.submitTrackingAttempt(sub, attempt())) as any;
      const alert = st.toConfirmAlert(facts(attemptId), "17track is not configured");
      const results = await Promise.all([1, 2, 3].map(() => st.handOffAttempt(systemTarget("900", "t"), attemptId, "disabled", alert)));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await row(attemptId)).toMatchObject({ state: "submitted", auto_check: false, last_verdict: "disabled" });
      expect(await alerts()).toEqual([`self-tracking-to-confirm:${attemptId}`]);
      // No longer the cron's: no stamp, no registration, no automatic confirmation.
      expect(await st.stampAttemptCheck(systemTarget("900", "t"), attemptId, "unreadable")).toBe(false);
      expect(await st.markAttemptRegistered(systemTarget("900", "t"), attemptId)).toBe(false);
    });
  });

  describe("registration (R4-4)", () => {
    const owned = async (orderId: string, o: { option?: string; number?: string } = {}) => {
      const st = await import("@/lib/selfTracking");
      const { sub } = await processingSubmission(q, orderId, "SELF");
      const number = o.number ?? UPS_NUMBER;
      const out = (await st.submitTrackingAttempt(sub, { ...attempt({ number, orderNumber: `#${orderId}` }), carrierOption: o.option ?? "UPS" })) as any;
      const { ownedAttempts } = await import("@/lib/track17Check");
      const { sql } = await import("drizzle-orm");
      const [a] = await ownedAttempts(sql`t.id = ${out.attemptId}`, sql`t.id`, 1, "https://dash");
      return a;
    };
    const register = async (attempts: any[]) => {
      const { registerAttempts } = await import("@/lib/track17Check");
      const { systemTarget } = await import("@/lib/server/identity");
      const { Budget } = await import("@/lib/budget");
      return registerAttempts(attempts, (id) => systemTarget(id, "t"), Budget.of(60_000));
    };

    it("one request with each option's key (GLS Spain with the warehouse postcode); registered → registered_at", async () => {
      const ups = await owned("900");
      const gls = await owned("901", { option: "GLS_ES", number: "610003228800080017" });
      t17.register.mockResolvedValue({ kind: "answered", outcomes: [{ registered: true }, { registered: true }] });
      const report = await register([ups, gls]);
      expect(t17.sent).toEqual([
        { path: "register", items: [{ number: UPS_NUMBER, key: 100002 }, { number: "610003228800080017", key: 100189, postcode: "28110" }] },
      ]);
      expect(report).toEqual({ registered: [ups.attemptId, gls.attemptId], failed: [], deferred: null });
      expect(await q(`SELECT count(*)::int AS n FROM tracking_attempts WHERE registered_at IS NOT NULL AND auto_check`)).toEqual([{ n: 2 }]);
      expect(await alerts()).toEqual([]);
    });

    it.each([
      ["a refusal (postcode required)", { kind: "answered", outcomes: [{ registered: false, failure: "postcode-required" }] }, "postcode-required"],
      ["any other provider code (quota included: its code is kept as data)", { kind: "answered", outcomes: [{ registered: false, failure: "code:-18019999" }] }, "code:-18019999"],
      ["a timeout", { kind: "failed", failure: "timeout" }, "timeout"],
      ["401", { kind: "failed", failure: "http-401" }, "http-401"],
      ["a body we do not recognise", { kind: "failed", failure: "malformed" }, "malformed"],
    ])("%s → ops' (auto_check off, register-failed:<class>, to-confirm alert)", async (_l, answer, failure) => {
      const a = await owned("900");
      t17.register.mockResolvedValue(answer);
      expect((await register([a])).failed).toEqual([{ attempt: a.attemptId, failure }]);
      expect(await row(a.attemptId)).toMatchObject({ state: "submitted", auto_check: false, last_verdict: `register-failed:${failure}` });
      expect(await alerts()).toEqual([`self-tracking-to-confirm:${a.attemptId}`]);
    });

    it.each(["rate-limited", "disabled"] as const)("%s decides nothing: still the cron's, unregistered, no alert", async (kind) => {
      const a = await owned("900");
      t17.register.mockResolvedValue({ kind });
      expect(await register([a])).toEqual({ registered: [], failed: [], deferred: kind });
      expect(await q(`SELECT auto_check, registered_at FROM tracking_attempts WHERE id = $1`, [a.attemptId])).toEqual([{ auto_check: true, registered_at: null }]);
      expect(await alerts()).toEqual([]);
    });

    it("an attempt whose stored option has no proven key is ops', without asking 17track", async () => {
      const a = await owned("900", { option: "DHL" });
      expect((await register([a])).failed).toEqual([{ attempt: a.attemptId, failure: "no-proven-key" }]);
      expect(t17.sent).toEqual([]);
    });
  });
});
