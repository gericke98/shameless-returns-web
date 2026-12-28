import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { processingSubmission } from "./support/lifecycleFixture";
import { transactionsOver } from "@/db/transactions";
import { acceptTrackingNumber } from "@/lib/trackingNumber";

// 17track plan R4-7/R4-9 on real PostgreSQL 16: ONE identity for a carrier
// number, and the carrier's own form kept. Spellings that differ only by NBSP,
// U+FEFF, U+200B or spaces are one LOCATOR; spellings that differ by a
// separator (`-./`) are different locators of ONE number. To the customer
// submit, the admin confirm, the Amphora override and the claim index
// (drizzle/0021's generated `number_key`) both are one claim — so a number
// held by one return can never be claimed again under another spelling.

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

/** One number, five spellings: the first four are ONE locator; the dashed one is another locator of it. */
const SPELLINGS = ["1Z\u00a0ABC123", "1Z\ufeffABC123", "1Z\u200bABC123", "1z abc 123", "1Z-ABC-123"];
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

  it("customer submit: every spelling is one number (one claim), held by the first return", async () => {
    // NBSP, U+FEFF, U+200B: one locator (R4-9).
    expect(new Set(SPELLINGS.slice(0, 3).map(acceptTrackingNumber))).toEqual(new Set([KEY]));
    const st = await import("@/lib/selfTracking");
    const first = (await processingSubmission(q, "900", "SELF")).sub;
    expect((await st.submitTrackingAttempt(first, attempt(acceptTrackingNumber(SPELLINGS[0])!, "#900"))).kind).toBe("verified");
    for (const [i, spelling] of SPELLINGS.entries()) {
      const other = (await processingSubmission(q, `91${i}`, "SELF")).sub;
      expect(await st.submitTrackingAttempt(other, attempt(acceptTrackingNumber(spelling)!, `#91${i}`))).toEqual({
        kind: "refused",
        reason: "tracking-in-use",
      });
      // The writer stores only locators: a raw spelling that is not one (whitespace, format
      // characters, lower case) is refused, nothing written.
      if (acceptTrackingNumber(spelling) !== spelling) {
        expect(await st.submitTrackingAttempt(other, attempt(spelling, `#91${i}`))).toEqual({ kind: "refused", reason: "invalid-tracking" });
      }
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
        // Stored in Amphora's own form (its locator), claimed under the one key.
        expect(await q(`SELECT locator, number_key, state FROM tracking_attempts WHERE source = 'amphora_override'`)).toEqual([
          { locator: acceptTrackingNumber(spelling), number_key: KEY, state: "submitted" },
        ]);
      }
    }
  });

  it("R4-9: NACEX 7280/13972666 is stored with its slash, claims as 728013972666, and another spelling of it is in use", async () => {
    const st = await import("@/lib/selfTracking");
    const first = (await processingSubmission(q, "900", "SELF")).sub;
    const slash = acceptTrackingNumber("7280/\u200b13972666 ")!;
    expect(slash).toBe("7280/13972666");
    expect((await st.submitTrackingAttempt(first, attempt(slash, "#900"))).kind).toBe("verified");
    expect(await q(`SELECT locator, number_key FROM tracking_attempts WHERE number_key = '728013972666' AND state = 'verified'`)).toEqual([{ locator: "7280/13972666", number_key: "728013972666" }]);
    for (const [i, other] of ["7280-13972666", "728013972666", "7280\u00a0/\ufeff13972666"].entries()) {
      const sub = (await processingSubmission(q, `93${i}`, "SELF")).sub;
      expect(await st.submitTrackingAttempt(sub, attempt(acceptTrackingNumber(other)!, `#93${i}`))).toEqual({ kind: "refused", reason: "tracking-in-use" });
    }
    // The held check compares KEYS, not locators: another spelling is kept for ops
    // (submitted, in its own form), never verified and never the cron's.
    const sub = (await processingSubmission(q, "940", "SELF")).sub;
    expect(await st.submitTrackingAttempt(sub, { ...attempt("7280.13972666", "#940", null), autoCheck: true })).toEqual({
      kind: "refused",
      reason: "tracking-in-use",
    });
    expect(await q(`SELECT locator, state, auto_check FROM tracking_attempts WHERE locator = '7280.13972666'`)).toEqual([
      { locator: "7280.13972666", state: "submitted", auto_check: false },
    ]);
    expect(await q(`SELECT locator FROM tracking_attempts WHERE number_key = '728013972666' AND state = 'verified'`)).toEqual([{ locator: "7280/13972666" }]);
  });
});
