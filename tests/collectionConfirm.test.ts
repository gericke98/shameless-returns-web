import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_ORDER, changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// cm-plan N1 REV 2 R2-5/R2-6/R2-7 + REV 3 R3-a/R3-b on the REAL migrations
// (PGlite): confirmCollection is the ONE writer of a confirmed collection date,
// for a normal AMPHORA-lane request and a method change's alike. It reads
// Amphora's tickets on the request's FROZEN order before writing; every
// attempt is its own idempotent row naming an immutable observation; a
// confirmation writes the request and the confirmation onto the parcel's ONE
// `milestone:collection` notice (never a new key). The notice waits for that
// confirmation, its claim re-checks it and the target, and its outcome
// completes a method-change owner.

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
const sent = vi.hoisted(() => ({ messages: [] as any[], refuse: false }));
vi.mock("@/lib/server/postmark", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/postmark")>()),
  sendPostmark: async (m: any) => {
    if (sent.refuse) return { kind: "refused", code: 406, message: "inactive recipient" };
    sent.messages.push(m);
    return { kind: "accepted", messageId: `pm-${sent.messages.length}` };
  },
}));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
  wakeLifecycleForChange: async () => null,
}));

import { confirmCollection } from "@/lib/collection/confirm";
import { planCollectionStatement } from "@/lib/collection/plan";
import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { unplannedEffectsToRecover } from "@/lib/lifecycle/recovery";
import { longDate } from "@/lib/emails";
import { systemTarget, type VerifiedOrderId } from "@/lib/server/identity";
import { vid } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const KEY = (n: number) => `eeeeeeee-0000-4000-8000-00000000000${n}`;
const TICKET = `order ${AMPHORA_ORDER(ORDER)} API`;
const STAMP = "2026-12-04T10:15:00.123Z";
const mint = (orderId: string) => systemTarget(orderId, "test");

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  sent.messages.length = 0;
  sent.refuse = false;
  reads.length = 0;
});

/** The request's ask was sent on TICKET: the state confirm waits for. */
async function asked(requestId: string) {
  await q(
    `UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now(), request = '{}'::jsonb,
            outcome_at = now(), external_id = $2 WHERE collection_request_id = $1 AND kind = 'amphora_pickup'`,
    [requestId, TICKET]
  );
  await q(`UPDATE collection_requests SET state = 'asked', ticket_id = $2, asked_at = now() WHERE id = $1`, [requestId, TICKET]);
}

/** A normal AMPHORA-lane parcel whose request was asked. */
async function normalAsked() {
  const fixture = await changeableSelf(q, ORDER);
  await q(`UPDATE return_shipments SET method = 'AMPHORA' WHERE id = $1`, [fixture.shipmentId]);
  await q(`UPDATE return_submissions SET return_method = 'AMPHORA' WHERE id = $1`, [fixture.submissionId]);
  await q(`UPDATE parcel_registrations SET status = 'APROVED', amphora_order_id = $2 WHERE id = $1`, [fixture.registrationId, AMPHORA_ORDER(ORDER)]);
  const [[planned]] = await env.transact([
    planCollectionStatement({ owner: "normal", registration: sql`${fixture.registrationId}::uuid`, orderId: ORDER }),
  ]);
  const requestId = String(planned.request_id);
  await asked(requestId);
  return { ...fixture, requestId, noticeId: String(planned.notice_id) };
}

/** A method change whose ask was sent (the change `ticket_sent`, its request `asked`). */
async function changeAsked() {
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
  await q(`UPDATE method_changes SET state = 'approved' WHERE id = $1`, [CHANGE]);
  await q(`UPDATE method_changes SET state = 'ticket_sent', ticket_id = $2 WHERE id = $1`, [CHANGE, TICKET]);
  await q(`UPDATE return_submissions SET holder = NULL, holder_since = NULL, holder_method_change = NULL WHERE id = $1`, [fixture.submissionId]);
  const [req] = await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [CHANGE]);
  const requestId = String(req.id);
  await asked(requestId);
  const [notice] = await q(`SELECT id FROM shipment_effects WHERE collection_request_id = $1 AND kind = 'notify'`, [requestId]);
  return { ...fixture, requestId, noticeId: String(notice.id) };
}

const reads: string[] = [];
const amphoraSays = (over: Partial<{ entity: string; side: string; date: string; gap: string }> = {}) => async (orderId: string) => {
  reads.push(orderId);
  return [
    {
      gap: over.gap ?? TICKET,
      entity_id: over.entity ?? AMPHORA_ORDER(ORDER),
      scope: "order",
      is_closed: false,
      messages: [
        { date: "2026-12-03T09:00:00Z", side: "client", user: "hello@shamelesscollective.com", message: "please collect" },
        { date: over.date ?? STAMP, side: over.side ?? "amphora", user: "ops", message: "Recogida el 10/12" },
      ],
    },
  ];
};
const date = () => weekdayIn(7);
const attempt = (over: Record<string, string> = {}) => ({ date: date(), ticketId: TICKET, messageStamp: STAMP, by: "santi", ...over });
const requestRow = async (id: string) =>
  (await q(`SELECT state, to_char(confirmed_date, 'YYYY-MM-DD') AS confirmed_date, confirmation_id FROM collection_requests WHERE id = $1`, [id]))[0];
