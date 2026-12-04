import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// cm-plan N1 chase (replaces the change-only C7 `method-change-unconfirmed`)
// on the REAL migrations: a collection request ASKED 3 days ago (by its own
// `asked_at`) and still not confirmed is alerted once per parcel,
// `collection-unconfirmed:<registration id>`; a request whose target is no
// longer current is not chased. The Amphora refresh (R3-3) records the carrier
// assignment on a committed change and NEVER confirms it (no state, no date,
// no email).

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
import { alertUnconfirmedCollections } from "@/lib/collection/unconfirmed";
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

/** The change's request was asked `ago` ago (its ask confirmed then); the change is in ticket_sent. */
async function ticketSentAgo(ago: string) {
  const fixture = await committed();
  await q(`UPDATE method_changes SET state = 'ticket_sent', ticket_id = 'order SHP 500 API' WHERE id = $1`, [CHANGE]);
  await q(
    `UPDATE collection_requests SET state = 'asked', ticket_id = 'order SHP 500 API', asked_at = now() - $2::interval
      WHERE method_change_id = $1`,
    [CHANGE, ago]
  );
  await q(
    `UPDATE shipment_effects e SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now() - $2::interval,
            outcome_at = now() - $2::interval, request = '{}'::jsonb, external_id = 'order SHP 500 API'
       FROM collection_requests c
      WHERE c.method_change_id = $1 AND e.collection_request_id = c.id AND e.kind = 'amphora_pickup'`,
    [CHANGE, ago]
  );
  return fixture;
}
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((r) => r.dedupe_key);

describe("collection-unconfirmed (N1 chase)", () => {
  it("3 days after the request's own asked_at, still asked: alerted once per parcel", async () => {
    const { registrationId } = await ticketSentAgo("3 days 1 hour");
    expect(await alertUnconfirmedCollections()).toEqual([registrationId]);
    expect(await alerts()).toEqual([`collection-unconfirmed:${registrationId}`]);
    expect(await alertUnconfirmedCollections()).toEqual([]);
    expect(await alerts()).toHaveLength(1);
  });

  it("not yet 3 days: nothing", async () => {
    await ticketSentAgo("2 days 23 hours");
    expect(await alertUnconfirmedCollections()).toEqual([]);
  });

  it("the clock is the request's asked_at, not any updated_at", async () => {
    const { registrationId } = await ticketSentAgo("4 days");
    await q(`UPDATE method_changes SET updated_at = now() WHERE id = $1`, [CHANGE]);
    await q(`UPDATE collection_requests SET updated_at = now()`);
    expect(await alertUnconfirmedCollections()).toEqual([registrationId]);
  });

  it("a request no longer asked (failed, invalidated): nothing", async () => {
    await ticketSentAgo("5 days");
    await q(`UPDATE collection_requests SET state = 'invalidated', invalidated_reason = 'cancelled', invalidated_at = now()`);
    expect(await alertUnconfirmedCollections()).toEqual([]);
  });

  it("a target that is no longer current (a cancellation past claim): nothing", async () => {
    const { registrationId, submissionId } = await ticketSentAgo("5 days");
    await q(
      `INSERT INTO registration_commands (id, registration_id, order_id, kind, members, state, decided_by, payments)
       VALUES (gen_random_uuid(), $1, $2, 'customer-cancel', ARRAY[$3::uuid], 'undispatched', 'test', '{}')`,
      [registrationId, ORDER, submissionId]
    );
    expect(await alertUnconfirmedCollections()).toEqual([]);
  });
});

describe("the Amphora refresh records carrier assignment only (R3-3)", () => {
  it("a carrier on the frozen return: carrier_assigned_at + evidence, once; no state, no date, no email", async () => {
    const { registrationId } = await ticketSentAgo("1 hour").then(async () => (await q(`SELECT registration_id AS "registrationId" FROM method_changes WHERE id = $1`, [CHANGE]))[0]);
    amphora.byIds.mockResolvedValue([{ ...pendingRecord(ORDER), internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z999", carrier_url: "https://ups/1Z999" }]);
    const out = await refreshRegistration(systemTarget("test"), String(registrationId), Budget.of(60_000));
    expect(out.kind).toBe("refreshed");
    const [c] = await q(
      `SELECT mc.state, r.state AS request_state, r.confirmed_date, mc.carrier_assigned_at IS NOT NULL AS assigned, mc.carrier_evidence
         FROM method_changes mc JOIN collection_requests r ON r.method_change_id = mc.id WHERE mc.id = $1`,
      [CHANGE]
    );
    expect(c).toMatchObject({ state: "ticket_sent", request_state: "asked", confirmed_date: null, assigned: true });
    expect(c.carrier_evidence).toMatchObject({ carrier: "UPS", carrierNumber: "1Z999", status: "APROVED" });
    expect(
      await q(`SELECT e.state FROM shipment_effects e JOIN collection_requests c ON c.id = e.collection_request_id
                WHERE c.method_change_id = $1 AND e.kind = 'notify'`, [CHANGE])
    ).toEqual([{ state: "undispatched" }]);
    expect((await q(`SELECT state FROM collection_requests WHERE method_change_id = $1`, [CHANGE]))[0].state).toBe("asked");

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
