import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_ORDER, changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";
import { vid } from "./support/verified";

// Change-method R3-3 / R3-8 item 6 — POST /api/returns/commands/{id}/confirm
// on the REAL migrations (PGlite), through the SAME confirmMethodChange the
// CLI runs. Amphora's ticket listing is the only provider read, replaced here.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const started = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/lifecycle/run", () => ({ startEffectDispatch: async (_job: string, id: string) => (started.push(id), { runId: "r" }) }));
const amphora = vi.hoisted(() => ({ tickets: null as null | ((orderId: string) => Promise<any[]>), reads: [] as string[] }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  getAmphoraTickets: async (orderId: string) => {
    amphora.reads.push(orderId);
    return amphora.tickets!(orderId);
  },
}));
const minted = vi.hoisted(() => [] as Array<[string, string]>);
vi.mock("@/lib/server/identity", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/identity")>();
  return {
    ...real,
    systemTarget: ((a: string, job?: string) => {
      if (job !== undefined) minted.push([a, job]);
      return (real.systemTarget as any)(a, job);
    }) as typeof real.systemTarget,
  };
});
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
const KEY = "eeeeeeee-0000-4000-8000-000000000001";
const TICKET = `order ${AMPHORA_ORDER(ORDER)} API`;
const STAMP = "2026-12-04T10:15:00.123Z";
const DATE = weekdayIn(7);

const listing = (over: Partial<{ entity: string; side: string; date: string }> = {}) => async () => [
  {
    gap: TICKET,
    entity_id: over.entity ?? AMPHORA_ORDER(ORDER),
    scope: "order",
    is_closed: false,
    messages: [
      { date: "2026-12-03T09:00:00Z", side: "client", user: "hello@shamelesscollective.com", message: "please collect" },
      { date: over.date ?? STAMP, side: over.side ?? "amphora", user: "ops", message: "Recogida el 10/12" },
    ],
  },
];

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  process.env.GATEWAY_SECRET = SECRET;
  amphora.tickets = listing();
  amphora.reads.length = 0;
  started.length = 0;
  minted.length = 0;
});
afterEach(() => {
  delete process.env.GATEWAY_SECRET;
});

/** A change whose pickup ticket was sent: what a confirmation waits for. */
async function ticketSent(state = "ticket_sent") {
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
  if (state !== "committed") await q(`UPDATE method_changes SET state = 'approved' WHERE id = $1`, [CHANGE]);
  if (state === "ticket_sent") await q(`UPDATE method_changes SET state = 'ticket_sent', ticket_id = $2 WHERE id = $1`, [CHANGE, TICKET]);
  return fixture;
}

const body = (over: Record<string, unknown> = {}) => ({ date: DATE, amphoraTicketId: TICKET, ticketMessageId: STAMP, by: "shameless-agent", idempotencyKey: KEY, ...over });

async function confirm(id: string, b: unknown, authorization: string | null = `Bearer ${SECRET}`) {
  const { POST } = await import("@/app/api/returns/commands/[commandId]/confirm/route");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (authorization) headers.authorization = authorization;
  const res = await POST(new Request(`https://x.test/api/returns/commands/${id}/confirm`, { method: "POST", headers, body: typeof b === "string" ? b : JSON.stringify(b) }), {
    params: Promise.resolve({ commandId: id }),
  });
  return { status: res.status, body: await res.json() };
}
const change = async () =>
  (await q(`SELECT state, to_char(confirmed_date, 'YYYY-MM-DD') AS confirmed_date, confirmed_by, ticket_message_id FROM method_changes WHERE id = $1`, [CHANGE]))[0];
const attempts = () => q(`SELECT id, state, refusal FROM method_change_confirmations ORDER BY created_at`);

