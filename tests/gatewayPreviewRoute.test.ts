import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_RETURN, changeableSelf, exactlyIn, pendingRecord, saturdayIn, weekdayIn } from "./support/methodChangeFixture";

// Change-method C6 / R3-8 item 2 — GET /api/returns/{id}/change-method/preview,
// on the REAL migrations (PGlite): the domain's preview through the route.
// Amphora's by-id read is the only provider call, replaced here.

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
const amphora = vi.hoisted(() => ({ read: null as null | ((ids: readonly string[]) => Promise<any[]>), calls: [] as string[][] }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  getAmphoraReturnsByIds: async (ids: readonly string[]) => {
    amphora.calls.push([...ids]);
    return amphora.read!(ids);
  },
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const SECRET = "g4teway";

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  process.env.GATEWAY_SECRET = SECRET;
  amphora.read = async () => [pendingRecord(ORDER)];
  amphora.calls.length = 0;
});
afterEach(() => {
  delete process.env.GATEWAY_SECRET;
});

async function preview(submissionId: string, query: string, authorization: string | null = `Bearer ${SECRET}`) {
  const { GET } = await import("@/app/api/returns/[submissionId]/change-method/preview/route");
  const res = await GET(new Request(`https://x.test/api/returns/${submissionId}/change-method/preview${query}`, authorization ? { headers: { authorization } } : {}), {
    params: Promise.resolve({ submissionId }),
  });
  return { status: res.status, body: await res.json() };
}
const at = (date: string) => `?method=AMPHORA&pickupDate=${date}`;

describe("GET /api/returns/{id}/change-method/preview", () => {
  it("a free SELF return: eligible, deduct the 500 return leg, the agreement version and EUR; no refusal key", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect(await preview(submissionId, at(weekdayIn(6)))).toEqual({
      status: 200,
      body: { eligible: true, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0, agreementVersion: 0, currency: "EUR" },
    });
    expect(amphora.calls).toEqual([[AMPHORA_RETURN(ORDER)]]);
  });

  it("a paid exchange: a 500 pay link", async () => {
    const { submissionId } = await changeableSelf(q, ORDER, { paid: true });
    expect((await preview(submissionId, at(weekdayIn(6)))).body).toMatchObject({ eligible: true, settlement: "pay-link", amountCents: 500 });
  });

  it.each([
    ["pickup-too-soon", () => exactlyIn(1)],
    ["pickup-weekend", () => saturdayIn(5)],
  ])("not eligible: %s, with the money it would have cost", async (code, date) => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect(await preview(submissionId, at(date()))).toEqual({
      status: 200,
      body: { eligible: false, refusal: code, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0, agreementVersion: 0, currency: "EUR" },
    });
  });

  it("Amphora already approved it: amphora-not-pending", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    amphora.read = async () => [pendingRecord(ORDER, { internal_status: "APROVED" })];
    expect((await preview(submissionId, at(weekdayIn(6)))).body).toMatchObject({ eligible: false, refusal: "amphora-not-pending" });
  });

  it("writes nothing, ever", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const count = () => q(`SELECT (SELECT count(*) FROM method_changes)::int AS mc, (SELECT count(*) FROM shipment_effects)::int AS fx, (SELECT max(admission_seq) FROM return_submissions)::int AS seq`);
    const before = await count();
    await preview(submissionId, at(weekdayIn(6)));
    await preview(submissionId, at(exactlyIn(1)));
    expect(await count()).toEqual(before);
  });

  it("Amphora unreadable: 503 unavailable, without the provider's words", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    amphora.read = async () => {
      throw new Error("socket hang up at amphora for Ana Ruiz Garcia");
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await preview(submissionId, at(weekdayIn(6)))).toEqual({ status: 503, body: { error: "unavailable" } });
    errors.mockRestore();
  });

  it("an unknown submission is 404 submission-not-found", async () => {
    expect(await preview("99999999-9999-4999-8999-999999999999", at(weekdayIn(6)))).toEqual({ status: 404, body: { error: "submission-not-found" } });
    expect(await preview("not-a-uuid", at(weekdayIn(6)))).toEqual({ status: 404, body: { error: "submission-not-found" } });
  });

  it.each([[""], ["?method=AMPHORA"], ["?method=CORREOS&pickupDate=2027-01-04"], ["?method=AMPHORA&pickupDate=2027-02-30"], ["?method=AMPHORA&pickupDate=04/01/2027"], ["?method=AMPHORA&pickupDate=2027-01-04&extra=1"], ["?method=AMPHORA&method=AMPHORA&pickupDate=2027-01-04"]])(
    "a malformed query %j is 400 invalid, Amphora unread",
    async (query) => {
      const { submissionId } = await changeableSelf(q, ORDER);
      const out = await preview(submissionId, query);
      expect(out.status).toBe(400);
      expect(out.body.error).toBe("invalid");
      expect(amphora.calls).toEqual([]);
    }
  );

  it("401 with a wrong secret, 503 gateway-disabled without one; Amphora unread", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect(await preview(submissionId, at(weekdayIn(6)), "Bearer nope")).toEqual({ status: 401, body: { error: "unauthorized" } });
    delete process.env.GATEWAY_SECRET;
    expect(await preview(submissionId, at(weekdayIn(6)))).toEqual({ status: 503, body: { error: "gateway-disabled" } });
    expect(amphora.calls).toEqual([]);
  });
});
