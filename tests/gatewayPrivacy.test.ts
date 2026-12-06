import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_ORDER, changeableSelf, exactlyIn, pendingRecord, weekdayAfter, weekdayIn } from "./support/methodChangeFixture";

// Change-method R3-8 item 7: the gateway answers ids and money only — NO
// customer email, name, address or phone in any response. Every route is
// called through its whole life (accepted, pay link, replayed, polled,
// confirmed, refused, conflicting, malformed, unknown, unavailable) against
// an order seeded with a real-looking customer (tests/support/lifecycleFixture
// seedOrder: Ana Ruiz Garcia, Calle Mayor 12, 28001 Madrid, 600000000,
// <order>@example.com); then every body is searched for those values and for
// any field named like customer data.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/lifecycle/run", () => ({
  startEffectDispatch: async () => ({ runId: "r" }),
  wakeLifecycleForChange: async () => {},
}));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        create: async (args: any, options?: { idempotencyKey?: string }) => ({
          id: `cs_${options?.idempotencyKey}`,
          url: `https://pay/cs_${options?.idempotencyKey}`,
          expires_at: args.expires_at,
          status: "open",
        }),
      },
    },
  }),
}));
const amphora = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  // Amphora's records carry the customer too (name): none of it may pass through.
  getAmphoraReturnsByIds: async () => {
    if (amphora.fail) throw new Error("Amphora said: Ana Ruiz Garcia, Calle Mayor 12 is invalid");
    return [pendingRecord("500", { name: "Ana Ruiz Garcia", email: "500@example.com" }), pendingRecord("600", { name: "Ana Ruiz Garcia" })];
  },
  getAmphoraTickets: async () => [
    {
      gap: TICKET,
      entity_id: AMPHORA_ORDER("500"),
      scope: "order",
      is_closed: false,
      messages: [{ date: STAMP, side: "amphora", user: "ops", message: "Recogida para Ana Ruiz Garcia, Calle Mayor 12" }],
    },
  ],
}));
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
const SECRET = "g4teway";
const TICKET = "order SHP 500 API";
const STAMP = "2026-12-04T10:15:00.123Z";
const KEY = (n: number) => `dddddddd-0000-4000-8000-00000000000${n}`;

/** What seedOrder wrote about the customer: none of it may leave. */
const CUSTOMER = ["500@example.com", "600@example.com", "Ana Ruiz Garcia", "Calle Mayor", "28001", "600000000", "Madrid", "Spain"];
/** A valid reason that names the customer (what an agent might paste from her email). */
const REASON = "Ana Ruiz Garcia (500@example.com), Calle Mayor 12, 28001 Madrid, cannot get to a drop-off point";
/** No field named like customer data, at any depth. */
const CUSTOMER_FIELD = /e-?mail|name|address|phone|zip|postal|city|province|country|customer|shipping|street/i;

function fieldsOf(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => fieldsOf(v, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => [`${path}.${k}`, ...fieldsOf(v, `${path}.${k}`)]);
  }
  return [];
}

beforeAll(async () => {
  process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  process.env.GATEWAY_SECRET = SECRET;
  amphora.fail = false;
});
afterEach(() => {
  delete process.env.GATEWAY_SECRET;
});

const auth = { authorization: `Bearer ${SECRET}`, "content-type": "application/json" };
const answers: Array<{ route: string; status: number; body: unknown }> = [];

async function call(route: string, run: () => Promise<Response>) {
  const res = await run();
  answers.push({ route, status: res.status, body: await res.json() });
}

const changeBody = (key: string, over: Record<string, unknown> = {}, expected: Record<string, unknown> = {}) => ({
  method: "AMPHORA",
  pickupDate: weekdayIn(6),
  // K8 (Codex 283822e finding 8): customer data INSIDE an otherwise valid
  // request field. The reason is stored privately and never answered.
  reason: REASON,
  idempotencyKey: key,
  expectedState: { method: "SELF", state: "accepted" },
  expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0, ...expected },
  ...over,
});

