import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_ORDER, AMPHORA_RETURN, changeableSelf, exactlyIn, pendingRecord, saturdayIn, weekdayIn } from "./support/methodChangeFixture";
import { vid } from "./support/verified";

// Change-method B2 — the request (C1, C2 + R2-6, C3 + R2-4, C4, R2-8, R2-9,
// R3-5, R3-8 items 2/3/4/7). Real SQL in PGlite: the decision is the SQL
// expression under the locks, the answer is the row the same transaction
// wrote, a deduct commits C4 in that transaction, a pay link waits.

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
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const OTHER = "dddddddd-0000-4000-8000-000000000002";

beforeAll(() => env.ready);
beforeEach(() => env.reset());

const pending = (orderId = ORDER, over: Record<string, unknown> = {}) => async () => [pendingRecord(orderId, over)];

/** The request the preview's numbers make. */
function body(over: Partial<Record<string, any>> = {}, expected: Partial<Record<string, any>> = {}) {
  return {
    method: "AMPHORA" as const,
    pickupDate: weekdayIn(6),
    reason: "customer cannot get to a drop-off point",
    expectedState: { method: "SELF", state: "accepted" },
    expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct" as const, amountCents: 0, ...expected },
    ...over,
  };
}

async function request(submissionId: string, b: any = body(), opts: { id?: string; readAmphora?: any; after?: any } = {}) {
  const { requestMethodChange } = await import("@/lib/methodChange/request");
  return requestMethodChange(
    vid,
    { changeId: opts.id ?? CHANGE, submissionId, request: b, requestedBy: "gateway:a1" },
    { readAmphora: opts.readAmphora ?? pending(), after: opts.after ?? (async () => {}) }
  );
}

const refusalOf = (out: any) => (out.kind === "answered" ? out.change.refusal : out.kind);

describe("preview (R3-8 item 2)", () => {
  it("a free SELF return: deduct the 500 return leg; agreement version and EUR; writes nothing", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const { previewMethodChange } = await import("@/lib/methodChange/request");
    const out = await previewMethodChange(submissionId, { method: "AMPHORA", pickupDate: weekdayIn(6) }, { readAmphora: pending() });
    expect(out).toEqual({
      kind: "preview", eligible: true, refusal: null, agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500,
      settlement: "deduct", amountCents: 0, currency: "EUR",
    });
    expect(await q(`SELECT count(*)::int AS n FROM method_changes`)).toEqual([{ n: 0 }]);
  });

  it("a paid exchange: the Stripe charge rises 3000 → 3500, a 500 pay link (R2-4)", async () => {
    const { submissionId } = await changeableSelf(q, ORDER, { paid: true });
    const { previewMethodChange } = await import("@/lib/methodChange/request");
    const out: any = await previewMethodChange(submissionId, { method: "AMPHORA", pickupDate: weekdayIn(6) }, { readAmphora: pending() });
    expect(out).toMatchObject({ eligible: true, settlement: "pay-link", amountCents: 500, oldChargedFeeCents: 0, newChargedFeeCents: 500 });
  });
});

