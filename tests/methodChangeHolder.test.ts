import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// Change-method B2 section 8 (R3-7) on the REAL migrations (PGlite): while a
// method change holds its submission (`holder = 'method_change'`), settlement
// admission, the customer's cancel claim, a reissue and a registration cancel
// all refuse it as `held`. The release itself is only the recorded outcomes
// of the approve and the pickup, or resolve-effect (tests/methodChangeEffects).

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
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
  wakeLifecycleForChange: async () => null,
}));

import { admit } from "@/lib/settlement/admission";
import { claimForCancellation } from "@/lib/server/submissionScope";
import * as ops from "@/lib/parcels/ops";
import { systemTarget } from "@/lib/server/identity";
import { vid, vsub } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const sys = systemTarget("test");
const never = async () => {
  throw new Error("no provider may be called while the parcel is held");
};
const providers = { amphoraCancel: never, shopifyCancel: never, refundSender: never, finish: never } as any;

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
});

async function held() {
  const fixture = await changeableSelf(q, ORDER);
  const { requestMethodChange } = await import("@/lib/methodChange/request");
  const out: any = await requestMethodChange(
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
  expect(out.change.state).toBe("committed");
  expect(await q(`SELECT holder, holder_method_change FROM return_submissions WHERE id = $1`, [fixture.submissionId])).toEqual([
    { holder: "method_change", holder_method_change: CHANGE },
  ]);
  const lines = (await q(`SELECT productsorder_id FROM submission_lines WHERE submission_id = $1`, [fixture.submissionId])).map((r) => Number(r.productsorder_id));
  return { ...fixture, lines };
}

const holderOf = async (sub: string) => (await q(`SELECT holder, holder_method_change FROM return_submissions WHERE id = $1`, [sub]))[0];

describe("a submission held by a method change is refused `held` (R3-7)", () => {
  it("settlement admission: held method-change, nothing written", async () => {
    const { submissionId, lines } = await held();
    expect(await admit(sys, submissionId, lines)).toMatchObject({ ok: false, refusal: { kind: "method-change" } });
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations WHERE submission_id = $1`, [submissionId])).toEqual([{ n: 0 }]);
  });

  it("the customer's cancel claim: held, the holder untouched", async () => {
    const { submissionId } = await held();
    expect(await claimForCancellation(vsub(ORDER, submissionId))).toBe("held");
    expect(await holderOf(submissionId)).toEqual({ holder: "method_change", holder_method_change: CHANGE });
  });

  it("a reissue: refused held (dry run and write), the parcel stays live", async () => {
    const { registrationId } = await held();
    const input = { registrationId, labelId: null, locator: null, carrier: null, by: "santi", evidence: "x" };
    expect(await ops.reissue(sys, input, { write: false })).toMatch(/^refused: held — method change dddddddd/);
    expect(await ops.reissue(sys, input, { write: true })).toMatch(/^refused: held/);
    expect(await q(`SELECT state FROM parcel_registrations WHERE id = $1`, [registrationId])).toEqual([{ state: "live" }]);
  });

  it("the reissue's own transaction refuses it when the hold lands after its read (under the locks)", async () => {
    const { registrationId, submissionId } = await held();
    const input = { registrationId, labelId: null, locator: null, carrier: null, by: "santi", evidence: "x" };
    // The early read sees no holder; the hold is back before the transaction.
    await q(`UPDATE return_submissions SET holder = NULL, holder_method_change = NULL, holder_since = NULL WHERE id = $1`, [submissionId]);
    const realRead = (await import("@/db/drizzle")).readQuery;
    let first = true;
    const spy = vi.spyOn(await import("@/db/drizzle"), "readQuery").mockImplementation(async (s: any) => {
      const out = await (realRead as any)(s);
      if (first) {
        first = false;
      } else if (String(s?.queryChunks?.[0]?.value ?? "").includes("holder_method_change")) {
        await q(`UPDATE return_submissions SET holder = 'method_change', holder_method_change = $2, holder_since = now() WHERE id = $1`, [submissionId, CHANGE]);
      }
      return out;
    });
    try {
      expect(await ops.reissue(sys, input, { write: true })).toMatch(/^refused: held — a cancellation, a method change, a settlement hold or the collection ask holds this parcel/);
    } finally {
      spy.mockRestore();
    }
    expect(await q(`SELECT state FROM parcel_registrations WHERE id = $1`, [registrationId])).toEqual([{ state: "live" }]);
  });

  it("a registration cancel: refused held by name, no command left open, no provider called", async () => {
    const { registrationId, submissionId } = await held();
    expect(await ops.cancelRegistration(sys, { registrationId, by: "santi" }, providers, { write: true })).toMatch(/held — a cancellation, a method change, a settlement hold or the collection ask holds a member/);
    expect(await q(`SELECT count(*)::int AS n FROM registration_commands`)).toEqual([{ n: 0 }]);
    expect(await holderOf(submissionId)).toEqual({ holder: "method_change", holder_method_change: CHANGE });
  });

  it("control: released, the same reissue dry run is allowed", async () => {
    const { registrationId, submissionId } = await held();
    await q(`UPDATE return_submissions SET holder = NULL, holder_method_change = NULL, holder_since = NULL WHERE id = $1`, [submissionId]);
    const input = { registrationId, labelId: null, locator: null, carrier: null, by: "santi", evidence: "x" };
    expect(await ops.reissue(sys, input, { write: false })).toMatch(/^would supersede/);
  });
});
