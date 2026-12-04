import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_ORDER, changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// Change-method B2 section 6 on the REAL migrations (PGlite): the one writer
// of a confirmed collection date (lib/methodChange/confirm.ts). It reads
// Amphora's tickets on the change's FROZEN order before writing; every
// attempt is its own idempotent row; a confirmation writes the date and
// inserts the "booked" email — nothing else ever inserts it.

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
const sent = vi.hoisted(() => ({ messages: [] as any[] }));
vi.mock("@/lib/server/postmark", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/postmark")>()),
  sendPostmark: async (m: any) => {
    sent.messages.push(m);
    return { kind: "accepted", messageId: `pm-${sent.messages.length}` };
  },
}));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
}));

import { confirmMethodChange } from "@/lib/methodChange/confirm";
import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { longDate } from "@/lib/emails";
import { systemTarget } from "@/lib/server/identity";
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
});

/** A change whose pickup ticket was sent (the state confirm waits for). */
async function ticketSent() {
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
  return fixture;
}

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
const reads: string[] = [];
const date = () => weekdayIn(7);
const request = (over: Record<string, string> = {}) => ({ date: date(), ticketId: TICKET, ticketMessageId: STAMP, by: "santi", ...over });
const change = async () => (await q(`SELECT state, to_char(confirmed_date, 'YYYY-MM-DD') AS confirmed_date, confirmed_by, ticket_message_id FROM method_changes WHERE id = $1`, [CHANGE]))[0];
const booked = () => q(`SELECT state FROM shipment_effects WHERE method_change_id = $1 AND command_key = $2`, [CHANGE, `collection-booked:${CHANGE}`]);

