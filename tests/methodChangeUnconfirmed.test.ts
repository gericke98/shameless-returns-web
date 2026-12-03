import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// Change-method B2 section 10 (C7, R2-5, R3-3) on the REAL migrations:
// a change stuck in `ticket_sent` 3 days (by its pickup's own recorded
// outcome) is alerted once, `method-change-unconfirmed:<id>`; the Amphora
// refresh records the carrier assignment on a committed change and NEVER
// confirms it (no state, no date, no email).

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
process.env.POSTMARK_SERVER_TOKEN = "pm-token";
process.env.NEXT_PUBLIC_APP_URL = "https://returns.example";

const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const amphora = vi.hoisted(() => ({ byIds: vi.fn() }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  getAmphoraReturnsByIds: amphora.byIds,
}));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
  wakeLifecycleForChange: async () => null,
}));

import { Budget } from "@/lib/budget";
import { alertUnconfirmedChanges } from "@/lib/methodChange/unconfirmed";
import { refreshRegistration } from "@/lib/parcels/refresh";
import { systemTarget } from "@/lib/server/identity";
import { vid } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  await q(`DELETE FROM ops_alerts`);
  amphora.byIds.mockReset();
});

async function committed() {
  const fixture = await changeableSelf(q, ORDER);
  const { requestMethodChange } = await import("@/lib/methodChange/request");
  await requestMethodChange(
    vid,
    {
      changeId: CHANGE,
      submissionId: fixture.submissionId,
      requestedBy: "gateway:a1",
      request: {
        method: "AMPHORA",
        pickupDate: weekdayIn(6),
        reason: "cannot reach a drop-off",
        expectedState: { method: "SELF", state: "accepted" },
        expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0 },
      },
    },
    { readAmphora: async () => [pendingRecord(ORDER)], after: async () => {} }
  );
  return fixture;
}

/** The pickup was confirmed sent `ago` ago; the change is in ticket_sent. */
async function ticketSentAgo(ago: string) {
  await committed();
  await q(`UPDATE method_changes SET state = 'ticket_sent', ticket_id = 'order SHP 500 API' WHERE id = $1`, [CHANGE]);
  await q(
    `UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now() - $2::interval,
            outcome_at = now() - $2::interval, request = '{}'::jsonb, external_id = 'order SHP 500 API'
      WHERE method_change_id = $1 AND kind = 'amphora_pickup'`,
    [CHANGE, ago]
  );
}
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((r) => r.dedupe_key);

describe("method-change-unconfirmed (R2-5, C7)", () => {
  it("3 days after the pickup's own outcome, still ticket_sent: alerted once", async () => {
    await ticketSentAgo("3 days 1 hour");
    expect(await alertUnconfirmedChanges()).toEqual([CHANGE]);
    expect(await alerts()).toEqual([`method-change-unconfirmed:${CHANGE}`]);
    expect(await alertUnconfirmedChanges()).toEqual([]);
    expect(await alerts()).toHaveLength(1);
  });

  it("not yet 3 days: nothing", async () => {
    await ticketSentAgo("2 days 23 hours");
    expect(await alertUnconfirmedChanges()).toEqual([]);
  });

  it("the clock is the pickup's outcome, not the change's updated_at", async () => {
    await ticketSentAgo("4 days");
    await q(`UPDATE method_changes SET updated_at = now() WHERE id = $1`, [CHANGE]);
    expect(await alertUnconfirmedChanges()).toEqual([CHANGE]);
  });

  it("confirmed (or any state but ticket_sent): nothing", async () => {
    await ticketSentAgo("5 days");
    await q(
      `UPDATE method_changes SET state = 'confirmed', confirmed_date = $2, confirmed_by = 's', confirmation_evidence = '{}'::jsonb,
              ticket_message_id = 'm', confirmed_at = now() WHERE id = $1`,
      [CHANGE, weekdayIn(8)]
    );
    expect(await alertUnconfirmedChanges()).toEqual([]);
  });
});

describe("the Amphora refresh records carrier assignment only (R3-3)", () => {
  it("a carrier on the frozen return: carrier_assigned_at + evidence, once; no state, no date, no email", async () => {
    const { registrationId } = await ticketSentAgo("1 hour").then(async () => (await q(`SELECT registration_id AS "registrationId" FROM method_changes WHERE id = $1`, [CHANGE]))[0]);
    amphora.byIds.mockResolvedValue([{ ...pendingRecord(ORDER), internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z999", carrier_url: "https://ups/1Z999" }]);
    const out = await refreshRegistration(systemTarget("test"), String(registrationId), Budget.of(60_000));
    expect(out.kind).toBe("refreshed");
    const [c] = await q(`SELECT state, confirmed_date, carrier_assigned_at IS NOT NULL AS assigned, carrier_evidence FROM method_changes WHERE id = $1`, [CHANGE]);
    expect(c).toMatchObject({ state: "ticket_sent", confirmed_date: null, assigned: true });
    expect(c.carrier_evidence).toMatchObject({ carrier: "UPS", carrierNumber: "1Z999", status: "APROVED" });
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE command_key = $1`, [`collection-booked:${CHANGE}`])).toEqual([{ n: 0 }]);

    const [{ at }] = await q(`SELECT carrier_assigned_at AS at FROM method_changes WHERE id = $1`, [CHANGE]);
    amphora.byIds.mockResolvedValue([{ ...pendingRecord(ORDER), internal_status: "TRAVELLING", carrier: "UPS", carrier_number: "1Z999" }]);
    await refreshRegistration(systemTarget("test"), String(registrationId), Budget.of(60_000));
    expect((await q(`SELECT carrier_assigned_at AS at FROM method_changes WHERE id = $1`, [CHANGE]))[0].at).toEqual(at);
  });

  it("no carrier yet: nothing recorded", async () => {
    const { registrationId } = await committed();
    amphora.byIds.mockResolvedValue([{ ...pendingRecord(ORDER), internal_status: "APROVED" }]);
    await refreshRegistration(systemTarget("test"), registrationId, Budget.of(60_000));
    expect((await q(`SELECT carrier_assigned_at FROM method_changes WHERE id = $1`, [CHANGE]))[0].carrier_assigned_at).toBeNull();
  });
});
