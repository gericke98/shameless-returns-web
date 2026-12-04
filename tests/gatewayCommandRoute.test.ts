import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, exactlyIn, pendingRecord, weekdayIn } from "./support/methodChangeFixture";
import { vid } from "./support/verified";

// Change-method C6 / R3-8 item 4 — GET /api/returns/commands/{id} on the REAL
// migrations (PGlite): the command as stored, its owned effects by
// method_change_id + command key, never anything about the customer.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/lifecycle/run", () => ({ startEffectDispatch: async () => ({ runId: "r" }) }));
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

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const SECRET = "g4teway";
const KEY = "dddddddd-0000-4000-8000-000000000001";
const PICKUP = weekdayIn(6);

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  process.env.GATEWAY_SECRET = SECRET;
});
afterEach(() => {
  delete process.env.GATEWAY_SECRET;
});

const request = (over: Record<string, unknown> = {}, expected: Record<string, unknown> = {}) => ({
  method: "AMPHORA" as const,
  pickupDate: PICKUP,
  reason: "cannot reach a drop-off",
  expectedState: { method: "SELF", state: "accepted" },
  expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct" as const, amountCents: 0, ...expected },
  ...over,
});

async function decide(submissionId: string, r = request()) {
  const { requestMethodChange } = await import("@/lib/methodChange/request");
  return requestMethodChange(vid, { changeId: KEY, submissionId, request: r, requestedBy: `gateway:${KEY}` }, {
    readAmphora: async () => [pendingRecord(ORDER)],
    after: async () => {},
  });
}

async function get(id: string, authorization: string | null = `Bearer ${SECRET}`) {
  const { GET } = await import("@/app/api/returns/commands/[commandId]/route");
  const res = await GET(new Request(`https://x.test/api/returns/commands/${id}`, authorization ? { headers: { authorization } } : {}), {
    params: Promise.resolve({ commandId: id }),
  });
  return { status: res.status, body: await res.json() };
}

const undispatched = { state: "undispatched", resolution: null };
const settle = (state: string, key: string) =>
  q(
    `UPDATE shipment_effects SET state = $1, claim_token = gen_random_uuid(), dispatched_at = now(), request = '{}'::jsonb,
            generation = 0, outcome_at = now()
      WHERE method_change_id = $2 AND command_key = $3`,
    [state, KEY, key]
  );

