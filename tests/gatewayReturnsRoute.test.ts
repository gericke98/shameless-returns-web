import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_ORDER, AMPHORA_RETURN, changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";
import { vid } from "./support/verified";

// Change-method R3-8 item 1 — GET /api/returns?shopifyOrderId=<gid>, on the
// REAL migrations (PGlite): an order's returns by its Shopify id, read-only.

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
const CHANGE = "dddddddd-0000-4000-8000-000000000001";

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  process.env.GATEWAY_SECRET = SECRET;
});
afterEach(() => {
  delete process.env.GATEWAY_SECRET;
});

async function list(query: string, authorization: string | null = `Bearer ${SECRET}`) {
  const { GET } = await import("@/app/api/returns/route");
  const res = await GET(new Request(`https://x.test/api/returns${query}`, authorization ? { headers: { authorization } } : {}));
  return { status: res.status, body: await res.json() };
}
const gid = (id: string) => `?shopifyOrderId=${encodeURIComponent(`gid://shopify/Order/${id}`)}`;

describe("GET /api/returns", () => {
  it("lists the order's returns: id, lane, state and the parcel's Amphora return; no Amphora order before a change read it", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect(await list(gid(ORDER))).toEqual({
      status: 200,
      body: [{ submissionId, method: "SELF", state: "accepted", amphoraReturnId: AMPHORA_RETURN(ORDER), amphoraOrderId: null }],
    });
  });

  it("after a committed change: the lane is AMPHORA and the Amphora order the change froze for that return", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const { requestMethodChange } = await import("@/lib/methodChange/request");
    const out = await requestMethodChange(
      vid,
      {
        changeId: CHANGE,
        submissionId,
        requestedBy: "gateway:test",
        request: {
          method: "AMPHORA",
          pickupDate: weekdayIn(6),
          reason: "r",
          expectedState: { method: "SELF", state: "accepted" },
          expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0 },
        },
      },
      { readAmphora: async () => [pendingRecord(ORDER)], after: async () => {} }
    );
    expect(out).toMatchObject({ kind: "answered", change: { state: "committed" } });
    expect((await list(gid(ORDER))).body).toEqual([
      { submissionId, method: "AMPHORA", state: "accepted", amphoraReturnId: AMPHORA_RETURN(ORDER), amphoraOrderId: AMPHORA_ORDER(ORDER) },
    ]);
  });

  it("a frozen Amphora order of ANOTHER return id (the parcel was re-registered since) is not this return's", async () => {
    const { submissionId, registrationId } = await changeableSelf(q, ORDER);
    await q(
      `INSERT INTO method_changes (id, submission_id, order_id, from_method, to_method, request, requested_by, requested_date, state, refusal, amphora_return_id, amphora_order_id)
       VALUES ($1, $2, $3, 'SELF', 'AMPHORA', '{}'::jsonb, 'gateway:test', current_date, 'refused', 'pickup-weekend', 'RET 1', 'SHP 1')`,
      [CHANGE, submissionId, ORDER]
    );
    expect((await list(gid(ORDER))).body[0]).toMatchObject({ amphoraReturnId: AMPHORA_RETURN(ORDER), amphoraOrderId: null });
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 1' WHERE id = $1`, [registrationId]);
    expect((await list(gid(ORDER))).body[0]).toMatchObject({ amphoraReturnId: "RET 1", amphoraOrderId: "SHP 1" });
  });

  it("only that order's returns; replaced or expired proposals are not returns; an unknown order is an empty list", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await changeableSelf(q, "600");
    await q(
      `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents, owed_cents, residual_cents)
       VALUES ($1, 'abandoned', 'agreed', 'refund', 'SELF', 0,0,0,0,0,0,0,0,0,0), ($1, 'superseded', 'agreed', 'refund', 'SELF', 0,0,0,0,0,0,0,0,0,0)`,
      [ORDER]
    );
    expect((await list(gid(ORDER))).body.map((r: any) => r.submissionId)).toEqual([submissionId]);
    expect(await list(gid("999"))).toEqual({ status: 200, body: [] });
  });

  it.each([[""], ["?shopifyOrderId="], ["?shopifyOrderId=500"], [`?shopifyOrderId=${encodeURIComponent("#500")}`], [`?shopifyOrderId=${encodeURIComponent("gid://shopify/Product/500")}`], [`?orderName=${encodeURIComponent("#500")}`], [`${gid("500")}&shopifyOrderId=${encodeURIComponent("gid://shopify/Order/600")}`], [`${gid("500")}&name=${encodeURIComponent("#500")}`]])(
    "never by order name or any other shape: %j is 400 invalid",
    async (query) => {
      await changeableSelf(q, ORDER);
      const out = await list(query);
      expect(out.status).toBe(400);
      expect(out.body.error).toBe("invalid");
    }
  );

  it("401 without the secret, 503 when the gateway is switched off; nothing read", async () => {
    await changeableSelf(q, ORDER);
    expect(await list(gid(ORDER), "Bearer nope")).toEqual({ status: 401, body: { error: "unauthorized" } });
    expect(await list(gid(ORDER), null)).toEqual({ status: 401, body: { error: "unauthorized" } });
    delete process.env.GATEWAY_SECRET;
    expect(await list(gid(ORDER))).toEqual({ status: 503, body: { error: "gateway-disabled" } });
  });

  it("writes nothing", async () => {
    await changeableSelf(q, ORDER);
    const before = await q(`SELECT (SELECT count(*) FROM method_changes)::int AS mc, (SELECT max(admission_seq) FROM return_submissions)::int AS seq`);
    await list(gid(ORDER));
    expect(await q(`SELECT (SELECT count(*) FROM method_changes)::int AS mc, (SELECT max(admission_seq) FROM return_submissions)::int AS seq`)).toEqual(before);
  });
});
