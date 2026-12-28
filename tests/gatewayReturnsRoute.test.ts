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
      body: [{ submissionId, method: "SELF", state: "accepted", amphoraReturnId: AMPHORA_RETURN(ORDER), amphoraOrderId: null, collection: null }],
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
    const [{ id: requestId }] = await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [CHANGE]);
    expect((await list(gid(ORDER))).body).toEqual([
      {
        submissionId,
        method: "AMPHORA",
        state: "accepted",
        amphoraReturnId: AMPHORA_RETURN(ORDER),
        amphoraOrderId: AMPHORA_ORDER(ORDER),
        // The change's collection request on the parcel: planned, its ask not sent yet.
        collection: { requestId, state: "planned", askTicketId: null, amphoraOrderId: AMPHORA_ORDER(ORDER), confirmedDate: null, owner: "method_change" },
      },
    ]);
  });

  describe("collection: the request on the submission's live parcel, by ids only", () => {
    /** A normal (AMPHORA-lane) request on the parcel, `planned`, frozen as the planner freezes it. */
    async function normalRequest(registrationId: string) {
      const [row] = await q(
        `INSERT INTO collection_requests (id, registration_id, order_id, owner, amphora_return_id, amphora_order_id, members)
         SELECT gen_random_uuid(), r.id, r.order_id, 'normal', r.amphora_return_id, 'SHP 77',
                (SELECT array_agg(m.id ORDER BY m.id) FROM return_shipments m WHERE m.registration_id = r.id AND m.cancelled_at IS NULL)
           FROM parcel_registrations r WHERE r.id = $1
         RETURNING id`,
        [registrationId]
      );
      return String(row.id);
    }
    const collectionOf = async () => (await list(gid(ORDER))).body[0].collection;

    it("a normal collection: planned → asked (the ticket the ask wrote on) → confirmed (its date) → invalidated (the date no longer stands)", async () => {
      const { registrationId } = await changeableSelf(q, ORDER);
      const requestId = await normalRequest(registrationId);
      const base = { requestId, amphoraOrderId: "SHP 77", owner: "normal" };
      expect(await collectionOf()).toEqual({ ...base, state: "planned", askTicketId: null, confirmedDate: null });
      await q(`UPDATE collection_requests SET state = 'asked', ticket_id = 'order SHP 77 API', asked_at = now() WHERE id = $1`, [requestId]);
      expect(await collectionOf()).toEqual({ ...base, state: "asked", askTicketId: "order SHP 77 API", confirmedDate: null });
      const { confirmRequest } = await import("./support/collectionFixture");
      await confirmRequest(q, requestId, "2027-01-12");
      expect(await collectionOf()).toEqual({ ...base, state: "confirmed", askTicketId: "order SHP 77 API", confirmedDate: "2027-01-12" });
      await q(`UPDATE collection_requests SET state = 'invalidated', invalidated_reason = 'cancelled', invalidated_at = now() WHERE id = $1`, [requestId]);
      expect(await collectionOf()).toEqual({ ...base, state: "invalidated", askTicketId: "order SHP 77 API", confirmedDate: null });
    });

    it("none on the parcel is null; a request on a parcel that is not live, or a shipment that left it, is not this submission's", async () => {
      const { registrationId, shipmentId } = await changeableSelf(q, ORDER);
      expect(await collectionOf()).toBeNull();
      await normalRequest(registrationId);
      expect(await collectionOf()).not.toBeNull();
      await q(`UPDATE return_shipments SET cancelled_at = now() WHERE id = $1`, [shipmentId]);
      expect(await collectionOf()).toBeNull();
      await q(`UPDATE return_shipments SET cancelled_at = NULL WHERE id = $1`, [shipmentId]);
      await q(`UPDATE parcel_registrations SET state = 'cancelled', cancelled_at = now() WHERE id = $1`, [registrationId]);
      expect(await collectionOf()).toBeNull();
    });

    it("a request on ANOTHER parcel of the same order is never this submission's (bound by registration id, not by order)", async () => {
      const { registrationId } = await changeableSelf(q, ORDER);
      const [{ id: other }] = await q(
        `INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin, amphora_return_id)
         SELECT 'es', 'order-record', gen_random_uuid(), order_id, 'lifecycle', 'RET other' FROM parcel_registrations WHERE id = $1 RETURNING id`,
        [registrationId]
      );
      await q(
        `INSERT INTO collection_requests (id, registration_id, order_id, owner, amphora_return_id, amphora_order_id, members)
         VALUES (gen_random_uuid(), $1, $2, 'normal', 'RET other', 'SHP 77', ARRAY[gen_random_uuid()])`,
        [other, ORDER]
      );
      expect(await collectionOf()).toBeNull();
    });

    // The multi-registration question, answered by the schema: a submission
    // has at most ONE shipment (return_shipments.submission_id UNIQUE), that
    // shipment names exactly ONE registration (registration_id NOT NULL, one
    // column), and a registration has at most ONE request, ever
    // (collection_requests_registration_uq). So an entry has at most one
    // collection and nothing is picked. These pin those invariants.
    it("the documented state and owner enums are exactly the migration's CHECK sets", async () => {
      const { COLLECTION_REQUEST_STATES, COLLECTION_REQUEST_OWNERS } = await import("@/lib/collection/states");
      const allowed = async (name: string) => {
        const [{ def }] = await q(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'collection_requests'::regclass AND conname = $1`,
          [name]
        );
        return Array.from(String(def).matchAll(/'([a-z_]+)'::text/g), (m) => m[1]).sort();
      };
      expect(await allowed("collection_requests_state_check")).toEqual([...COLLECTION_REQUEST_STATES].sort());
      expect(await allowed("collection_requests_owner_check")).toEqual([...COLLECTION_REQUEST_OWNERS].sort());
    });

    it("the schema allows one shipment per submission and one request per parcel: nothing to pick between", async () => {
      const { submissionId, registrationId } = await changeableSelf(q, ORDER);
      await expect(
        q(`INSERT INTO return_shipments (submission_id, order_id, method, registration_id) VALUES ($1, $2, 'SELF', $3)`, [submissionId, ORDER, registrationId])
      ).rejects.toThrow(/unique|duplicate/i);
      await normalRequest(registrationId);
      await expect(normalRequest(registrationId)).rejects.toThrow(/unique|duplicate/i);
    });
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
      `INSERT INTO return_submissions (email_locale, email_locale_basis, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents, owed_cents, residual_cents)
       VALUES ('es', 'request', $1, 'abandoned', 'agreed', 'refund', 'SELF', 0,0,0,0,0,0,0,0,0,0), ('es', 'request', $1, 'superseded', 'agreed', 'refund', 'SELF', 0,0,0,0,0,0,0,0,0,0)`,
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
