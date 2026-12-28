import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { processingSubmission } from "./support/lifecycleFixture";

// F4-2 T2: the one executor for unplanned effects (lib/lifecycle/dispatch.ts,
// workflows/effectDispatch.ts), the approval prerequisite (rev 3 Q3, rev 2
// R2) and recovery of unplanned effects independent of any lifecycle run
// (rev 2 R7) — on the REAL migrations (PGlite) and the real effect engine.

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
const amphora = vi.hoisted(() => ({ approve: vi.fn(), byIds: vi.fn() }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  approveAmphoraReturn: amphora.approve,
  getAmphoraReturnsByIds: amphora.byIds,
}));
const started = vi.hoisted(() => ({ effects: [] as string[] }));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => {
    started.effects.push(effectId);
    return { runId: `run-${effectId}` };
  },
  lifecycleRunState: async () => ({ generation: 0, state: "running" }),
  startLifecycle: async () => ({ runId: "r", recorded: true }),
}));
vi.mock("@/lib/server/opsAlertOutbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/opsAlertOutbox")>()),
  enqueueOpsAlert: async () => true,
}));

import { dispatchEffect, wakeWaitingApprovals } from "@/lib/lifecycle/dispatch";
import { recoverLifecycles, unplannedEffectsToRecover } from "@/lib/lifecycle/recovery";
import { runEffect } from "@/lib/lifecycle/effects";
import { specOf } from "@/lib/lifecycle/steps";
import { systemTarget } from "@/lib/server/identity";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "700";
const job = () => systemTarget(ORDER, "test");

/** A SELF submission in processing (real intent), a VERIFIED attempt, its unplanned approval. */
async function selfWithVerifiedAttempt() {
  const { sub, shipmentId } = await processingSubmission(q, ORDER, "SELF");
  const [attempt] = await q(
    `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
     VALUES ($1, 'NX123', 'NACEX', 'https://n/NX123', 'verified', 'ops', now()) RETURNING id`,
    [shipmentId]
  );
  const [approve] = await q(
    `INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, 'amphora_approve', $2) RETURNING id`,
    [shipmentId, attempt.id]
  );
  const [reg] = await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [shipmentId]);
  return { sub, shipmentId, attemptId: String(attempt.id), approveId: String(approve.id), registrationId: String(reg.registration_id) };
}
const createEffect = (shipmentId: string) =>
  q(`SELECT id FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_create'`, [shipmentId]).then((r) => String(r[0].id));
const stateOf = async (id: string) => (await q(`SELECT state, generation, claim_token FROM shipment_effects WHERE id = $1`, [id]))[0];
const storeReturnId = (registrationId: string) =>
  q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 9' WHERE id = $1`, [registrationId]);

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  started.effects.length = 0;
  amphora.approve.mockReset();
  amphora.byIds.mockReset();
  amphora.approve.mockResolvedValue({ id: "RET 9", internal_status: "APPROVED", carrier_number: "NX123" });
});

describe("the approval waits for its parcel's Amphora record (Q3)", () => {
  it("create undispatched: waiting, nothing claimed, nothing sent", async () => {
    const { approveId } = await selfWithVerifiedAttempt();
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toMatchObject({ status: "waiting" });
    expect(await stateOf(approveId)).toEqual({ state: "undispatched", generation: null, claim_token: null });
    expect(amphora.approve).not.toHaveBeenCalled();
  });

  it("create dispatched (no outcome yet), even with an id stored: waiting", async () => {
    const { approveId, shipmentId, registrationId } = await selfWithVerifiedAttempt();
    await storeReturnId(registrationId);
    await q(
      `UPDATE shipment_effects SET state = 'dispatched', claim_token = gen_random_uuid(), generation = 0, request = '{}'::jsonb, dispatched_at = now() WHERE id = $1`,
      [await createEffect(shipmentId)]
    );
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toMatchObject({ status: "waiting" });
    expect((await stateOf(approveId)).state).toBe("undispatched");
    expect(amphora.approve).not.toHaveBeenCalled();
  });

  it("create refused: the approval keeps waiting (the create's own alert is the human's cue), never refused", async () => {
    const { approveId, shipmentId } = await selfWithVerifiedAttempt();
    await q(`UPDATE shipment_effects SET state = 'refused', last_error = 'x', outcome_at = now() WHERE id = $1`, [await createEffect(shipmentId)]);
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toMatchObject({ status: "waiting" });
    expect((await stateOf(approveId)).state).toBe("undispatched");
  });

  it("create resolved confirmed by an operator and applied: the approval dispatches once, with no generation", async () => {
    const { approveId, shipmentId, registrationId } = await selfWithVerifiedAttempt();
    await storeReturnId(registrationId);
    await q(
      `UPDATE shipment_effects SET state = 'resolved', resolution = 'confirmed', resolution_id = gen_random_uuid(), resolved_by = 'ops', resolved_at = now(),
         external_id = 'RET 9', claim_token = gen_random_uuid(), generation = 0, request = '{}'::jsonb,
         dispatched_at = now(), applied_at = now(), outcome_at = now() WHERE id = $1`,
      [await createEffect(shipmentId)]
    );
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toMatchObject({ status: "confirmed" });
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toMatchObject({ status: "confirmed" });
    expect(amphora.approve).toHaveBeenCalledTimes(1);
    expect(await stateOf(approveId)).toMatchObject({ state: "confirmed", generation: null });
  });

  it("a legacy parcel (no create effect anywhere): the stored id is the authority", async () => {
    const { approveId, shipmentId, registrationId } = await selfWithVerifiedAttempt();
    await q(`DELETE FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_create'`, [shipmentId]);
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toMatchObject({ status: "waiting" });
    await storeReturnId(registrationId);
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toMatchObject({ status: "confirmed" });
    expect(amphora.approve).toHaveBeenCalledTimes(1);
  });

  it("the claim re-checks the prerequisite under the locks: a stale ready() still waits", async () => {
    const { sub, approveId, shipmentId, attemptId } = await selfWithVerifiedAttempt();
    const spec = specOf(
      { submissionId: sub.id, orderId: ORDER, generation: null, job: job() },
      { shipmentId, kind: "amphora_approve", commandKey: attemptId }
    );
    // prepare needs an id to build a request; the parcel's create is still undispatched.
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 9'`);
    const result = await runEffect({ ...spec, prerequisite: { ...spec.prerequisite!, ready: async () => true } });
    expect(result).toMatchObject({ status: "waiting" });
    expect(await stateOf(approveId)).toEqual({ state: "undispatched", generation: null, claim_token: null });
    expect(amphora.approve).not.toHaveBeenCalled();
  });
});