describe("a deduction commits C4 in the deciding transaction", () => {
  it("rewrites the agreement, switches the lane, holds the return, inserts the change's effects and its wake", async () => {
    const { submissionId, shipmentId, registrationId } = await changeableSelf(q, ORDER);
    const after = vi.fn(async () => {});
    const out: any = await request(submissionId, body(), { after });
    expect(out).toMatchObject({ kind: "answered", replayed: false, change: { id: CHANGE, state: "committed", refusal: null, terminal: false, settlement: "deduct", amountCents: 0 } });
    expect(after).toHaveBeenCalledTimes(1);

    const [s] = await q(`SELECT return_method, holder, holder_method_change, charged_fee_cents, owed_cents, net_cents, admission_seq FROM return_submissions WHERE id = $1`, [submissionId]);
    expect(s).toEqual({ return_method: "AMPHORA", holder: "method_change", holder_method_change: CHANGE, charged_fee_cents: 500, owed_cents: 7500, net_cents: 7500, admission_seq: 1 });
    expect(await q(`SELECT sum(pay_cents)::int AS pay FROM submission_lines WHERE submission_id = $1`, [submissionId])).toEqual([{ pay: 7500 }]);
    expect(await q(`SELECT method FROM return_shipments WHERE id = $1`, [shipmentId])).toEqual([{ method: "AMPHORA" }]);
    expect(await q(`SELECT kind, command_key, state FROM shipment_effects WHERE method_change_id = $1 ORDER BY kind`, [CHANGE])).toEqual([
      { kind: "amphora_approve", command_key: `collection:${CHANGE}`, state: "undispatched" },
      { kind: "notify", command_key: `collection-arranging:${CHANGE}`, state: "undispatched" },
    ]);
    // cm-plan N1: the parcel's collection request, owned by the change (frozen ids and date), with its
    // ask and the parcel's one booked notice — the parcel's effects, not the change's.
    const [req] = await q(
      `SELECT id, registration_id, owner, state, amphora_return_id, amphora_order_id, members, to_char(requested_date, 'YYYY-MM-DD') AS requested_date
         FROM collection_requests WHERE method_change_id = $1`,
      [CHANGE]
    );
    expect(req).toMatchObject({
      registration_id: registrationId, owner: "method_change", state: "planned",
      amphora_return_id: AMPHORA_RETURN(ORDER), amphora_order_id: AMPHORA_ORDER(ORDER), members: [shipmentId], requested_date: weekdayIn(6),
    });
    expect(await q(`SELECT kind, command_key, state, registration_id FROM shipment_effects WHERE collection_request_id = $1 ORDER BY kind`, [req.id])).toEqual([
      { kind: "amphora_pickup", command_key: `collection-ask:${req.id}`, state: "undispatched", registration_id: registrationId },
      { kind: "notify", command_key: "milestone:collection", state: "undispatched", registration_id: registrationId },
    ]);
    expect(await q(`SELECT submission_id, delivered_at FROM lifecycle_wakes WHERE method_change_id = $1`, [CHANGE])).toEqual([{ submission_id: submissionId, delivered_at: null }]);
    const [c] = await q(`SELECT shipment_id, registration_id, amphora_return_id, amphora_order_id, agreement_version, request FROM method_changes WHERE id = $1`, [CHANGE]);
    expect(c).toMatchObject({ shipment_id: shipmentId, registration_id: registrationId, amphora_return_id: AMPHORA_RETURN(ORDER), amphora_order_id: AMPHORA_ORDER(ORDER), agreement_version: 0 });
    expect(c.request).toMatchObject({ method: "AMPHORA", requestedBy: "gateway:a1", expected: { settlement: "deduct" } });
  });

  it("an unclaimed reminder is superseded with the lane switch (R2-9)", async () => {
    const { submissionId, shipmentId } = await changeableSelf(q, ORDER);
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, 'notify', 'reminder')`, [shipmentId]);
    await request(submissionId);
    expect(await q(`SELECT state, last_error FROM shipment_effects WHERE shipment_id = $1 AND command_key = 'reminder'`, [shipmentId])).toEqual([
      { state: "superseded", last_error: `method change ${CHANGE}` },
    ]);
  });
});

describe("replay and conflict under one id (R3-8 items 3/4)", () => {
  it("the same request answers the stored row; nothing is written twice", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await request(submissionId);
    const again: any = await request(submissionId);
    expect(again).toMatchObject({ kind: "answered", replayed: true, change: { state: "committed" } });
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE method_change_id = $1`, [CHANGE])).toEqual([{ n: 2 }]);
    expect(await q(`SELECT count(*)::int AS n FROM collection_requests WHERE method_change_id = $1`, [CHANGE])).toEqual([{ n: 1 }]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects e JOIN collection_requests c ON c.id = e.collection_request_id WHERE c.method_change_id = $1`, [CHANGE])).toEqual([{ n: 2 }]);
    expect(await q(`SELECT admission_seq FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ admission_seq: 1 }]);
  });

  it("a refusal replays as the same refusal, even once the return became eligible", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect(refusalOf(await request(submissionId, body({ pickupDate: exactlyIn(1) })))).toBe("pickup-too-soon");
    expect(refusalOf(await request(submissionId, body({ pickupDate: exactlyIn(1) })))).toBe("pickup-too-soon");
    expect(await q(`SELECT return_method FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ return_method: "SELF" }]);
  });

  it("another request under the same id is idempotency-conflict, and the stored row is unchanged", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await request(submissionId);
    expect(await request(submissionId, body({ reason: "something else" }))).toEqual({ kind: "idempotency-conflict", changeId: CHANGE });
    expect(await q(`SELECT request->>'reason' AS reason FROM method_changes WHERE id = $1`, [CHANGE])).toEqual([{ reason: "customer cannot get to a drop-off point" }]);
  });
});

describe("a pay link waits for its money (R2-3)", () => {
  it("awaiting_payment with its pay-link email effect; the agreement, lane and holder untouched", async () => {
    const { submissionId, shipmentId } = await changeableSelf(q, ORDER, { paid: true });
    const out: any = await request(submissionId, body({}, { settlement: "pay-link", amountCents: 500 }));
    expect(out.change).toMatchObject({ state: "awaiting_payment", settlement: "pay-link", amountCents: 500, payUrl: null, terminal: false });
    expect(await q(`SELECT return_method, holder, admission_seq FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([
      { return_method: "SELF", holder: null, admission_seq: 0 },
    ]);
    expect(await q(`SELECT kind, command_key FROM shipment_effects WHERE method_change_id = $1`, [CHANGE])).toEqual([
      { kind: "notify", command_key: `pay-link:${CHANGE}` },
    ]);
    expect(await q(`SELECT method FROM return_shipments WHERE id = $1`, [shipmentId])).toEqual([{ method: "SELF" }]);
    expect(await q(`SELECT count(*)::int AS n FROM lifecycle_wakes`)).toEqual([{ n: 0 }]);
  });
});

