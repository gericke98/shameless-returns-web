import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { processingSubmission } from "./support/lifecycleFixture";
import { transactionsOver } from "@/db/transactions";
import { readFileSync } from "node:fs";
import { track17Item, track17Verdict } from "@/lib/trackingVerification";

/** 17track's answer to gettrackinfo, computed by the real pure half over a capture. */
const capture = (name: string) => async (items: Array<{ number: string; key: number }>) => {
  const { response } = JSON.parse(readFileSync(`tests/fixtures/track17/${name}.json`, "utf8"));
  return {
    kind: "answered",
    results: items.map((i) => {
      const item = track17Item(response, i.number, i.key);
      return { verdict: track17Verdict(item, i.number, i.key), item };
    }),
  };
};

// 17track plan R4-2 … R4-8 on real PostgreSQL 16: the attempt writers that the
// automatic re-check adds or changes (submit with auto_check, the cron's
// confirmation, handoffs to ops), their arbitration with ops' confirm and
// reject under concurrent connections, and the cron end to end.

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const enqueued = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/server/opsAlertOutbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/opsAlertOutbox")>()),
  enqueueOpsAlert: async (alert: { dedupeKey: string }) => {
    enqueued.push(alert.dedupeKey);
    return true;
  },
}));
const run = vi.hoisted(() => ({ dispatched: [] as string[], woken: [] as Array<{ submission: string; attempt: string }>, fail: false }));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => {
    if (run.fail) throw new Error("world unreachable");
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
    run.fail = false;
    enqueued.length = 0;
    delete process.env.TRACK17_TOKEN;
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
    const { unverifiedAlert } = await import("@/lib/track17Check");
    const owned = { ...facts(attemptId), carrierOption: "UPS", registeredAt: null, autoUntil: null, lastVerdict: null };
    return { evidence: { number: UPS_NUMBER, carrier: 100002 }, inUse: st.inUseAlert(facts(attemptId)), expired: unverifiedAlert(owned) };
  };

  describe("customer submit (R4-2)", () => {
    it("auto-checked: the cron's for 72 h, option stored, and NO to-confirm alert", async () => {
      const st = await import("@/lib/selfTracking");
      const { sub } = await processingSubmission(q, "900", "SELF");
      const out = (await st.submitTrackingAttempt(sub, { ...attempt(), carrier: "DHL", carrierOption: "DHL_PARCEL_ES" })) as any;
      expect(out).toEqual({ kind: "submitted", attemptId: out.attemptId, autoCheck: true });
      expect(await row(out.attemptId)).toMatchObject({ state: "submitted", auto_check: true, until_72h: true, carrier: "DHL", carrier_option: "DHL_PARCEL_ES" });
      expect(await alerts()).toEqual([]);
      // The dashboard row says the cron still has it, until its deadline; once handed to ops, it does not.
      const [listed] = await st.selfTrackingToConfirm();
      const [{ auto_until }] = await q(`SELECT auto_until FROM tracking_attempts WHERE id = $1`, [out.attemptId]);
      expect(listed).toMatchObject({ attemptId: out.attemptId, autoUntil: new Date(auto_until).toISOString() });
      const { systemTarget } = await import("@/lib/server/identity");
      await st.handOffAttempt(systemTarget("900", "t"), out.attemptId, "expired", st.toConfirmAlert({ ...attempt(), orderId: "900", submissionId: sub.id, attemptId: out.attemptId } as any, "x"), false);
      expect((await st.selfTrackingToConfirm())[0]).toMatchObject({ attemptId: out.attemptId, autoUntil: null });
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

    it("R4-10: past its deadline the cron never verifies — ops' in the same statement (expired, unverified alert), no approval", async () => {
      const { systemTarget } = await import("@/lib/server/identity");
      const st = await import("@/lib/selfTracking");
      const { sub, shipmentId } = await processingSubmission(q, "900", "SELF");
      const { attemptId } = (await st.submitTrackingAttempt(sub, attempt())) as any;
      await q(`UPDATE tracking_attempts SET auto_until = now() - interval '1 second' WHERE id = $1`, [attemptId]);
      expect(await st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "carrier:track17", await auto(attemptId))).toEqual({ kind: "refused", reason: "expired" });
      expect(await row(attemptId)).toMatchObject({ state: "submitted", decided_by: null, auto_check: false, last_verdict: "expired", has_evidence: false });
      expect(await q(`SELECT id FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_approve'`, [shipmentId])).toEqual([]);
      expect(await alerts()).toEqual([`self-tracking-unverified:${attemptId}`]);
      // A second automatic confirmation finds it ops': nothing more is written.
      expect(await st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "carrier:track17", await auto(attemptId))).toEqual({ kind: "refused", reason: "not-pending" });
      expect(await alerts()).toEqual([`self-tracking-unverified:${attemptId}`]);
      // Ops is not bound by the cron's deadline.
      expect((await st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "ops")).kind).toBe("confirmed");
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
      expect(winners.size).toBeGreaterThan(0);
    });

    it.each([
      ["the cron first", "carrier:track17"],
      ["ops' confirm first", "ops-a"],
      ["ops' reject first", "ops-b"],
    ])("each writer can win, deterministically: %s → the others are not-pending", async (_l, first) => {
      // Who wins a concurrent race is the scheduler's choice; that EACH can win
      // is pinned here by ordering the calls, not by hoping for an interleaving.
      const { systemTarget } = await import("@/lib/server/identity");
      const st = await import("@/lib/selfTracking");
      const { sub } = await processingSubmission(q, "900", "SELF");
      const { attemptId } = (await st.submitTrackingAttempt(sub, attempt())) as any;
      const call = {
        "carrier:track17": async () => st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "carrier:track17", await auto(attemptId)),
        "ops-a": () => st.confirmTrackingAttempt(systemTarget("900", "t"), attemptId, "ops-a"),
        "ops-b": () => st.rejectTrackingAttempt(systemTarget("900", "t"), attemptId, "ops-b"),
      } as Record<string, () => Promise<any>>;
      expect((await call[first]()).kind).not.toBe("refused");
      for (const other of Object.keys(call).filter((k) => k !== first)) {
        expect(await call[other]()).toEqual({ kind: "refused", reason: "not-pending" });
      }
      expect((await row(attemptId)).decided_by).toBe(first);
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

  describe("the cron (R4-5, R4-8)", () => {
    const cron = async () => {
      const { runTrack17Check } = await import("@/lib/track17Check");
      const { systemTarget } = await import("@/lib/server/identity");
      const { Budget } = await import("@/lib/budget");
      return runTrack17Check((id) => systemTarget(id, "tracking-verify"), Budget.of(60_000), { sleep: async () => {} });
    };
    /** An attempt the cron owns; registered unless told otherwise. */
    const owned = async (orderId: string, o: { number?: string; option?: string; registered?: boolean } = {}) => {
      const st = await import("@/lib/selfTracking");
      const { sub, shipmentId } = await processingSubmission(q, orderId, "SELF");
      const number = o.number ?? UPS_NUMBER;
      const out = (await st.submitTrackingAttempt(sub, { ...attempt({ number, orderNumber: `#${orderId}` }), carrierOption: o.option ?? "UPS" })) as any;
      if (o.registered !== false) await q(`UPDATE tracking_attempts SET registered_at = now() WHERE id = $1`, [out.attemptId]);
      return { attemptId: String(out.attemptId), shipmentId, submissionId: sub.id };
    };

    it("verified at the carrier: decided by carrier:track17 with its evidence, approval dispatched, run woken", async () => {
      process.env.TRACK17_TOKEN = "t";
      const a = await owned("900");
      t17.trackInfo.mockImplementation(capture("ups_real_1Z3EF3226828092006__gettrackinfo"));
      const report = await cron();
      expect(report.verified).toEqual([a.attemptId]);
      expect(t17.sent).toEqual([{ path: "gettrackinfo", items: [{ number: UPS_NUMBER, key: 100002 }] }]);
      expect(await row(a.attemptId)).toMatchObject({ state: "verified", decided_by: "carrier:track17", auto_check: false, has_evidence: true });
      const [eff] = await q(`SELECT id FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_approve' AND command_key = $2`, [a.shipmentId, a.attemptId]);
      expect(run.dispatched).toEqual([eff.id]);
      expect(run.woken).toEqual([{ submission: a.submissionId, attempt: a.attemptId }]);
      expect(await alerts()).toEqual([]);
      // A duplicate delivery decides nothing again.
      t17.sent.length = 0;
      expect((await cron()).verified).toEqual([]);
      expect(t17.sent).toEqual([]);
    });

    it("a crash after the cron's commit: the approval is recovery's (unplanned effect), nothing is lost", async () => {
      process.env.TRACK17_TOKEN = "t";
      const a = await owned("900");
      t17.trackInfo.mockImplementation(capture("ups_real_1Z3EF3226828092006__gettrackinfo"));
      run.fail = true;
      expect((await cron()).verified).toEqual([a.attemptId]);
      const [sh] = await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [a.shipmentId]);
      await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 7' WHERE id = $1`, [sh.registration_id]);
      await q(`UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), generation = 0, request = '{}'::jsonb,
                 dispatched_at = now(), outcome_at = now() WHERE shipment_id = $1 AND kind = 'amphora_create'`, [a.shipmentId]);
      await q(`UPDATE shipment_effects SET created_at = now() - interval '5 minutes' WHERE shipment_id = $1 AND kind = 'amphora_approve'`, [a.shipmentId]);
      const { unplannedEffectsToRecover } = await import("@/lib/lifecycle/recovery");
      expect((await unplannedEffectsToRecover(50)).map((e) => e.commandKey)).toEqual([a.attemptId]);
    });

    it("unreadable (order number, wrong key, no events yet): stamped, still the cron's, no alert; oldest-checked first", async () => {
      process.env.TRACK17_TOKEN = "t";
      const first = await owned("900", { number: "311595" });
      const second = await owned("901", { number: "313127" });
      await q(`UPDATE tracking_attempts SET last_check_at = now() - interval '1 hour' WHERE id = $1`, [first.attemptId]);
      t17.trackInfo.mockImplementation(capture("ctt_ordernumber_311595__gettrackinfo"));
      const report = await cron();
      // never-checked before checked
      expect(t17.sent[0].items.map((i: any) => i.number)).toEqual(["313127", "311595"]);
      expect(report.unreadable.sort()).toEqual([first.attemptId, second.attemptId].sort());
      expect(await row(first.attemptId)).toMatchObject({ state: "submitted", auto_check: true, last_verdict: "unreadable" });
      expect(await alerts()).toEqual([]);
    });

    it("unknown at the carrier: ops' — never rejected by the cron", async () => {
      process.env.TRACK17_TOKEN = "t";
      const a = await owned("900");
      t17.trackInfo.mockImplementation(async (items: any[]) => ({
        kind: "answered",
        results: items.map(() => ({ verdict: "unknown", item: null })),
      }));
      expect((await cron()).unknown).toEqual([a.attemptId]);
      expect(await row(a.attemptId)).toMatchObject({ state: "submitted", auto_check: false, last_verdict: "unknown" });
      expect(await alerts()).toEqual([`self-tracking-to-confirm:${a.attemptId}`]);
    });

    it("HTTP 429 ends the lookup: nothing written", async () => {
      process.env.TRACK17_TOKEN = "t";
      const a = await owned("900");
      t17.trackInfo.mockResolvedValue({ kind: "rate-limited" });
      expect((await cron()).rateLimited).toBe(true);
      expect(await q(`SELECT auto_check, last_check_at FROM tracking_attempts WHERE id = $1`, [a.attemptId])).toEqual([{ auto_check: true, last_check_at: null }]);
    });

    it("a crash between the submit commit and registration: the cron registers it, then looks it up", async () => {
      process.env.TRACK17_TOKEN = "t";
      const a = await owned("900", { option: "GLS_ES", number: "610003228800080017", registered: false });
      t17.register.mockResolvedValue({ kind: "answered", outcomes: [{ registered: true }] });
      t17.trackInfo.mockImplementation(capture("gls_spain_real_610003228800080017__gettrackinfo"));
      const report = await cron();
      expect(t17.sent.map((c) => c.path)).toEqual(["register", "gettrackinfo"]);
      expect(t17.sent[0].items).toEqual([{ number: "610003228800080017", key: 100189, postcode: "28110" }]);
      expect(report.registration?.registered).toEqual([a.attemptId]);
      expect(report.verified).toEqual([a.attemptId]);
    });

    it("expiry runs first and is not bounded by the lookup page: with 41 newer attempts, the overdue one still expires — once", async () => {
      process.env.TRACK17_TOKEN = "t";
      const overdue = await owned("900", { number: "1Z0000000000000000" });
      await q(`UPDATE tracking_attempts SET auto_until = now() - interval '1 minute', submitted_at = now() - interval '73 hours' WHERE id = $1`, [overdue.attemptId]);
      for (let i = 0; i < 41; i++) await owned(String(1000 + i), { number: `1Z00000000000001${String(i).padStart(2, "0")}`, registered: false });
      t17.register.mockImplementation(async (items: any[]) => ({ kind: "answered", outcomes: items.map(() => ({ registered: true })) }));
      t17.trackInfo.mockImplementation(async (items: any[]) => ({ kind: "answered", results: items.map(() => ({ verdict: "unreadable", item: null })) }));
      const [one, two] = [await cron(), await cron()];
      expect(one.expired).toEqual([overdue.attemptId]);
      expect(two.expired).toEqual([]);
      expect(await row(overdue.attemptId)).toMatchObject({ state: "submitted", auto_check: false, last_verdict: "expired" });
      expect((await alerts()).filter((k) => k.startsWith("self-tracking-unverified:"))).toEqual([`self-tracking-unverified:${overdue.attemptId}`]);
      // The register page is 40: the 41st is registered by the next run.
      expect(t17.sent.filter((c) => c.path === "register").map((c) => c.items.length)).toEqual([40, 1]);
    });

    it("R4-10 (Codex 9840589 reproduction 1): 201 overdue attempts with valid evidence — 201 handoffs, 0 verifications, 0 approvals, nothing asked", async () => {
      process.env.TRACK17_TOKEN = "t";
      const seeded: string[] = [];
      for (let i = 0; i < 201; i++) {
        seeded.push((await owned(String(2000 + i), { number: `1Z00000000000002${String(i).padStart(3, "0")}` })).attemptId);
      }
      await q(`UPDATE tracking_attempts SET auto_until = now() - interval '1 day', submitted_at = now() - interval '4 days'`);
      t17.trackInfo.mockImplementation(capture("ups_real_1Z3EF3226828092006__gettrackinfo"));
      const [one, two] = [await cron(), await cron()];
      // One run drains every page (200, then 1) within its budget.
      expect(one.expired.sort()).toEqual([...seeded].sort());
      expect(one).toMatchObject({ verified: [], expiryBacklog: 0, budgetExhausted: false });
      expect(two).toMatchObject({ expired: [], verified: [], expiryBacklog: 0 });
      expect(t17.sent.filter((c) => c.path === "gettrackinfo")).toEqual([]);
      expect(run.dispatched).toEqual([]);
      expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE kind = 'amphora_approve'`)).toEqual([{ n: 0 }]);
      expect(await q(`SELECT state, auto_check, last_verdict, count(*)::int AS n FROM tracking_attempts GROUP BY 1, 2, 3`)).toEqual([
        { state: "submitted", auto_check: false, last_verdict: "expired", n: 201 },
      ]);
      expect((await alerts()).filter((k) => k.startsWith("self-tracking-unverified:"))).toHaveLength(201);
      expect(enqueued).toEqual([]);
    }, 120_000);

    it("R4-10: an expiry the budget cannot finish is reported as a backlog, alerted once an hour, and finished by the next run", async () => {
      process.env.TRACK17_TOKEN = "t";
      for (let i = 0; i < 6; i++) await owned(String(3000 + i), { number: `1Z00000000000003${String(i).padStart(2, "0")}` });
      await q(`UPDATE tracking_attempts SET auto_until = now() - interval '1 hour'`);
      t17.trackInfo.mockImplementation(capture("ups_real_1Z3EF3226828092006__gettrackinfo"));
      const { runTrack17Check } = await import("@/lib/track17Check");
      const { systemTarget } = await import("@/lib/server/identity");
      const { Budget } = await import("@/lib/budget");
      // A clock that moves one unit per question: the budget allows four handoffs.
      let tick = 0;
      const short = Budget.of(5, () => tick++);
      const one = await runTrack17Check((id) => systemTarget(id, "tracking-verify"), short, { sleep: async () => {} });
      expect(one).toMatchObject({ budgetExhausted: true, expiryBacklog: 2, verified: [] });
      expect(one.expired).toHaveLength(4);
      expect(enqueued).toEqual([expect.stringMatching(/^tracking-verify-backlog:\d{4}-\d{2}-\d{2}T\d{2}$/)]);
      expect(t17.sent).toEqual([]);
      const two = await cron();
      expect(two).toMatchObject({ expiryBacklog: 0, verified: [] });
      expect(two.expired).toHaveLength(2);
      expect(enqueued).toHaveLength(1);
      expect((await alerts()).filter((k) => k.startsWith("self-tracking-unverified:"))).toHaveLength(6);
      expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE kind = 'amphora_approve'`)).toEqual([{ n: 0 }]);
    });

    it("R4-10 (Codex 9840589 reproduction 2): the deadline passes while gettrackinfo is in flight — no verification, no dispatch, one handoff", async () => {
      process.env.TRACK17_TOKEN = "t";
      const a = await owned("900");
      const answer = capture("ups_real_1Z3EF3226828092006__gettrackinfo");
      t17.trackInfo.mockImplementation(async (items: any[]) => {
        // 17track answers after the attempt's 72 h ran out.
        await q(`UPDATE tracking_attempts SET auto_until = now() - interval '1 second' WHERE id = $1`, [a.attemptId]);
        return answer(items);
      });
      const report = await cron();
      expect(t17.sent.map((c) => c.path)).toEqual(["gettrackinfo"]);
      expect(report).toMatchObject({ verified: [], expired: [a.attemptId], notPending: [], inUse: [] });
      expect(await row(a.attemptId)).toMatchObject({ state: "submitted", decided_by: null, auto_check: false, last_verdict: "expired", has_evidence: false });
      expect(await q(`SELECT id FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_approve'`, [a.shipmentId])).toEqual([]);
      expect(run.dispatched).toEqual([]);
      expect(run.woken).toEqual([]);
      expect(await alerts()).toEqual([`self-tracking-unverified:${a.attemptId}`]);
      // The next run has nothing to hand off again.
      expect((await cron()).expired).toEqual([]);
      expect(await alerts()).toEqual([`self-tracking-unverified:${a.attemptId}`]);
    });

    it("R4-8: the token removed after submit — fresh attempts go to ops (disabled), overdue ones expire; nothing is sent; once", async () => {
      const fresh = await owned("900");
      const overdue = await owned("901", { number: "1Z999AA10123456784" });
      await q(`UPDATE tracking_attempts SET auto_until = now() - interval '1 minute' WHERE id = $1`, [overdue.attemptId]);
      const [one, two] = [await cron(), await cron()];
      expect(one).toMatchObject({ disabled: true, expired: [overdue.attemptId], handedOff: [fresh.attemptId] });
      expect(two).toMatchObject({ disabled: true, expired: [], handedOff: [] });
      expect(t17.sent).toEqual([]);
      expect(await row(fresh.attemptId)).toMatchObject({ auto_check: false, last_verdict: "disabled" });
      expect(await row(overdue.attemptId)).toMatchObject({ auto_check: false, last_verdict: "expired" });
      expect(await alerts()).toEqual(
        [`self-tracking-to-confirm:${fresh.attemptId}`, `self-tracking-unverified:${overdue.attemptId}`].sort()
      );
    });
  });
});