const notice = async (id: string) => (await q(`SELECT state, collection_confirmation_id FROM shipment_effects WHERE id = $1`, [id]))[0];
const changeRow = async () => (await q(`SELECT state, completion FROM method_changes WHERE id = $1`, [CHANGE]))[0];
const confirm = (requestId: string, key: number, over: Record<string, string> = {}, deps: any = { readTickets: amphoraSays() }) =>
  confirmCollection(mint, { confirmationId: KEY(key), requestId, request: attempt(over) }, deps);
const send = async (effectId: string) => (await dispatchEffect(mint(ORDER) as VerifiedOrderId, { effectId, orderId: ORDER })) as any;

describe("confirmCollection — a normal AMPHORA-lane request (R2-5)", () => {
  it("reads the FROZEN order's tickets, confirms the request, writes the confirmation onto the parcel's one notice, starts it", async () => {
    const { requestId, noticeId } = await normalAsked();
    const started: string[] = [];
    const out = await confirm(requestId, 1, {}, { readTickets: amphoraSays(), start: async (_j: unknown, id: string) => void started.push(id) });
    expect(out).toMatchObject({ kind: "answered", requestId, state: "confirmed", refusal: null, replayed: false });
    expect(reads).toEqual([AMPHORA_ORDER(ORDER)]);
    expect(await requestRow(requestId)).toEqual({ state: "confirmed", confirmed_date: date(), confirmation_id: KEY(1) });
    expect(await notice(noticeId)).toEqual({ state: "undispatched", collection_confirmation_id: KEY(1) });
    expect(started).toEqual([noticeId]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE command_key = 'milestone:collection'`)).toEqual([{ n: 1 }]);
  });

  it("the notice states the confirmed date WITHOUT a tracking number, and adds the number when the parcel has one", async () => {
    const a = await normalAsked();
    await confirm(a.requestId, 1);
    expect((await send(a.noticeId)).status).toBe("confirmed");
    expect(sent.messages).toHaveLength(1);
    expect(sent.messages[0].htmlBody).toContain(longDate("es", date()));
    expect(sent.messages[0].htmlBody).not.toMatch(/seguimiento|track the collection/i);
    expect(sent.messages[0].attachments.map((x: any) => x.ContentID)).toEqual(["embedded-image"]);

    await env.reset();
    sent.messages.length = 0;
    const b = await normalAsked();
    await q(`UPDATE parcel_registrations SET locator = 'JJD000123', carrier = 'UPS', carrier_url = NULL WHERE id = $1`, [b.registrationId]);
    await confirm(b.requestId, 2);
    expect((await send(b.noticeId)).status).toBe("confirmed");
    expect(sent.messages[0].htmlBody).toContain("JJD000123");
    expect(sent.messages[0].htmlBody).toContain(longDate("es", date()));
  });

  it("R3-b: before its request is confirmed the notice waits — dispatch answers waiting, recovery does not start it; after, both do", async () => {
    const { requestId, noticeId } = await normalAsked();
    await q(`UPDATE shipment_effects SET created_at = now() - interval '1 hour' WHERE id = $1`, [noticeId]);
    expect((await send(noticeId)).status).toBe("waiting");
    expect(await notice(noticeId)).toMatchObject({ state: "undispatched" });
    expect((await unplannedEffectsToRecover(50)).map((r) => r.effectId)).not.toContain(noticeId);
    await confirm(requestId, 1);
    expect((await unplannedEffectsToRecover(50)).map((r) => r.effectId)).toContain(noticeId);
  });

  it("R3-a: the notice's claim re-checks the target — a parcel whose Amphora return changed after the confirmation is withheld, nothing sent", async () => {
    const { requestId, noticeId, registrationId } = await normalAsked();
    await confirm(requestId, 1);
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 999' WHERE id = $1`, [registrationId]);
    expect((await send(noticeId)).status).toBe("withheld");
    expect(sent.messages).toEqual([]);
    expect((await notice(noticeId)).state).toBe("refused");
  });
});