describe("confirmMethodChange (R3-3, R3-8 item 6)", () => {
  beforeEach(() => {
    reads.length = 0;
  });

  it("reads the FROZEN order's tickets, then writes the date, who, the message, and inserts the booked email once", async () => {
    await ticketSent();
    const started: string[] = [];
    const out = await confirmMethodChange(mint, { confirmationId: KEY(1), changeId: CHANGE, request: request() }, {
      readTickets: amphoraSays(),
      start: async (_j, id) => void started.push(id),
    });
    expect(out).toMatchObject({ kind: "answered", state: "confirmed", refusal: null, replayed: false });
    expect(reads).toEqual([AMPHORA_ORDER(ORDER)]);
    expect(await change()).toEqual({ state: "confirmed", confirmed_date: date(), confirmed_by: "santi", ticket_message_id: STAMP });
    expect(await booked()).toEqual([{ state: "undispatched" }]);
    expect(started).toHaveLength(1);
    const [row] = await q(`SELECT state, evidence FROM method_change_confirmations WHERE id = $1`, [KEY(1)]);
    expect(row.state).toBe("confirmed");
    expect(row.evidence.message).toMatchObject({ date: STAMP, side: "amphora" });
  });

  it("the same key replays the stored answer without reading Amphora; another request under it is a conflict", async () => {
    await ticketSent();
    await confirmMethodChange(mint, { confirmationId: KEY(1), changeId: CHANGE, request: request() }, { readTickets: amphoraSays() });
    reads.length = 0;
    expect(await confirmMethodChange(mint, { confirmationId: KEY(1), changeId: CHANGE, request: request() }, { readTickets: amphoraSays() })).toMatchObject({
      kind: "answered",
      state: "confirmed",
      replayed: true,
    });
    expect(reads).toEqual([]);
    expect(await confirmMethodChange(mint, { confirmationId: KEY(1), changeId: CHANGE, request: request({ by: "other" }) }, { readTickets: amphoraSays() })).toEqual({
      kind: "idempotency-conflict",
      confirmationId: KEY(1),
    });
    expect(await booked()).toHaveLength(1);
  });

  it("a second confirmation under a new key is its own refused row; the date and the email stay", async () => {
    await ticketSent();
    await confirmMethodChange(mint, { confirmationId: KEY(1), changeId: CHANGE, request: request() }, { readTickets: amphoraSays() });
    const out = await confirmMethodChange(mint, { confirmationId: KEY(2), changeId: CHANGE, request: request({ date: weekdayIn(8) }) }, { readTickets: amphoraSays() });
    expect(out).toMatchObject({ kind: "answered", state: "refused", refusal: "not-awaiting-confirmation" });
    expect((await change()).confirmed_date).toBe(date());
    expect(await booked()).toHaveLength(1);
  });

  it.each([
    ["ticket-mismatch", { ticketId: "order SHP 9 API" }, {}],
    ["ticket-not-on-order", {}, { entity: "SHP 1" }],
    ["message-not-found", { ticketMessageId: "2026-12-04T10:15:00Z" }, {}],
    ["message-not-found", {}, { side: "client" }],
    ["date-past", { date: "2020-01-02" }, {}],
  ] as const)("refused %s: recorded on its own row, nothing written on the change", async (refusal, req, amphora) => {
    await ticketSent();
    const out = await confirmMethodChange(mint, { confirmationId: KEY(3), changeId: CHANGE, request: request(req as any) }, { readTickets: amphoraSays(amphora as any) });
    expect(out).toMatchObject({ kind: "answered", state: "refused", refusal });
    expect((await change()).state).toBe("ticket_sent");
    expect(await booked()).toEqual([]);
    expect(await q(`SELECT state, refusal FROM method_change_confirmations WHERE id = $1`, [KEY(3)])).toEqual([{ state: "refused", refusal }]);
  });

  it("a change that never sent its ticket cannot be confirmed", async () => {
    await ticketSent();
    await q(`UPDATE method_changes SET state = 'approved', ticket_id = NULL WHERE id = $1`, [CHANGE]);
    const out = await confirmMethodChange(mint, { confirmationId: KEY(4), changeId: CHANGE, request: request() }, { readTickets: amphoraSays() });
    expect(out).toMatchObject({ kind: "answered", state: "refused", refusal: "not-awaiting-confirmation" });
  });

  it("Amphora unreadable: nothing written, no row", async () => {
    await ticketSent();
    const out = await confirmMethodChange(mint, { confirmationId: KEY(5), changeId: CHANGE, request: request() }, {
      readTickets: async () => {
        throw new Error("ECONNRESET");
      },
    });
    expect(out.kind).toBe("unavailable");
    expect(await q(`SELECT count(*)::int AS n FROM method_change_confirmations`)).toEqual([{ n: 0 }]);
    expect((await change()).state).toBe("ticket_sent");
  });

  it("bad input and unknown changes are answered without a write", async () => {
    expect((await confirmMethodChange(mint, { confirmationId: "x", changeId: CHANGE, request: request() })).kind).toBe("invalid");
    expect((await confirmMethodChange(mint, { confirmationId: KEY(6), changeId: CHANGE, request: request({ date: "2026-02-30" }) })).kind).toBe("invalid");
    expect(await confirmMethodChange(mint, { confirmationId: KEY(6), changeId: CHANGE, request: request() }, { readTickets: amphoraSays() })).toEqual({ kind: "not-found" });
  });

  it("the booked email states the CONFIRMED date, and its send makes the change done", async () => {
    await ticketSent();
    sent.messages.length = 0;
    await confirmMethodChange(mint, { confirmationId: KEY(7), changeId: CHANGE, request: request() }, { readTickets: amphoraSays(), start: async () => {} });
    const [email] = await q(`SELECT id FROM shipment_effects WHERE command_key = $1`, [`collection-booked:${CHANGE}`]);
    expect(((await dispatchEffect(mint(ORDER), { effectId: String(email.id), orderId: ORDER })) as any).status).toBe("confirmed");
    expect(sent.messages).toHaveLength(1);
    expect(sent.messages[0].htmlBody).toContain(longDate("es", date()));
    expect((await change()).state).toBe("done");
  });
});

