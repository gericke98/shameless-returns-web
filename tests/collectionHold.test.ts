import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf } from "./support/methodChangeFixture";

// cm-plan N1 R2-3 + R3-a on the REAL migrations (PGlite): the parcel's
// collection request is the registration-level owner.
//   - while its ask is being sent (or its send is unknown), settlement
//     admission, the customer's cancel claim, a reissue and a registration
//     cancel refuse `held` — reciprocal with a cancellation command, which the
//     ask's claim refuses;
//   - a reissue and both cancel claims invalidate a non-terminal request in
//     their own transaction (its unsent ask and notice superseded, a
//     confirmation kept); a terminal one is left alone.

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
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
  wakeLifecycleForChange: async () => null,
}));
const amphora = vi.hoisted(() => ({ ticket: vi.fn() }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  createAmphoraTicket: amphora.ticket,
  getAmphoraTickets: async () => [],
}));

import { admit } from "@/lib/settlement/admission";
import { claimForCancellation } from "@/lib/server/submissionScope";
import * as ops from "@/lib/parcels/ops";
import { systemTarget } from "@/lib/server/identity";
import { planCollectionStatement } from "@/lib/collection/plan";
import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { vsub } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const sys = systemTarget("test");
const never = async () => {
  throw new Error("no provider may be called while the parcel is held");
};
const providers = { amphoraCancel: never, shopifyCancel: never, refundSender: never, finish: never } as any;

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  amphora.ticket.mockReset();
});

/** A parcel with a planned normal collection request (its ask and its notice). */
async function requested() {
  const fixture = await changeableSelf(q, ORDER);
  await q(`UPDATE parcel_registrations SET status = 'APROVED', amphora_order_id = 'SHP 500' WHERE id = $1`, [fixture.registrationId]);
  const [[planned]] = await env.transact([
    planCollectionStatement({ owner: "normal", registration: sql`${fixture.registrationId}::uuid`, orderId: ORDER }),
  ]);
  expect(planned.request_id).not.toBeNull();
  const lines = (await q(`SELECT productsorder_id FROM submission_lines WHERE submission_id = $1`, [fixture.submissionId])).map((r) => Number(r.productsorder_id));
  return { ...fixture, lines, requestId: String(planned.request_id), askId: String(planned.ask_id), noticeId: String(planned.notice_id) };
}
const askIs = (askId: string, state: string) =>
  q(`UPDATE shipment_effects SET state = $2, claim_token = gen_random_uuid(), dispatched_at = now(), request = '{}'::jsonb,
            outcome_at = CASE WHEN $2 = 'dispatched' THEN NULL ELSE now() END WHERE id = $1`, [askId, state]);
const requestRow = async (id: string) =>
  (await q(`SELECT state, failure, invalidated_reason FROM collection_requests WHERE id = $1`, [id]))[0];
const effectStates = async (requestId: string) =>
  Object.fromEntries((await q(`SELECT kind, state FROM shipment_effects WHERE collection_request_id = $1`, [requestId])).map((r) => [r.kind, r.state]));
const reissueInput = (registrationId: string) => ({ registrationId, labelId: null, locator: null, carrier: null, by: "santi", evidence: "x" });