describe("confirmCollection — attempts (R2-5)", () => {
  it("the same key replays the stored answer without reading Amphora; another body, or another request, under it is a conflict", async () => {
    const { requestId } = await normalAsked();
    await confirm(requestId, 1);
    reads.length = 0;
    expect(await confirm(requestId, 1)).toMatchObject({ kind: "answered", state: "confirmed", replayed: true });
    expect(reads).toEqual([]);
    expect(await confirm(requestId, 1, { by: "other" })).toEqual({ kind: "idempotency-conflict", confirmationId: KEY(1) });
    expect(await confirm("ffffffff-0000-4000-8000-000000000009", 1)).toEqual({ kind: "idempotency-conflict", confirmationId: KEY(1) });
    expect(await q(`SELECT count(*)::int AS n FROM collection_confirmations`)).toEqual([{ n: 1 }]);
  });

  it("one confirmed per request: a second confirmation under a new key is its own refused row; the date stays", async () => {
    const { requestId } = await normalAsked();
    await confirm(requestId, 1);
    expect(await confirm(requestId, 2, { date: weekdayIn(8) })).toMatchObject({ kind: "answered", state: "refused", refusal: "not-awaiting-confirmation" });
    expect((await requestRow(requestId)).confirmed_date).toBe(date());
  });

  it.each([
    ["ticket-mismatch", { ticketId: "order SHP 9 API" }, {}],
    ["ticket-not-on-order", {}, { entity: "SHP 1" }],
    ["message-not-found", { messageStamp: "2026-12-04T10:15:00Z" }, {}],
    ["message-not-found", {}, { side: "client" }],
    ["date-past", { date: "2020-01-02" }, {}],
  ] as const)("refused %s: recorded on its own row, nothing written on the request or the notice", async (refusal, req, amphora) => {
    const { requestId, noticeId } = await normalAsked();
    const out = await confirm(requestId, 3, req as any, { readTickets: amphoraSays(amphora as any) });
    expect(out).toMatchObject({ kind: "answered", state: "refused", refusal });
    expect((await requestRow(requestId)).state).toBe("asked");
    expect((await notice(noticeId)).collection_confirmation_id).toBeNull();
    expect(await q(`SELECT state, refusal FROM collection_confirmations WHERE id = $1`, [KEY(3)])).toEqual([{ state: "refused", refusal }]);
  });

  it("refused target-not-current: the request's frozen Amphora return is no longer the parcel's", async () => {
    const { requestId, registrationId } = await normalAsked();
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 999' WHERE id = $1`, [registrationId]);
    expect(await confirm(requestId, 1)).toMatchObject({ state: "refused", refusal: "target-not-current" });
    expect((await requestRow(requestId)).state).toBe("asked");
  });

  it("a request whose ask was not sent cannot be confirmed", async () => {
    const { requestId } = await normalAsked();
    await q(`UPDATE collection_requests SET state = 'planned', ticket_id = NULL, asked_at = NULL WHERE id = $1`, [requestId]);
    expect(await confirm(requestId, 4)).toMatchObject({ state: "refused", refusal: "not-awaiting-confirmation" });
  });

  it("Amphora unreadable: nothing written", async () => {
    const { requestId } = await normalAsked();
    const out = await confirm(requestId, 5, {}, {
      readTickets: async () => {
        throw new Error("ECONNRESET");
      },
    });
    expect(out.kind).toBe("unavailable");
    expect(await q(`SELECT count(*)::int AS n FROM collection_confirmations`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM collection_observations`)).toEqual([{ n: 0 }]);
  });

  it("bad input and unknown requests are answered without a write", async () => {
    expect((await confirmCollection(mint, { confirmationId: "x", requestId: CHANGE, request: attempt() })).kind).toBe("invalid");
    expect((await confirmCollection(mint, { confirmationId: KEY(6), requestId: CHANGE, request: attempt({ date: "2026-02-30" }) })).kind).toBe("invalid");
    expect(await confirm(CHANGE, 6)).toEqual({ kind: "not-found" });
  });
});

// K5, keyed by the request: Amphora's message `date` + side is not a
// guaranteed identity. Confirm snapshots the ticket's Amphora-side messages
// into an immutable observation; the stamp selects within it; two at one
// stamp refuse — never a pick.
describe("K5 on the request: an immutable observation; ambiguity refuses", () => {
  const twoAtOneStamp = (order: "refuse-first" | "confirm-first") => async (orderId: string) => {
    reads.push(orderId);
    const refuse = { date: STAMP, side: "amphora", user: "ops", message: "No podemos recoger en esa dirección" };
    const ok = { date: STAMP, side: "amphora", user: "ops", message: "Recogida el 10/12" };
    return [{ gap: TICKET, entity_id: AMPHORA_ORDER(ORDER), scope: "order", is_closed: false, messages: order === "refuse-first" ? [refuse, ok] : [ok, refuse] }];
  };

  for (const order of ["refuse-first", "confirm-first"] as const) {
    it(`two Amphora messages at one stamp (${order}) → refused message-ambiguous, nothing confirmed, both bodies observed`, async () => {
      const { requestId } = await normalAsked();
      expect(await confirm(requestId, 1, {}, { readTickets: twoAtOneStamp(order) })).toMatchObject({ state: "refused", refusal: "message-ambiguous" });
      expect((await requestRow(requestId)).state).toBe("asked");
      const [a] = await q(`SELECT observation_id, evidence FROM collection_confirmations WHERE id = $1`, [KEY(1)]);
      expect(a.evidence.message).toBeNull();
      const [obs] = await q(`SELECT collection_request_id, amphora_order_id, ticket_id, messages FROM collection_observations WHERE id = $1`, [a.observation_id]);
      expect(obs).toMatchObject({ collection_request_id: requestId, amphora_order_id: AMPHORA_ORDER(ORDER), ticket_id: TICKET });
      expect(obs.messages.map((m: any) => m.message).sort()).toEqual(["No podemos recoger en esa dirección", "Recogida el 10/12"]);
    });
  }

  it("a unique stamp: the attempt names the observation; the evidence is the matched message's body; observations are immutable", async () => {
    const { requestId } = await normalAsked();
    await confirm(requestId, 1);
    const [a] = await q(`SELECT state, observation_id, evidence FROM collection_confirmations WHERE id = $1`, [KEY(1)]);
    expect(a.state).toBe("confirmed");
    const [obs] = await q(`SELECT messages FROM collection_observations WHERE id = $1`, [a.observation_id]);
    expect(obs.messages).toEqual([{ date: STAMP, side: "amphora", user: "ops", message: "Recogida el 10/12" }]);
    expect(a.evidence.message).toEqual({ date: STAMP, side: "amphora", user: "ops", message: "Recogida el 10/12" });
    await expect(q(`UPDATE collection_observations SET messages = '[]'::jsonb`)).rejects.toThrow(/collection_observations are immutable/);
    await expect(q(`UPDATE collection_confirmations SET observation_id = NULL`)).rejects.toThrow(/collection_confirmations_observation_check/);
  });
});

describe("a method change's request: the change moves with it, and completes from its notice's outcome (R2-6)", () => {
  it("confirm: change ticket_sent → confirmed in the same transaction; the notice's send makes it done (notice-sent)", async () => {
    const { requestId, noticeId } = await changeAsked();
    expect(await confirm(requestId, 1)).toMatchObject({ state: "confirmed" });
    expect(await changeRow()).toEqual({ state: "confirmed", completion: null });
    expect((await send(noticeId)).status).toBe("confirmed");
    expect(sent.messages).toHaveLength(1);
    expect(await changeRow()).toEqual({ state: "done", completion: "notice-sent" });
  });

  it("the customer already heard of a later milestone: the notice is withheld and the change is done (superseded-by-journey)", async () => {
    const { requestId, noticeId, registrationId } = await changeAsked();
    await confirm(requestId, 1);
    await q(
      `INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, state, claim_token, dispatched_at, outcome_at, request)
       VALUES ($1, $2, 'notify', 'milestone:in_transit', 'confirmed', gen_random_uuid(), now(), now(), '{}'::jsonb)`,
      [registrationId, ORDER]
    );
    expect((await send(noticeId)).status).toBe("withheld");
    expect(sent.messages).toEqual([]);
    expect(await changeRow()).toEqual({ state: "done", completion: "superseded-by-journey" });
  });

  it("the notice was already sent before the confirmation (historical): confirm plans nothing and the change is done (already-notified)", async () => {
    const { requestId, noticeId } = await changeAsked();
    await q(`UPDATE shipment_effects SET state = 'historical', outcome_at = now(), evidence = '{"cutover":"sent before the lifecycle"}'::jsonb WHERE id = $1`, [noticeId]);
    const started: string[] = [];
    await confirm(requestId, 1, {}, { readTickets: amphoraSays(), start: async (_j: unknown, id: string) => void started.push(id) });
    expect(started).toEqual([]);
    expect(await changeRow()).toEqual({ state: "done", completion: "already-notified" });
    expect((await notice(noticeId)).state).toBe("historical");
  });

  it("the provider refuses the notice: the change stays confirmed (the effect's own alert reports it)", async () => {
    const { requestId, noticeId } = await changeAsked();
    await confirm(requestId, 1);
    sent.refuse = true;
    expect((await send(noticeId)).status).toBe("rejected");
    expect(await changeRow()).toEqual({ state: "confirmed", completion: null });
  });

  it("a change no longer ticket_sent cannot be confirmed through its request", async () => {
    const { requestId } = await changeAsked();
    await q(`UPDATE method_changes SET state = 'approved' WHERE id = $1`, [CHANGE]);
    expect(await confirm(requestId, 1)).toMatchObject({ state: "refused", refusal: "not-awaiting-confirmation" });
  });
});