describe("the executor", () => {
  it("leaves a planned effect to its lifecycle run", async () => {
    const { shipmentId } = await selfWithVerifiedAttempt();
    expect(await dispatchEffect(job(), { effectId: await createEffect(shipmentId), orderId: ORDER })).toEqual({ status: "planned" });
  });

  it("refuses an effect of another order", async () => {
    const { approveId } = await selfWithVerifiedAttempt();
    await expect(dispatchEffect(systemTarget("999", "test"), { effectId: approveId, orderId: "999" })).rejects.toThrow(/not an effect of order 999/);
  });

  it("wakers start every waiting approval of the parcel", async () => {
    const { approveId, shipmentId } = await selfWithVerifiedAttempt();
    expect(await wakeWaitingApprovals(job(), shipmentId)).toEqual([approveId]);
    expect(started.effects).toEqual([approveId]);
  });
});

describe("recovery of unplanned effects (R7)", () => {
  it("an undispatched approval past the grace is restarted only once its prerequisite holds", async () => {
    const { approveId, shipmentId, registrationId } = await selfWithVerifiedAttempt();
    await q(`UPDATE shipment_effects SET created_at = now() - interval '5 minutes' WHERE id = $1`, [approveId]);
    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).toEqual([]);
    await storeReturnId(registrationId);
    await q(`UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), generation = 0, request = '{}'::jsonb, dispatched_at = now(), outcome_at = now() WHERE id = $1`, [await createEffect(shipmentId)]);
    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).toEqual([approveId]);
    const report = await recoverLifecycles(() => job(), { deadline: Date.now() + 10_000 });
    expect(report.dispatched).toEqual([{ effect: approveId, kind: "amphora_approve", commandKey: expect.any(String) }]);
    expect(started.effects).toEqual([approveId]);
  });

  it("an approval for a LEGACY submission (accepted, no lifecycle run, no processing_at) is recovered the same way", async () => {
    const { sub, approveId, shipmentId, registrationId } = await selfWithVerifiedAttempt();
    await q(`DELETE FROM shipment_effects WHERE shipment_id = $1 AND seq IS NOT NULL`, [shipmentId]);
    await q(`UPDATE return_submissions SET provenance = 'legacy', state = 'accepted', accepted_at = now(), processing_at = NULL WHERE id = $1`, [sub.id]);
    await storeReturnId(registrationId);
    await q(`UPDATE shipment_effects SET created_at = now() - interval '5 minutes' WHERE id = $1`, [approveId]);
    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).toEqual([approveId]);
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toMatchObject({ status: "confirmed" });
  });

  it("crash after the claim: past the send fence it is re-entered — unknown, never sent again", async () => {
    const { approveId, registrationId, shipmentId } = await selfWithVerifiedAttempt();
    await storeReturnId(registrationId);
    await q(`DELETE FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_create'`, [shipmentId]);
    await q(
      `UPDATE shipment_effects SET state = 'dispatched', claim_token = gen_random_uuid(), request = $2::jsonb,
         dispatched_at = now() - interval '31 minutes' WHERE id = $1`,
      [approveId, JSON.stringify({ returnId: "RET 9", registrationId, carrierData: { carrier: "NACEX", carrier_number: "NX123", carrier_url: "u" } })]
    );
    amphora.byIds.mockResolvedValue([{ id: "RET 9", internal_status: "PENDING", carrier_number: null }]);
    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).toEqual([approveId]);
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toMatchObject({ status: "unknown" });
    expect(amphora.approve).not.toHaveBeenCalled();
    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).toEqual([]);
  });

  it("after an operator's resolution: the unapplied confirmation is recovered and applied once", async () => {
    const { approveId, registrationId, shipmentId } = await selfWithVerifiedAttempt();
    await storeReturnId(registrationId);
    await q(`DELETE FROM shipment_effects WHERE shipment_id = $1 AND kind = 'amphora_create'`, [shipmentId]);
    await q(
      `UPDATE shipment_effects SET state = 'resolved', resolution = 'confirmed', resolution_id = gen_random_uuid(), resolved_by = 'ops', resolved_at = now(),
         external_id = 'RET 9', claim_token = gen_random_uuid(), request = $2::jsonb, dispatched_at = now(), outcome_at = now()
       WHERE id = $1`,
      [approveId, JSON.stringify({ returnId: "RET 9", registrationId, carrierData: { carrier: "NACEX", carrier_number: "NX123", carrier_url: "u" } })]
    );
    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).toEqual([approveId]);
    // R1-A5: the operator's adoption is checked against Amphora's read of the return.
    amphora.byIds.mockResolvedValue([{ id: "RET 9", internal_status: "APPROVED", carrier_number: "NX123" }]);
    expect(await dispatchEffect(job(), { effectId: approveId, orderId: ORDER })).toEqual({ status: "applied" });
    expect((await unplannedEffectsToRecover(50)).map((e) => e.effectId)).toEqual([]);
    expect(amphora.approve).not.toHaveBeenCalled();
  });
});

