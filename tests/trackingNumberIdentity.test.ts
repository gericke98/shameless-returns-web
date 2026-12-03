import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { processingSubmission } from "./support/lifecycleFixture";
import { transactionsOver } from "@/db/transactions";
import { acceptTrackingNumber } from "@/lib/trackingNumber";

// 17track plan R4-7 on real PostgreSQL 16: ONE identity for a carrier number.
// Spellings that differ only by NBSP, U+FEFF, U+200B, spaces or dashes are ONE
// number to the customer submit, the admin confirm, the Amphora override and
// the claim index (drizzle/0021's generated `number_key`) — so a number held
// by one return can never be claimed again under another spelling.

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

/** One number, five spellings. */
const SPELLINGS = ["1Z ABC123", "1Z﻿ABC123", "1Z​ABC123", "1z abc 123", "1Z-ABC-123"];
const KEY = "1ZABC123";

describe.skipIf(!pg16Available)("one carrier-number identity (PostgreSQL 16)", () => {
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

  const attempt = (number: string, orderNumber: string, verifiedBy: string | null = "carrier:nacex") => ({
    carrier: "NACEX",
    number,
    carrierUrl: `https://nacex/${number}`,
    carrierOption: "NACEX",
    autoCheck: false,
    verifiedBy,
    why: verifiedBy ? null : "NACEX did not answer our check",
    orderNumber,
    email: "c@example.com",
    dashboardLink: "https://dash",
  });
  const claims = async () =>
    q(`SELECT locator, state, source FROM tracking_attempts WHERE carrier = 'NACEX' AND number_key = $1
         AND state IN ('verified', 'superseded') AND number_released_at IS NULL`, [KEY]);

  it("the database key is the canonical number, and two spellings of one number cannot both claim it", async () => {
    const { shipmentId: a } = await processingSubmission(q, "900", "SELF");
    const { shipmentId: b } = await processingSubmission(q, "901", "SELF");
    const insert = (shipment: string, locator: string) =>
      q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
         VALUES ($1, $2, 'NACEX', 'https://n', 'verified', 'ops', now()) RETURNING number_key`, [shipment, locator]);
    expect(await insert(a, SPELLINGS[0])).toEqual([{ number_key: KEY }]);
    const error = await insert(b, SPELLINGS[1]).catch((e) => e);
    expect(error?.constraint).toBe("tracking_attempts_number_claim_uq");
    // A key with nothing a carrier could know is refused by the database itself.
    const empty = await q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url) VALUES ($1, '--', 'NACEX', 'x')`, [b]).catch((e) => e);
    expect(empty?.constraint).toBe("tracking_attempts_number_key_check");
  });

  it("customer submit: every spelling is the one canonical number, held by the first return", async () => {
    const st = await import("@/lib/selfTracking");
    const first = (await processingSubmission(q, "900", "SELF")).sub;
    expect((await st.submitTrackingAttempt(first, attempt(acceptTrackingNumber(SPELLINGS[0])!, "#900"))).kind).toBe("verified");
    for (const [i, spelling] of SPELLINGS.entries()) {
      const other = (await processingSubmission(q, `91${i}`, "SELF")).sub;
      expect(await st.submitTrackingAttempt(other, attempt(acceptTrackingNumber(spelling)!, `#91${i}`))).toEqual({
        kind: "refused",
        reason: "tracking-in-use",
      });
      // The writer stores only canonical numbers: a raw spelling is refused, nothing written.
      expect(await st.submitTrackingAttempt(other, attempt(spelling, `#91${i}`))).toEqual({ kind: "refused", reason: "invalid-tracking" });
    }
    expect(await claims()).toEqual([{ locator: KEY, state: "verified", source: "portal" }]);
  });

  it("admin confirm: an attempt stored under another spelling (a legacy row) is refused tracking-in-use", async () => {
    const { systemTarget } = await import("@/lib/server/identity");
    const st = await import("@/lib/selfTracking");
    const first = (await processingSubmission(q, "900", "SELF")).sub;
    await st.submitTrackingAttempt(first, attempt(KEY, "#900"));
    for (const [i, spelling] of SPELLINGS.entries()) {
      const order = `92${i}`;
      const { shipmentId } = await processingSubmission(q, order, "SELF");
      const [row] = await q(
        `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, source) VALUES ($1, $2, 'NACEX', 'https://n', 'legacy_order') RETURNING id`,
        [shipmentId, spelling]
      );
      expect(await st.confirmTrackingAttempt(systemTarget(order, "t"), row.id, "ops")).toEqual({ kind: "refused", reason: "tracking-in-use" });
    }
    expect(await claims()).toHaveLength(1);
  });

  it("Amphora override: its spelling of a held number is the held number (one claim); an unacceptable one changes nothing", async () => {
    const { refreshRegistration } = await import("@/lib/parcels/refresh");
    const { Budget } = await import("@/lib/budget");
    const st = await import("@/lib/selfTracking");
    for (const spelling of [...SPELLINGS, "1Z😀ABC123"]) {
      await env.reset();
      const holder = (await processingSubmission(q, "901", "SELF")).sub;
      await st.submitTrackingAttempt(holder, attempt(KEY, "#901"));
      const { sub, shipmentId } = await processingSubmission(q, "900", "SELF");
      const [sh] = await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [shipmentId]);
      await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 7' WHERE id = $1`, [sh.registration_id]);
      const mine = (await st.submitTrackingAttempt(sub, attempt("A111", "#900"))) as any;
      amphora.byIds.mockImplementation(async (ids: string[]) =>
        ids.map((id) => ({ id, external_id: "x", items: [], internal_status: "APROVED", carrier: "NACEX", carrier_number: spelling }))
      );
      const out = await refreshRegistration({ job: "t" } as any, String(sh.registration_id), Budget.of(60_000));
      expect(out.kind).toBe("refreshed");
      expect(await claims()).toEqual([{ locator: KEY, state: "verified", source: "portal" }]);
      if (spelling.includes("😀")) {
        // Refused: our attempt stays verified, nothing overridden, an operator is told.
        expect((out as any).superseded).toBeNull();
        expect(await q(`SELECT state FROM tracking_attempts WHERE id = $1`, [mine.attemptId])).toEqual([{ state: "verified" }]);
        expect(await q(`SELECT count(*)::int AS n FROM ops_alerts WHERE dedupe_key = $1`, [`self-tracking-override-refused:${sh.registration_id}`])).toEqual([{ n: 1 }]);
      } else {
        // Accepted as the canonical number, already held: the override attempt waits for a human.
        expect((out as any).superseded).toMatchObject({ attemptId: mine.attemptId, byState: "submitted" });
        expect(await q(`SELECT locator, state FROM tracking_attempts WHERE source = 'amphora_override'`)).toEqual([{ locator: KEY, state: "submitted" }]);
      }
    }
  });
});