describe("every refusal is persisted with the request, nothing else written (C2, R2-9, R3-8)", () => {
  const refuses = async (code: string, setup: (ids: Awaited<ReturnType<typeof changeableSelf>>) => Promise<any>, opts: { paid?: boolean } = {}) => {
    const ids = await changeableSelf(q, ORDER, opts);
    const out: any = (await setup(ids)) ?? (await request(ids.submissionId));
    expect(refusalOf(out)).toBe(code);
    expect(out.change).toMatchObject({ state: "refused", terminal: true });
    const [s] = await q(`SELECT return_method, admission_seq FROM return_submissions WHERE id = $1`, [ids.submissionId]);
    expect(s.return_method).toBe(code === "not-self" ? "AMPHORA" : "SELF");
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE method_change_id = $1`, [CHANGE])).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM lifecycle_wakes`)).toEqual([{ n: 0 }]);
  };

  it("not-accepted", () => refuses("not-accepted", async ({ submissionId }) => {
    await q(`UPDATE return_submissions SET state = 'processing' WHERE id = $1`, [submissionId]);
  }));
  it("not-self", () => refuses("not-self", async ({ submissionId }) => {
    await q(`UPDATE return_submissions SET return_method = 'AMPHORA' WHERE id = $1`, [submissionId]);
  }));
  it("held", () => refuses("held", async ({ submissionId }) => {
    await q(`UPDATE return_submissions SET holder = 'manual', holder_since = now() WHERE id = $1`, [submissionId]);
  }));
  it("settlement-started", () => refuses("settlement-started", async ({ submissionId }) => {
    await q(`INSERT INTO settlement_operations (id, submission_id, kind, scope_key, request) VALUES (gen_random_uuid(), $1, 'process_refund', $2, '{}'::jsonb)`, [submissionId, `money:${submissionId}:1`]);
  }));
  it("change-in-progress", () => refuses("change-in-progress", async ({ submissionId }) => {
    await request(submissionId, body({}, { settlement: "pay-link", amountCents: 500 }), { id: OTHER });
  }, { paid: true }));
  it("parcel-not-live", () => refuses("parcel-not-live", async ({ registrationId }) => {
    await q(`UPDATE parcel_registrations SET state = 'cancelled', cancelled_at = now() WHERE id = $1`, [registrationId]);
  }));
  it("not-registered", () => refuses("not-registered", async ({ shipmentId }) => {
    await q(`UPDATE shipment_effects SET state = 'unknown' WHERE shipment_id = $1 AND kind = 'amphora_create'`, [shipmentId]);
  }));
  it("shared-parcel", () => refuses("shared-parcel", async ({ registrationId }) => {
    const [{ id }] = await q(
      `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, processing_at, accepted_at, payment_provenance)
       VALUES ($1, 'accepted', 'agreed', 'refund', 'SELF', 0,0,0,0,0,0,0,0,0,0, now(), now(), 'free') RETURNING id`, [ORDER]);
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by) VALUES ($1, $2, $3, 'lifecycle')`, [registrationId, id, ORDER]);
    await q(`INSERT INTO return_shipments (submission_id, order_id, method, registration_id) VALUES ($1, $2, 'SELF', $3)`, [id, ORDER, registrationId]);
  }));
  it("membership-changed: the parcel's Amphora return changed between the read and the lock (R2-8)", () => refuses("membership-changed", async ({ submissionId, registrationId }) =>
    request(submissionId, body(), {
      readAmphora: async () => {
        await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 999' WHERE id = $1`, [registrationId]);
        return [pendingRecord(ORDER)];
      },
    })));
  it("collection-already-requested: the parcel already has a collection request, terminal or not (cm-plan N1 R2-2)", () =>
    refuses("collection-already-requested", async ({ registrationId, shipmentId }) => {
      await q(
        `INSERT INTO collection_requests (id, registration_id, order_id, owner, amphora_return_id, amphora_order_id, members, state, failure)
         VALUES (gen_random_uuid(), $1, $2, 'normal', 'RET 1', 'SHP 1', ARRAY[$3::uuid], 'failed', 'ask-refused')`,
        [registrationId, ORDER, shipmentId]
      );
    }));
  it("parcel-moving: a tracking number under review (R2-6)", () => refuses("parcel-moving", async ({ shipmentId }) => {
    await q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state) VALUES ($1, 'NX1', 'NACEX', 'u', 'submitted')`, [shipmentId]);
  }));
  it("self-notice-in-flight: the instructions email is being sent (R2-9)", () => refuses("self-notice-in-flight", async ({ shipmentId }) => {
    await q(`UPDATE shipment_effects SET state = 'dispatched', outcome_at = NULL WHERE shipment_id = $1 AND command_key = 'instructions'`, [shipmentId]);
  }));
  it("amphora-not-pending: Amphora already approved it", () => refuses("amphora-not-pending", async ({ submissionId }) =>
    request(submissionId, body(), { readAmphora: pending(ORDER, { internal_status: "APROVED" }) })));
  it("amphora-not-pending: Amphora has no order for it (no ticket target)", () => refuses("amphora-not-pending", async ({ submissionId }) =>
    request(submissionId, body(), { readAmphora: pending(ORDER, { order_id: null }) })));
  it("state-changed", () => refuses("state-changed", async ({ submissionId }) =>
    request(submissionId, body({ expectedState: { method: "SELF", state: "processing" } }))));
  it("price-changed: the caller was shown other money", () => refuses("price-changed", async ({ submissionId }) =>
    request(submissionId, body({}, { newChargedFeeCents: 400 }))));
  it("price-changed: the agreement moved between the read and the lock (R2-1)", () => refuses("price-changed", async ({ submissionId }) =>
    request(submissionId, body(), {
      readAmphora: async () => {
        await q(`UPDATE return_submissions SET admission_seq = admission_seq + 1 WHERE id = $1`, [submissionId]);
        return [pendingRecord(ORDER)];
      },
    })));
  it("pickup-too-soon", () => refuses("pickup-too-soon", async ({ submissionId }) => request(submissionId, body({ pickupDate: exactlyIn(2) }))));
  it("pickup-too-soon-for-pay-link", () => refuses("pickup-too-soon-for-pay-link", async ({ submissionId }) =>
    request(submissionId, body({ pickupDate: exactlyIn(3) }, { settlement: "pay-link", amountCents: 500 })), { paid: true }));
  it("pickup-weekend", () => refuses("pickup-weekend", async ({ submissionId }) => request(submissionId, body({ pickupDate: saturdayIn(5) }))));
});

describe("answers that decide nothing write nothing", () => {
  it("an Amphora read that fails is unavailable; the same id may ask again", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const out = await request(submissionId, body(), { readAmphora: async () => { throw new Error("socket hang up"); } });
    expect(out).toMatchObject({ kind: "unavailable" });
    expect(await q(`SELECT count(*)::int AS n FROM method_changes`)).toEqual([{ n: 0 }]);
    expect(await request(submissionId)).toMatchObject({ kind: "answered", change: { state: "committed" } });
  });

  it("an unknown submission is not-found; a malformed request is invalid", async () => {
    expect(await request("99999999-9999-4999-8999-999999999999")).toEqual({ kind: "not-found" });
    const { submissionId } = await changeableSelf(q, ORDER);
    expect(await request(submissionId, body({ pickupDate: "2026-02-30" }))).toMatchObject({ kind: "invalid" });
    expect(await request(submissionId, body({ method: "CORREOS" }))).toMatchObject({ kind: "invalid" });
    expect(await q(`SELECT count(*)::int AS n FROM method_changes`)).toEqual([{ n: 0 }]);
  });
});

describe("the refusal enum (R3-8 item 3)", () => {
  it("is closed: every code the SQL can answer is in the union", async () => {
    const { readFileSync } = await import("node:fs");
    const { METHOD_CHANGE_REFUSALS } = await import("@/lib/methodChange/refusals");
    const sqlCodes = Array.from(readFileSync("lib/methodChange/eligibility.ts", "utf8").matchAll(/THEN '([a-z-]+)'/g)).map((m) => m[1]);
    expect(sqlCodes.length).toBeGreaterThan(10);
    for (const code of sqlCodes) expect(METHOD_CHANGE_REFUSALS).toContain(code);
    expect([...new Set(sqlCodes)].sort()).toEqual([...METHOD_CHANGE_REFUSALS].sort());
  });
});

describe("one ask per parcel, ever (cm-plan N1 R2-2)", () => {
  // A live earlier change answers change-in-progress first; a finished one leaves the parcel's request as the guard.
  const expected: Record<string, string> = {
    approved: "change-in-progress", ticket_sent: "change-in-progress", failed: "collection-already-requested", done: "collection-already-requested",
  };
  for (const state of Object.keys(expected)) {
    it(`an earlier change in ${state}: a second change is refused ${expected[state]} and plans no second request or ask`, async () => {
      const { submissionId } = await changeableSelf(q, ORDER);
      expect(((await request(submissionId, body(), { id: OTHER })) as any).change.state).toBe("committed");
      await q(
        `UPDATE method_changes SET state = $2,
                ticket_id = CASE WHEN $2 IN ('ticket_sent', 'done') THEN 't' END,
                failure = CASE WHEN $2 = 'failed' THEN 'effect-refused' END,
                confirmed_date = CASE WHEN $2 = 'done' THEN current_date + 7 END, confirmed_by = CASE WHEN $2 = 'done' THEN 's' END,
                confirmation_evidence = CASE WHEN $2 = 'done' THEN '{}'::jsonb END, ticket_message_id = CASE WHEN $2 = 'done' THEN 'm' END,
                confirmed_at = CASE WHEN $2 = 'done' THEN now() END
          WHERE id = $1`,
        [OTHER, state]
      );
      // Whatever an operator did to the lane and the hold since, the parcel's request is the guard.
      await q(`UPDATE return_submissions SET return_method = 'SELF', holder = NULL, holder_method_change = NULL, holder_since = NULL WHERE id = $1`, [submissionId]);
      const out: any = await request(submissionId, body({}, { agreementVersion: 1 }));
      expect(refusalOf(out)).toBe(expected[state]);
      expect(await q(`SELECT count(*)::int AS n FROM collection_requests`)).toEqual([{ n: 1 }]);
      expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE kind = 'amphora_pickup'`)).toEqual([{ n: 1 }]);
      expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE command_key = 'milestone:collection'`)).toEqual([{ n: 1 }]);
    });
  }
});