// Codex code review 283822e, finding 5 / K5 (cm-plan, binding): Amphora's
// message `date` + side is not a guaranteed identity. Confirm snapshots the
// ticket's Amphora-side messages into an immutable, locally identified
// observation (method_change_observations: our id, full bodies, read time);
// the attestation names that observation and the message date; two
// Amphora-side messages with that date in the observation → refused
// `message-ambiguous`, never a pick. The stored evidence is the matched body.
describe("K5: the confirmation names an immutable observation; ambiguity refuses", () => {
  const twoAtOneStamp = (order: "refuse-first" | "confirm-first") => async (orderId: string) => {
    reads.push(orderId);
    const refuse = { date: STAMP, side: "amphora", user: "ops", message: "No podemos recoger en esa dirección" };
    const confirm = { date: STAMP, side: "amphora", user: "ops", message: "Recogida el 10/12" };
    return [{ gap: TICKET, entity_id: AMPHORA_ORDER(ORDER), scope: "order", is_closed: false, messages: order === "refuse-first" ? [refuse, confirm] : [confirm, refuse] }];
  };

  for (const order of ["refuse-first", "confirm-first"] as const) {
    it(`Codex's reproduction (${order}): two Amphora messages at one stamp → refused message-ambiguous, nothing confirmed, both bodies observed`, async () => {
      await ticketSent();
      const out = await confirmMethodChange(mint, { confirmationId: KEY(1), changeId: CHANGE, request: request() }, { readTickets: twoAtOneStamp(order) });
      expect(out).toMatchObject({ kind: "answered", state: "refused", refusal: "message-ambiguous" });
      expect(await change()).toMatchObject({ state: "ticket_sent", confirmed_date: null });
      expect(await booked()).toEqual([]);
      const [attempt] = await q(`SELECT observation_id, evidence FROM method_change_confirmations WHERE id = $1`, [KEY(1)]);
      expect(attempt.observation_id).not.toBeNull();
      expect(attempt.evidence.message).toBeNull();
      const [obs] = await q(`SELECT method_change_id, amphora_order_id, ticket_id, messages, read_at FROM method_change_observations WHERE id = $1`, [attempt.observation_id]);
      expect(obs).toMatchObject({ method_change_id: CHANGE, amphora_order_id: AMPHORA_ORDER(ORDER), ticket_id: TICKET });
      expect(obs.read_at).not.toBeNull();
      expect(obs.messages.map((m: any) => m.message).sort()).toEqual(["No podemos recoger en esa dirección", "Recogida el 10/12"]);
    });
  }

  it("a unique stamp: the confirmation and the change name the observation; the evidence is the matched message's body", async () => {
    await ticketSent();
    await confirmMethodChange(mint, { confirmationId: KEY(1), changeId: CHANGE, request: request() }, { readTickets: amphoraSays() });
    const [attempt] = await q(`SELECT state, observation_id, evidence FROM method_change_confirmations WHERE id = $1`, [KEY(1)]);
    expect(attempt.state).toBe("confirmed");
    const [obs] = await q(`SELECT messages FROM method_change_observations WHERE id = $1`, [attempt.observation_id]);
    // Only Amphora's side is observed (the customer-side message is not evidence).
    expect(obs.messages).toEqual([{ date: STAMP, side: "amphora", user: "ops", message: "Recogida el 10/12" }]);
    expect(attempt.evidence.message).toEqual({ date: STAMP, side: "amphora", user: "ops", message: "Recogida el 10/12" });
    const [c] = await q(`SELECT confirmation_evidence FROM method_changes WHERE id = $1`, [CHANGE]);
    expect(c.confirmation_evidence).toMatchObject({ confirmation: KEY(1), observation: attempt.observation_id, message: { message: "Recogida el 10/12" } });
  });

  it("drizzle/0025: an observation is immutable, and a confirmed attempt must name one", async () => {
    await ticketSent();
    await confirmMethodChange(mint, { confirmationId: KEY(1), changeId: CHANGE, request: request() }, { readTickets: amphoraSays() });
    await expect(q(`UPDATE method_change_observations SET messages = '[]'::jsonb`)).rejects.toThrow(/method_change_observations are immutable/);
    await expect(q(`UPDATE method_change_confirmations SET observation_id = NULL`)).rejects.toThrow(/method_change_confirmations_observation_check/);
  });
});
