import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// Codex code review 283822e, finding 6 / K6 (cm-plan, binding): the SELF
// lane's customer notices are ONE typed set (SELF_ONLY_NOTICES), and that one
// definition is what the change's in-flight refusal, its atomic supersession
// and the notices' claim guard (lane must be SELF) all read. Codex's
// reproduction: a tracking number rejected by the real tracking functions
// leaves its "we need the correct tracking number" email unsent; the change
// commits; the old email must never go out to a return that is now an Amphora
// collection.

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

import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { runPlanned } from "@/lib/lifecycle/steps";
import { rejectTrackingAttempt } from "@/lib/selfTracking";
import { systemTarget } from "@/lib/server/identity";
import { vid } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const job = systemTarget(ORDER, "test");

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  sent.messages.length = 0;
});

const body = () => ({
  method: "AMPHORA" as const,
  pickupDate: weekdayIn(6),
  reason: "customer cannot get to a drop-off point",
  expectedState: { method: "SELF", state: "accepted" },
  expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct" as const, amountCents: 0 },
});

async function change(submissionId: string) {
  const { requestMethodChange } = await import("@/lib/methodChange/request");
  return requestMethodChange(
    vid,
    { changeId: CHANGE, submissionId, request: body(), requestedBy: "gateway:k6" },
    { readAmphora: async () => [pendingRecord(ORDER)], after: async () => {} }
  );
}

/** A tracking number the customer gave, rejected by an admin through the real function: its email is owed. */
async function rejectedTracking(shipmentId: string): Promise<{ attemptId: string; effectId: string }> {
  const [a] = await q(
    `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state) VALUES ($1, 'NX9', 'NACEX', 'u', 'submitted') RETURNING id`,
    [shipmentId]
  );
  const out = await rejectTrackingAttempt(systemTarget(ORDER, "admin"), String(a.id), "admin");
  expect(out.kind).toBe("rejected");
  return { attemptId: String(a.id), effectId: (out as any).notifyEffectId };
}

describe("K6: the SELF-only notices are one typed set", () => {
  it("the set is every SELF-purpose customer notice, and nothing else", async () => {
    const { SELF_ONLY_NOTICES } = await import("@/lib/lifecycle/selfNotices");
    expect([...SELF_ONLY_NOTICES]).toEqual(["instructions", "reminder", "tracking-rejected", "tracking-confirmed"]);
  });

  it("Codex's reproduction: a rejected tracking number's unsent email is superseded by the commit, and never sent", async () => {
    const { submissionId, shipmentId } = await changeableSelf(q, ORDER);
    const { attemptId, effectId } = await rejectedTracking(shipmentId);
    expect(await q(`SELECT state FROM shipment_effects WHERE id = $1`, [effectId])).toEqual([{ state: "undispatched" }]);

    expect(await change(submissionId)).toMatchObject({ kind: "answered", change: { state: "committed" } });
    expect(await q(`SELECT state, last_error FROM shipment_effects WHERE id = $1`, [effectId])).toEqual([
      { state: "superseded", last_error: `method change ${CHANGE}` },
    ]);

    // Running the old email now (a queued run, a recovery) sends nothing.
    await dispatchEffect(job, { effectId, orderId: ORDER });
    expect(sent.messages).toEqual([]);
    expect(await q(`SELECT command_key FROM shipment_effects WHERE id = $1`, [effectId])).toEqual([{ command_key: `tracking-rejected:${attemptId}` }]);
  });

  it("a rejected tracking number's email being sent right now refuses the change: self-notice-in-flight, persisted", async () => {
    const { submissionId, shipmentId } = await changeableSelf(q, ORDER);
    const { effectId } = await rejectedTracking(shipmentId);
    await q(`UPDATE shipment_effects SET state = 'dispatched', claim_token = gen_random_uuid(), dispatched_at = now(), request = '{}'::jsonb, generation = 0 WHERE id = $1`, [effectId]);
    expect(await change(submissionId)).toMatchObject({ kind: "answered", change: { state: "refused", refusal: "self-notice-in-flight" } });
    expect(await q(`SELECT return_method FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ return_method: "SELF" }]);
  });

  it("the claim guard: a SELF-only notice that escaped supersession is withheld once the lane is not SELF (instructions, reminder, tracking-rejected)", async () => {
    const { submissionId, shipmentId } = await changeableSelf(q, ORDER);
    expect(await change(submissionId)).toMatchObject({ kind: "answered", change: { state: "committed" } });
    // Produced behind the commit's back (producers that never read the lane): the claim is the last line.
    const { attemptId } = await rejectedTracking(shipmentId);
    const keys = ["reminder", `tracking-rejected:${attemptId}`];
    await q(`UPDATE shipment_effects SET state = 'undispatched', outcome_at = NULL, last_error = NULL WHERE shipment_id = $1 AND command_key = 'instructions'`, [shipmentId]);
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, 'notify', 'reminder')`, [shipmentId]);
    const [{ lifecycle_generation: generation }] = await q(`SELECT lifecycle_generation FROM return_submissions WHERE id = $1`, [submissionId]);
    for (const key of ["instructions", ...keys]) {
      const [{ id, seq }] = await q(`SELECT id, seq FROM shipment_effects WHERE shipment_id = $1 AND command_key = $2`, [shipmentId, key]);
      // A planned notice runs in the lifecycle run; an unplanned one through the dispatcher.
      if (seq !== null) await runPlanned(job, { submissionId, orderId: ORDER, generation: Number(generation) }, shipmentId, { kind: "notify", commandKey: key });
      else await dispatchEffect(job, { effectId: String(id), orderId: ORDER });
      const [row] = await q(`SELECT state, last_error FROM shipment_effects WHERE id = $1`, [id]);
      expect({ key, ...row }).toMatchObject({ key, state: "refused", last_error: expect.stringMatching(/^withheld: .*no longer self-shipped/) });
    }
    expect(sent.messages).toEqual([]);
  });

  it("control: on the SELF lane the rejected tracking number's email is sent", async () => {
    const { shipmentId } = await changeableSelf(q, ORDER);
    const { effectId } = await rejectedTracking(shipmentId);
    await dispatchEffect(job, { effectId, orderId: ORDER });
    expect(sent.messages).toHaveLength(1);
    expect(await q(`SELECT state FROM shipment_effects WHERE id = $1`, [effectId])).toEqual([{ state: "confirmed" }]);
  });
});