describe("the ask in flight holds the parcel (R2-3, R3-a)", () => {
  for (const state of ["dispatched", "unknown"]) {
    it(`ask ${state}: admission, the customer's cancel, a reissue and a registration cancel all refuse held; nothing written`, async () => {
      const { submissionId, registrationId, lines, askId, requestId } = await requested();
      await askIs(askId, state);
      expect(await admit(sys, submissionId, lines)).toMatchObject({ ok: false, refusal: { kind: "collection-ask" } });
      expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
      expect(await claimForCancellation(vsub(ORDER, submissionId))).toBe("held");
      expect(await ops.reissue(sys, reissueInput(registrationId), { write: false })).toMatch(/^refused: held/);
      expect(await ops.reissue(sys, reissueInput(registrationId), { write: true })).toMatch(/^refused: held/);
      expect(await ops.cancelRegistration(sys, { registrationId, by: "santi" }, providers, { write: true })).toMatch(/held/);
      expect(await q(`SELECT count(*)::int AS n FROM registration_commands`)).toEqual([{ n: 0 }]);
      expect(await q(`SELECT state FROM parcel_registrations WHERE id = $1`, [registrationId])).toEqual([{ state: "live" }]);
      expect((await requestRow(requestId)).state).toBe("planned");
    });
  }

  it("control: the ask's recorded outcome releases it — the reissue dry run is allowed", async () => {
    const { registrationId, askId } = await requested();
    await askIs(askId, "confirmed");
    expect(await ops.reissue(sys, reissueInput(registrationId), { write: false })).toMatch(/^would supersede/);
  });

  it("reciprocal: the ask's claim refuses while a cancellation command of the parcel is open — the request fails, its notice is never sent, no ticket", async () => {
    const { registrationId, submissionId, askId, requestId } = await requested();
    await q(
      `INSERT INTO registration_commands (id, registration_id, order_id, kind, members, state, decided_by, payments)
       VALUES (gen_random_uuid(), $1, $2, 'amphora_cancel', ARRAY[$3::uuid], 'undispatched', 'test', '{}')`,
      [registrationId, ORDER, submissionId]
    );
    const out: any = await dispatchEffect(systemTarget(ORDER, "test"), { effectId: askId, orderId: ORDER });
    expect(out.status).toBe("withheld");
    expect(amphora.ticket).not.toHaveBeenCalled();
    expect(await requestRow(requestId)).toMatchObject({ state: "failed", failure: "ask-refused" });
    expect(await effectStates(requestId)).toEqual({ amphora_pickup: "refused", notify: "superseded" });
  });
});

describe("a reissue or a cancel claim invalidates the parcel's non-terminal request (R3-a)", () => {
  it("reissue: invalidated target-replaced; its unsent ask and notice superseded", async () => {
    const { registrationId, requestId } = await requested();
    expect(await ops.reissue(sys, reissueInput(registrationId), { write: true })).toMatch(/^superseded/);
    expect(await requestRow(requestId)).toMatchObject({ state: "invalidated", invalidated_reason: "target-replaced" });
    expect(await effectStates(requestId)).toEqual({ amphora_pickup: "superseded", notify: "superseded" });
  });

  it("the customer's cancel claim: invalidated cancelled, in the claim's own transaction", async () => {
    const { submissionId, requestId } = await requested();
    expect(await claimForCancellation(vsub(ORDER, submissionId))).not.toBe("held");
    expect(await requestRow(requestId)).toMatchObject({ state: "invalidated", invalidated_reason: "cancelled" });
    expect(await effectStates(requestId)).toEqual({ amphora_pickup: "superseded", notify: "superseded" });
  });

  it("the registration cancel claim: invalidated cancelled", async () => {
    const { registrationId, requestId } = await requested();
    await ops.cancelRegistration(sys, { registrationId, by: "santi" }, { ...providers, amphoraCancel: async () => ({ kind: "rejected", reason: "test stops here" }) }, { write: true }).catch(() => undefined);
    expect(await requestRow(requestId)).toMatchObject({ state: "invalidated", invalidated_reason: "cancelled" });
  });

  it("an asked request (ask confirmed, not yet booked) is invalidated too; a failed one is left alone", async () => {
    const asked = await requested();
    await askIs(asked.askId, "confirmed");
    await q(`UPDATE collection_requests SET state = 'asked', ticket_id = 't', asked_at = now() WHERE id = $1`, [asked.requestId]);
    expect(await ops.reissue(sys, reissueInput(asked.registrationId), { write: true })).toMatch(/^superseded/);
    expect(await requestRow(asked.requestId)).toMatchObject({ state: "invalidated", invalidated_reason: "target-replaced" });
    expect(await effectStates(asked.requestId)).toEqual({ amphora_pickup: "confirmed", notify: "superseded" });

    await env.reset();
    const failed = await requested();
    await q(`UPDATE collection_requests SET state = 'failed', failure = 'ask-refused' WHERE id = $1`, [failed.requestId]);
    expect(await ops.reissue(sys, reissueInput(failed.registrationId), { write: true })).toMatch(/^superseded/);
    expect(await requestRow(failed.requestId)).toMatchObject({ state: "failed", invalidated_reason: null });
  });
});