describe("POST /api/returns/commands/{id}/confirm", () => {
  it("reads the frozen order's tickets, then confirms: 200; the date, who and the message written; the booked email inserted and started", async () => {
    await ticketSent();
    expect(await confirm(CHANGE, body())).toEqual({ status: 200, body: { confirmationId: KEY, commandId: CHANGE, state: "confirmed" } });
    expect(amphora.reads).toEqual([AMPHORA_ORDER(ORDER)]);
    expect(minted).toEqual([[ORDER, `gateway:${KEY}`]]);
    expect(await change()).toEqual({ state: "confirmed", confirmed_date: DATE, confirmed_by: "shameless-agent", ticket_message_id: STAMP });
    expect(await q(`SELECT state FROM shipment_effects WHERE method_change_id = $1 AND command_key = $2`, [CHANGE, `collection-booked:${CHANGE}`])).toEqual([{ state: "undispatched" }]);
    expect(started).toHaveLength(1);
  });

  it("a replay answers the stored attempt without reading Amphora; another request under the key is 422", async () => {
    await ticketSent();
    const first = await confirm(CHANGE, body());
    amphora.reads.length = 0;
    expect(await confirm(CHANGE, body())).toEqual(first);
    expect(amphora.reads).toEqual([]);
    expect(await confirm(CHANGE, body({ by: "someone else" }))).toEqual({ status: 422, body: { error: "idempotency-conflict", confirmationId: KEY } });
    expect(await attempts()).toEqual([{ id: KEY, state: "confirmed", refusal: null }]);
  });

  it.each([
    ["message-not-found", () => listing({ side: "client" }), body()],
    ["message-not-found", () => listing({ date: "2026-12-04T10:15:00Z" }), body()],
    ["ticket-not-on-order", () => listing({ entity: "SHP 1" }), body()],
    ["ticket-mismatch", () => listing(), body({ amphoraTicketId: "another ticket" })],
  ])("409 refused %s, persisted on its own attempt; the change untouched", async (code, tickets, b) => {
    await ticketSent();
    amphora.tickets = tickets();
    expect(await confirm(CHANGE, b)).toEqual({ status: 409, body: { error: "refused", refusal: code, confirmationId: KEY, commandId: CHANGE } });
    expect(await attempts()).toEqual([{ id: KEY, state: "refused", refusal: code }]);
    expect((await change()).state).toBe("ticket_sent");
  });

  it("a change whose ticket was not sent yet is 409 not-awaiting-confirmation", async () => {
    await ticketSent("approved");
    expect(await confirm(CHANGE, body())).toMatchObject({ status: 409, body: { refusal: "not-awaiting-confirmation" } });
  });

  it("an unknown command is 404 command-not-found, nothing written", async () => {
    expect(await confirm("99999999-9999-4999-8999-999999999999", body())).toEqual({ status: 404, body: { error: "command-not-found" } });
    expect(await attempts()).toEqual([]);
  });

  it("Amphora unreadable: 503 unavailable, nothing written; the same key then goes through", async () => {
    await ticketSent();
    amphora.tickets = async () => {
      throw new Error("ETIMEDOUT");
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await confirm(CHANGE, body())).toEqual({ status: 503, body: { error: "unavailable" } });
    errors.mockRestore();
    expect(await attempts()).toEqual([]);
    amphora.tickets = listing();
    expect((await confirm(CHANGE, body())).status).toBe(200);
  });

  const malformed: Array<[string, unknown]> = [
    ["not JSON", "{"],
    ["no ticket", (({ amphoraTicketId, ...rest }) => (void amphoraTicketId, rest))(body())],
    ["the CLI's field name instead of the API's", { ...body(), ticketId: TICKET }],
    ["a key that is not a uuid", body({ idempotencyKey: "k1" })],
    ["an impossible date", body({ date: "2027-13-01" })],
    ["a blank by", body({ by: " " })],
  ];
  it.each(malformed)("400 invalid: %s; Amphora unread", async (_name, b) => {
    await ticketSent();
    const out = await confirm(CHANGE, b);
    expect(out.status).toBe(400);
    expect(out.body.error).toBe("invalid");
    expect(amphora.reads).toEqual([]);
    expect(await attempts()).toEqual([]);
  });

  it("401 with a wrong secret, 503 gateway-disabled without one: nothing read, minted or written", async () => {
    await ticketSent();
    expect(await confirm(CHANGE, body(), "Bearer nope")).toEqual({ status: 401, body: { error: "unauthorized" } });
    delete process.env.GATEWAY_SECRET;
    expect(await confirm(CHANGE, body())).toEqual({ status: 503, body: { error: "gateway-disabled" } });
    expect(amphora.reads).toEqual([]);
    expect(minted).toEqual([]);
    expect(await attempts()).toEqual([]);
  });
});