describe("no customer data in any gateway answer", () => {
  it("every route, every outcome: ids and money only", async () => {
    const free = await changeableSelf(q, "500");
    const paid = await changeableSelf(q, "600", { paid: true });
    const list = (await import("@/app/api/returns/route")).GET;
    const preview = (await import("@/app/api/returns/[submissionId]/change-method/preview/route")).GET;
    const change = (await import("@/app/api/returns/[submissionId]/change-method/route")).POST;
    const command = (await import("@/app/api/returns/commands/[commandId]/route")).GET;
    const confirm = (await import("@/app/api/returns/collection-requests/[requestId]/confirm/route")).POST;

    const sub = (submissionId: string) => ({ params: Promise.resolve({ submissionId }) });
    const cmd = (commandId: string) => ({ params: Promise.resolve({ commandId }) });
    const post = (url: string, body: unknown) => new Request(url, { method: "POST", headers: auth, body: typeof body === "string" ? body : JSON.stringify(body) });
    const get = (url: string) => new Request(url, { headers: auth });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    for (const id of ["500", "600"]) {
      await call("list", () => list(get(`https://x.test/api/returns?shopifyOrderId=${encodeURIComponent(`gid://shopify/Order/${id}`)}`)));
    }
    await call("list invalid", () => list(get(`https://x.test/api/returns?shopifyOrderId=${encodeURIComponent("#500")}`)));
    for (const s of [free, paid]) {
      await call("preview", () => preview(get(`https://x.test/api/returns/${s.submissionId}/change-method/preview?method=AMPHORA&pickupDate=${weekdayIn(6)}`), sub(s.submissionId)));
      await call("preview refused", () => preview(get(`https://x.test/api/returns/${s.submissionId}/change-method/preview?method=AMPHORA&pickupDate=${exactlyIn(1)}`), sub(s.submissionId)));
    }
    await call("preview invalid", () => preview(get(`https://x.test/api/returns/${free.submissionId}/change-method/preview?email=x`), sub(free.submissionId)));

    // Refused, then accepted (deduct), replayed, conflicting; a pay link.
    await call("change refused", () => change(post(`https://x.test/api/returns/${free.submissionId}/change-method`, changeBody(KEY(1), {}, { newChargedFeeCents: 1 })), sub(free.submissionId)));
    await call("change deduct", () => change(post(`https://x.test/api/returns/${free.submissionId}/change-method`, changeBody(KEY(2))), sub(free.submissionId)));
    await call("change replay", () => change(post(`https://x.test/api/returns/${free.submissionId}/change-method`, changeBody(KEY(2))), sub(free.submissionId)));
    await call("change conflict", () => change(post(`https://x.test/api/returns/${free.submissionId}/change-method`, changeBody(KEY(2), { reason: "x" })), sub(free.submissionId)));
    await call("change pay link", () =>
      change(post(`https://x.test/api/returns/${paid.submissionId}/change-method`, changeBody(KEY(3), {}, { settlement: "pay-link", amountCents: 500 })), sub(paid.submissionId))
    );
    await call("change invalid", () => change(post(`https://x.test/api/returns/${free.submissionId}/change-method`, { ...changeBody(KEY(4)), email: "500@example.com" }), sub(free.submissionId)));
    await call("change unknown", () => change(post(`https://x.test/api/returns/99999999-9999-4999-8999-999999999999/change-method`, changeBody(KEY(5))), sub("99999999-9999-4999-8999-999999999999")));

    // The deduction's pickup ticket sent: confirm it (and a refusal), then poll everything.
    await q(`UPDATE method_changes SET state = 'approved' WHERE id = $1`, [KEY(2)]);
    await q(`UPDATE method_changes SET state = 'ticket_sent', ticket_id = $2 WHERE id = $1`, [KEY(2), TICKET]);
    const [{ id: requestId }] = await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [KEY(2)]);
    await q(`UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now(), request = '{}'::jsonb, outcome_at = now()
              WHERE collection_request_id = $1 AND kind = 'amphora_pickup'`, [requestId]);
    await q(`UPDATE collection_requests SET state = 'asked', ticket_id = $2, asked_at = now() WHERE id = $1`, [requestId, TICKET]);
    const req = (id: string) => ({ params: Promise.resolve({ requestId: id }) });
    const at = `https://x.test/api/returns/collection-requests/${requestId}/confirm`;
    await call("confirm refused", () => confirm(post(at, { date: weekdayIn(7), amphoraTicketId: TICKET, messageStamp: "nope", by: "agent", idempotencyKey: KEY(6) }), req(requestId)));
    await call("confirm", () => confirm(post(at, { date: weekdayIn(7), amphoraTicketId: TICKET, messageStamp: STAMP, by: "agent", idempotencyKey: KEY(7) }), req(requestId)));
    await call("confirm conflict", () => confirm(post(at, { date: weekdayAfter(weekdayIn(7)), amphoraTicketId: TICKET, messageStamp: STAMP, by: "agent", idempotencyKey: KEY(7) }), req(requestId)));
    for (const id of [KEY(1), KEY(2), KEY(3), KEY(9)]) await call("command", () => command(get(`https://x.test/api/returns/commands/${id}`), cmd(id)));
    for (const id of ["500", "600"]) {
      await call("list after", () => list(get(`https://x.test/api/returns?shopifyOrderId=${encodeURIComponent(`gid://shopify/Order/${id}`)}`)));
    }

    // Amphora unreadable: its words (which name the customer) stay in the logs.
    // (The paid return is still SELF while its pay link waits, so Amphora is read.)
    amphora.fail = true;
    await call("preview unavailable", () => preview(get(`https://x.test/api/returns/${paid.submissionId}/change-method/preview?method=AMPHORA&pickupDate=${weekdayIn(6)}`), sub(paid.submissionId)));
    errors.mockRestore();

    // Every outcome was reached (so the search below covers each shape).
    expect(answers.map((a) => `${a.route} ${a.status}`)).toEqual([
      "list 200", "list 200", "list invalid 400",
      "preview 200", "preview refused 200", "preview 200", "preview refused 200", "preview invalid 400",
      "change refused 409", "change deduct 202", "change replay 202", "change conflict 422", "change pay link 202", "change invalid 400", "change unknown 404",
      "confirm refused 409", "confirm 200", "confirm conflict 422",
      "command 200", "command 200", "command 200", "command 404",
      "list after 200", "list after 200",
      "preview unavailable 503",
    ]);
    expect(answers.find((a) => a.route === "change pay link")!.body).toHaveProperty("payUrl");
    // The booking fields are populated (so the search below covers their values):
    // the command's askTicketId, and the order's collection on its return.
    expect(answers.find((a) => a.route === "command" && (a.body as any).commandId === KEY(2))!.body).toMatchObject({
      collectionRequestId: requestId,
      askTicketId: TICKET,
      confirmedDate: weekdayIn(7),
    });
    const after = answers.filter((a) => a.route === "list after").map((a) => a.body as any[]);
    expect(after[0]).toEqual([
      expect.objectContaining({
        submissionId: free.submissionId,
        collection: { requestId, state: "confirmed", askTicketId: TICKET, amphoraOrderId: AMPHORA_ORDER("500"), confirmedDate: weekdayIn(7), owner: "method_change" },
      }),
    ]);
    expect(after[1]).toEqual([expect.objectContaining({ submissionId: paid.submissionId, collection: null })]);
    // A collection's keys are exactly these, built one by one (nothing else rides along).
    expect(Object.keys(after[0][0].collection).sort()).toEqual(["amphoraOrderId", "askTicketId", "confirmedDate", "owner", "requestId", "state"]);

    const leaks: string[] = [];
    for (const a of answers) {
      for (const field of fieldsOf(a.body)) {
        if (CUSTOMER_FIELD.test(field.split(".").pop()!)) leaks.push(`${a.route}: field ${field}`);
      }
      const text = JSON.stringify(a.body);
      for (const value of CUSTOMER) if (text.includes(value)) leaks.push(`${a.route}: value ${value}`);
      if (text.includes("drop-off point")) leaks.push(`${a.route}: the reason`);
      for (const field of fieldsOf(a.body)) if (field.split(".").pop() === "reason") leaks.push(`${a.route}: field ${field}`);
    }
    expect(leaks).toEqual([]);
  });
});