describe("GET /api/returns/commands/{id}", () => {
  it("a committed deduction: the request's closed fields echoed (never its reason), not terminal, the three effects it owns", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await decide(submissionId);
    expect(await get(KEY)).toEqual({
      status: 200,
      body: {
        commandId: KEY,
        submissionId,
        // K8: closed fields only; `reason`, `expectedState` and `requestedBy` stay stored, never answered.
        request: { submissionId, method: "AMPHORA", pickupDate: PICKUP, expected: request().expected },
        state: "committed",
        terminal: false,
        refusal: null,
        failure: null,
        error: null,
        settlement: "deduct",
        amountCents: 0,
        payUrl: null,
        payExpiresAt: null,
        // cm-plan N1: the change's collection request — the id the confirm route takes.
        collectionRequestId: (await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [KEY]))[0].id,
        // The ticket the request's ask wrote on: none until the ask is confirmed.
        askTicketId: null,
        confirmedDate: null,
        completion: null,
        // cm-plan N1: the booked notice is the parcel's one milestone:collection, planned with the request (waiting for `confirm`).
        effects: { approve: undispatched, ticket: undispatched, payLinkNotify: null, arrangingNotify: undispatched, bookedNotify: undispatched },
        effectUnknown: false,
      },
    });
  });

  it("askTicketId: the ticket the collection request's ask wrote on (collection_requests.ticket_id), never the change's own column", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await decide(submissionId);
    const [{ id: requestId }] = await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [KEY]);
    // The change's legacy ticket column says something else: it is not the answer.
    await q(`UPDATE method_changes SET state = 'ticket_sent', ticket_id = 'change column' WHERE id = $1`, [KEY]);
    expect((await get(KEY)).body).toMatchObject({ collectionRequestId: requestId, askTicketId: null });
    // The ask confirmed: the request is asked on its ticket.
    await q(`UPDATE collection_requests SET state = 'asked', ticket_id = 'order SHP 500 API', asked_at = now() WHERE id = $1`, [requestId]);
    expect((await get(KEY)).body).toMatchObject({ collectionRequestId: requestId, askTicketId: "order SHP 500 API", confirmedDate: null });
  });

  it("a refusal: terminal, its code, no effects", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await decide(submissionId, request({ pickupDate: exactlyIn(1) }));
    expect((await get(KEY)).body).toMatchObject({
      state: "refused",
      terminal: true,
      refusal: "pickup-too-soon",
      error: null,
      effects: { approve: null, ticket: null, payLinkNotify: null, arrangingNotify: null, bookedNotify: null },
    });
  });

  it("a pay link: awaiting_payment, its URL and expiry, its email effect", async () => {
    const { submissionId } = await changeableSelf(q, ORDER, { paid: true });
    await decide(submissionId, request({}, { settlement: "pay-link", amountCents: 500 }));
    await q(`UPDATE method_changes SET stripe_session_id = 'cs_1', pay_url = 'https://pay/cs_1', session_expires_at = '2027-01-05T10:00:00Z' WHERE id = $1`, [KEY]);
    expect((await get(KEY)).body).toMatchObject({
      state: "awaiting_payment",
      terminal: false,
      settlement: "pay-link",
      amountCents: 500,
      payUrl: "https://pay/cs_1",
      payExpiresAt: "2027-01-05T10:00:00.000Z",
      effects: { approve: null, ticket: null, payLinkNotify: undispatched, arrangingNotify: null, bookedNotify: null },
    });
  });

  it("an effect whose outcome is unknown: effectUnknown, the change still live", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await decide(submissionId);
    await settle("unknown", `collection:${KEY}`);
    expect((await get(KEY)).body).toMatchObject({ state: "committed", terminal: false, effectUnknown: true, effects: { approve: { state: "unknown", resolution: null } } });
  });

  it("a failed change: terminal, the effect that said no; never the provider's words", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await decide(submissionId);
    await settle("rejected", `collection:${KEY}`);
    await q(`UPDATE method_changes SET state = 'failed', failure = 'effect-refused', last_error = 'Amphora 422: Ana Ruiz Garcia, Calle Mayor 12' WHERE id = $1`, [KEY]);
    const out = await get(KEY);
    expect(out.body).toMatchObject({ state: "failed", failure: "effect-refused", terminal: true, error: { failedEffects: ["approve"] }, effects: { approve: { state: "rejected", resolution: null } } });
    expect(JSON.stringify(out.body)).not.toContain("Amphora 422");
  });

  it("an operator's rejection (resolve-effect) is a definitive no too", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await decide(submissionId);
    await settle("confirmed", `collection:${KEY}`);
    await q(`UPDATE method_changes SET state = 'approved' WHERE id = $1`, [KEY]);
    await q(
      `UPDATE shipment_effects SET state = 'resolved', resolution = 'rejected', resolved_by = 'santi', resolved_at = now(), claim_token = gen_random_uuid(),
              dispatched_at = now(), request = '{}'::jsonb, generation = 0, outcome_at = now()
        WHERE collection_request_id = (SELECT id FROM collection_requests WHERE method_change_id = $1) AND kind = $2`,
      [KEY, "amphora_pickup"]
    );
    await q(`UPDATE method_changes SET state = 'failed', failure = 'effect-refused' WHERE id = $1`, [KEY]);
    expect((await get(KEY)).body).toMatchObject({ error: { failedEffects: ["ticket"] }, effects: { approve: { state: "confirmed" }, ticket: { state: "resolved", resolution: "rejected" } } });
  });

  it("a confirmed change: the date confirmed on its collection request; done: how it completed", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await decide(submissionId);
    await q(`UPDATE method_changes SET state = 'confirmed', ticket_id = 't' WHERE id = $1`, [KEY]);
    expect((await get(KEY)).body).toMatchObject({ state: "confirmed", confirmedDate: null });
    // The request owns the booking: brought to confirmed as confirmCollection leaves it.
    const [{ id: requestId }] = await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [KEY]);
    const [{ id: obs }] = await q(`INSERT INTO collection_observations (collection_request_id, amphora_order_id, ticket_id, messages) SELECT id, amphora_order_id, 't', '[]' FROM collection_requests WHERE id = $1 RETURNING id`, [requestId]);
    const [{ id: conf }] = await q(`INSERT INTO collection_confirmations (id, collection_request_id, request, state, observation_id) VALUES (gen_random_uuid(), $1, '{}', 'confirmed', $2) RETURNING id`, [requestId, obs]);
    await q(`UPDATE collection_requests SET state = 'confirmed', ticket_id = 't', asked_at = now(), confirmed_date = '2027-01-12', confirmation_id = $2, confirmed_at = now() WHERE id = $1`, [requestId, conf]);
    expect((await get(KEY)).body).toMatchObject({ state: "confirmed", terminal: false, collectionRequestId: requestId, confirmedDate: "2027-01-12", completion: null });
    await q(`UPDATE method_changes SET state = 'done', completion = 'notice-sent' WHERE id = $1`, [KEY]);
    expect((await get(KEY)).body).toMatchObject({ state: "done", terminal: true, confirmedDate: "2027-01-12", completion: "notice-sent" });
  });

  it("an unknown id is 404 command-not-found", async () => {
    expect(await get("99999999-9999-4999-8999-999999999999")).toEqual({ status: 404, body: { error: "command-not-found" } });
    expect(await get("not-a-uuid")).toEqual({ status: 404, body: { error: "command-not-found" } });
  });

  it("401 with a wrong secret, 503 gateway-disabled without one", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await decide(submissionId);
    expect(await get(KEY, "Bearer nope")).toEqual({ status: 401, body: { error: "unauthorized" } });
    delete process.env.GATEWAY_SECRET;
    expect(await get(KEY)).toEqual({ status: 503, body: { error: "gateway-disabled" } });
  });
});
