import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, exactlyIn, pendingRecord, saturdayIn, weekdayAfter, weekdayIn } from "./support/methodChangeFixture";

// Change-method C6 / R3-8 — POST /api/returns/{id}/change-method on the REAL
// migrations (PGlite), through the REAL domain and its after-commit work
// (afterCommit.ts: the pay link attached, a commit's wake and approve
// started). Faked at the seams only: Amphora's by-id read, Stripe Checkout
// (with its idempotency semantics), and the Workflow starts.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const started = vi.hoisted(() => ({ effects: [] as string[], wakes: [] as Array<{ job: string; change: string }> }));
vi.mock("@/lib/lifecycle/run", () => ({
  startEffectDispatch: async (_job: string, id: string) => (started.effects.push(id), { runId: "r" }),
  wakeLifecycleForChange: async (job: string, change: string) => void started.wakes.push({ job, change }),
}));
const stripe = vi.hoisted(() => ({ created: [] as Array<{ key?: string }>, sessions: new Map<string, any>() }));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        create: async (args: any, options?: { idempotencyKey?: string }) => {
          stripe.created.push({ key: options?.idempotencyKey });
          const id = `cs_${options?.idempotencyKey}`;
          const session = stripe.sessions.get(id) ?? { id, url: `https://pay/${id}`, expires_at: args.expires_at, status: "open" };
          stripe.sessions.set(id, session);
          return session;
        },
      },
    },
  }),
}));
const amphora = vi.hoisted(() => ({ read: null as null | ((ids: readonly string[]) => Promise<any[]>), calls: 0 }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  getAmphoraReturnsByIds: async (ids: readonly string[]) => {
    amphora.calls += 1;
    return amphora.read!(ids);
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
const KEY = "dddddddd-0000-4000-8000-000000000001";
const OTHER = "dddddddd-0000-4000-8000-000000000002";

beforeAll(async () => {
  process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  process.env.GATEWAY_SECRET = SECRET;
  amphora.read = async () => [pendingRecord(ORDER)];
  amphora.calls = 0;
  started.effects.length = 0;
  started.wakes.length = 0;
  stripe.created.length = 0;
  stripe.sessions.clear();
  minted.length = 0;
});
afterEach(() => {
  delete process.env.GATEWAY_SECRET;
});

function body(over: Record<string, unknown> = {}, expected: Record<string, unknown> = {}) {
  return {
    method: "AMPHORA",
    pickupDate: weekdayIn(6),
    reason: "customer cannot get to a drop-off point",
    idempotencyKey: KEY,
    expectedState: { method: "SELF", state: "accepted" },
    expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0, ...expected },
    ...over,
  };
}

async function post(submissionId: string, b: unknown, authorization: string | null = `Bearer ${SECRET}`) {
  const { POST } = await import("@/app/api/returns/[submissionId]/change-method/route");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (authorization) headers.authorization = authorization;
  const res = await POST(
    new Request(`https://x.test/api/returns/${submissionId}/change-method`, { method: "POST", headers, body: typeof b === "string" ? b : JSON.stringify(b) }),
    { params: Promise.resolve({ submissionId }) }
  );
  return { status: res.status, body: await res.json() };
}
const changes = () => q(`SELECT id, state, refusal, requested_by FROM method_changes ORDER BY created_at`);

describe("POST /api/returns/{id}/change-method — accepted (202)", () => {
  it("a deduction commits: 202 {commandId, state}; the credential minted here for the order, named by the action; wake and approve started", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect(await post(submissionId, body())).toEqual({ status: 202, body: { commandId: KEY, state: "committed" } });
    expect(await changes()).toEqual([{ id: KEY, state: "committed", refusal: null, requested_by: `gateway:${KEY}` }]);
    expect(minted).toEqual([[ORDER, `gateway:${KEY}`]]);
    expect(started.wakes).toEqual([{ job: ORDER, change: KEY }]);
    expect(started.effects).toHaveLength(1);
    expect(await q(`SELECT return_method, admission_seq FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ return_method: "AMPHORA", admission_seq: 1 }]);
  });

  it("a pay link: 202 awaiting_payment with payUrl and payExpiresAt, the Stripe session under method-change:<id>", async () => {
    const { submissionId } = await changeableSelf(q, ORDER, { paid: true });
    const out = await post(submissionId, body({}, { settlement: "pay-link", amountCents: 500 }));
    expect(out.status).toBe(202);
    expect(out.body).toEqual({
      commandId: KEY,
      state: "awaiting_payment",
      payUrl: `https://pay/cs_method-change:${KEY}`,
      payExpiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    });
    expect(stripe.created).toEqual([{ key: `method-change:${KEY}` }]);
  });

  it("a replay answers the stored command: same status and body, nothing decided or written twice", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const first = await post(submissionId, body());
    expect(await post(submissionId, body())).toEqual(first);
    expect(await changes()).toHaveLength(1);
    expect(amphora.calls).toBe(1);
    expect(await q(`SELECT admission_seq FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ admission_seq: 1 }]);
    // The change's own two effects, and its collection request's ask and notice (cm-plan N1) — each once.
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE method_change_id = $1`, [KEY])).toEqual([{ n: 2 }]);
    expect(
      await q(`SELECT count(*)::int AS n FROM shipment_effects e JOIN collection_requests c ON c.id = e.collection_request_id WHERE c.method_change_id = $1`, [KEY])
    ).toEqual([{ n: 2 }]);
  });

  it("a pay link replayed: the same link, Stripe asked once", async () => {
    const { submissionId } = await changeableSelf(q, ORDER, { paid: true });
    const b = body({}, { settlement: "pay-link", amountCents: 500 });
    const first = await post(submissionId, b);
    expect(await post(submissionId, b)).toEqual(first);
    expect(stripe.created).toHaveLength(1);
  });
});