describe("R1-A9: recovery's durable rotation — every eligible effect is examined eventually", () => {
  /** An approval of its own order's SELF parcel, left `dispatched` past the send fence: it stays eligible every pass (its re-entry is started, never resolved here). */
  async function stuckApproval(orderId: string, minutesAgo: number) {
    const { shipmentId } = await processingSubmission(q, orderId, "SELF");
    const [a] = await q(
      `INSERT INTO shipment_effects (shipment_id, kind, command_key, state, claim_token, request, dispatched_at, created_at)
       VALUES ($1, 'amphora_approve', gen_random_uuid()::text, 'dispatched', gen_random_uuid(), '{}'::jsonb,
               now() - interval '31 minutes', now() - make_interval(mins => $2)) RETURNING id`,
      [shipmentId, minutesAgo]
    );
    return String(a.id);
  }

  it("limit 2, three effects that never resolve: the third is examined on the second pass, and all are examined in rotation", async () => {
    const e1 = await stuckApproval("701", 30);
    const e2 = await stuckApproval("702", 20);
    const e3 = await stuckApproval("703", 10);
    const mint = (o: string) => systemTarget(o, "test");
    const pass = async () => {
      started.effects.length = 0;
      await recoverLifecycles(mint, { deadline: Date.now() + 10_000, limit: 2 });
      return started.effects.filter((id) => [e1, e2, e3].includes(id));
    };
    // Before the fix every pass selected the same oldest two (created_at, id): e3 was never examined.
    expect(await pass()).toEqual([e1, e2]);
    expect(await pass()).toEqual([e3, e1]);
    // Pass 3 begins with the least recently examined (e2, from pass 1); e1 and
    // e3 were examined in the same pass, so either may follow.
    const third = await pass();
    expect(third[0]).toBe(e2);
    expect([e1, e3]).toContain(third[1]);
    // The position is durable (a column), not process memory.
    const stamped = await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE id = ANY($1::uuid[]) AND recovery_examined_at IS NOT NULL`, [[e1, e2, e3]]);
    expect(stamped).toEqual([{ n: 3 }]);
  });

  it("an effect waiting for configuration is examined (stamped) too, so it never holds the head of the queue", async () => {
    const e1 = await stuckApproval("704", 30);
    const e2 = await stuckApproval("705", 20);
    const key = process.env.AMPHORA_API_KEY;
    delete process.env.AMPHORA_API_KEY;
    try {
      const report = await recoverLifecycles((o) => systemTarget(o, "test"), { deadline: Date.now() + 10_000, limit: 1 });
      expect(report.waitingForConfig).toEqual([expect.objectContaining({ kind: "amphora_approve" })]);
      const report2 = await recoverLifecycles((o) => systemTarget(o, "test"), { deadline: Date.now() + 10_000, limit: 1 });
      expect(report2.waitingForConfig).toEqual([expect.objectContaining({ kind: "amphora_approve" })]);
    } finally {
      process.env.AMPHORA_API_KEY = key;
    }
    const examined = await q(`SELECT id FROM shipment_effects WHERE id = ANY($1::uuid[]) AND recovery_examined_at IS NOT NULL ORDER BY id`, [[e1, e2]]);
    expect(examined.map((r) => String(r.id)).sort()).toEqual([e1, e2].sort());
  });
});