describe("refused (409) and conflict (422)", () => {
  it("price-changed: 409 {error:'refused', refusal, commandId}, persisted; the replay is the same refusal", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const refused = { status: 409, body: { error: "refused", refusal: "price-changed", commandId: KEY } };
    expect(await post(submissionId, body({}, { newChargedFeeCents: 400 }))).toEqual(refused);
    expect(await post(submissionId, body({}, { newChargedFeeCents: 400 }))).toEqual(refused);
    expect(await changes()).toEqual([{ id: KEY, state: "refused", refusal: "price-changed", requested_by: `gateway:${KEY}` }]);
    expect(await q(`SELECT return_method FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ return_method: "SELF" }]);
  });

  it.each([
    ["pickup-too-soon", () => body({ pickupDate: exactlyIn(1) })],
    ["pickup-weekend", () => body({ pickupDate: saturdayIn(5) })],
    ["state-changed", () => body({ expectedState: { method: "SELF", state: "processing" } })],
  ])("%s is a 409 refusal", async (code, b) => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect(await post(submissionId, b())).toEqual({ status: 409, body: { error: "refused", refusal: code, commandId: KEY } });
  });

  it("the same key with another body is 422 idempotency-conflict; the stored command is unchanged", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await post(submissionId, body());
    expect(await post(submissionId, body({ reason: "something else" }))).toEqual({ status: 422, body: { error: "idempotency-conflict", commandId: KEY } });
    expect(await post(submissionId, body({ pickupDate: weekdayAfter(weekdayIn(6)) }))).toMatchObject({ status: 422 });
    expect(await q(`SELECT request->>'reason' AS reason FROM method_changes WHERE id = $1`, [KEY])).toEqual([{ reason: "customer cannot get to a drop-off point" }]);
  });

  it("the same key for another return is 422 too", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const other = await changeableSelf(q, "600");
    await post(submissionId, body());
    expect(await post(other.submissionId, body())).toEqual({ status: 422, body: { error: "idempotency-conflict", commandId: KEY } });
  });

  it("a second change of a return under a new key is refused change-in-progress while the first is live", async () => {
    const { submissionId } = await changeableSelf(q, ORDER, { paid: true });
    await post(submissionId, body({}, { settlement: "pay-link", amountCents: 500 }));
    expect(await post(submissionId, body({ idempotencyKey: OTHER }, { settlement: "pay-link", amountCents: 500 }))).toEqual({
      status: 409,
      body: { error: "refused", refusal: "change-in-progress", commandId: OTHER },
    });
  });
});

describe("answers that decide nothing write nothing", () => {
  const malformed: Array<[string, unknown]> = [
    ["not JSON", "{method:"],
    ["JSON null", "null"],
    ["no idempotencyKey", (({ idempotencyKey, ...rest }) => (void idempotencyKey, rest))(body())],
    ["a key that is not a uuid", body({ idempotencyKey: "abc" })],
    ["an unknown field", body({ email: "x@y.z" })],
    ["method CORREOS", body({ method: "CORREOS" })],
    ["an impossible date", body({ pickupDate: "2027-02-30" })],
    ["a blank reason", body({ reason: "   " })],
    ["a settlement outside the enum", body({}, { settlement: "refund" })],
    ["negative cents", body({}, { amountCents: -1 })],
    ["fractional cents", body({}, { amountCents: 1.5 })],
    ["no expected", (({ expected, ...rest }) => (void expected, rest))(body())],
  ];
  it.each(malformed)("400 invalid: %s; Amphora unread, no command", async (_name, b) => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const out = await post(submissionId, b);
    expect(out.status).toBe(400);
    expect(out.body.error).toBe("invalid");
    expect(amphora.calls).toBe(0);
    expect(await changes()).toEqual([]);
  });

  it("an unknown submission is 404 submission-not-found", async () => {
    expect(await post("99999999-9999-4999-8999-999999999999", body())).toEqual({ status: 404, body: { error: "submission-not-found" } });
    expect(await changes()).toEqual([]);
  });

  it("Amphora unreadable: 503 unavailable, nothing written; the same key then goes through", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    amphora.read = async () => {
      throw new Error("socket hang up");
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await post(submissionId, body())).toEqual({ status: 503, body: { error: "unavailable" } });
    errors.mockRestore();
    expect(await changes()).toEqual([]);
    amphora.read = async () => [pendingRecord(ORDER)];
    expect(await post(submissionId, body())).toEqual({ status: 202, body: { commandId: KEY, state: "committed" } });
  });

  it("401 with a wrong secret, 503 gateway-disabled without one: nothing read, minted or written", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect(await post(submissionId, body(), "Bearer nope")).toEqual({ status: 401, body: { error: "unauthorized" } });
    expect(await post(submissionId, body(), null)).toEqual({ status: 401, body: { error: "unauthorized" } });
    delete process.env.GATEWAY_SECRET;
    expect(await post(submissionId, body())).toEqual({ status: 503, body: { error: "gateway-disabled" } });
    expect(amphora.calls).toBe(0);
    expect(minted).toEqual([]);
    expect(await changes()).toEqual([]);
  });
});
