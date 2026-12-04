import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_ORDER, AMPHORA_RETURN, changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// Change-method B2 section 4 on the REAL migrations (PGlite): a committed
// change's effects through the real executor (lib/lifecycle/dispatch.ts) —
// the collection approve `collection:<id>` (no carrier data, evidenced by
// Amphora's record of the FROZEN return id) and the pickup ticket
// `pickup:<id>` (found or created by the FROZEN Amphora ORDER id, never by
// name) — and what their outcomes write on the change (outcomes.ts).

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
const amphora = vi.hoisted(() => ({ approve: vi.fn(), byIds: vi.fn(), tickets: vi.fn(), create: vi.fn(), say: vi.fn() }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  approveAmphoraReturn: amphora.approve,
  getAmphoraReturnsByIds: amphora.byIds,
  getAmphoraTickets: amphora.tickets,
  createAmphoraTicket: amphora.create,
  addAmphoraTicketMessage: amphora.say,
}));
const started = vi.hoisted(() => ({ effects: [] as string[] }));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => {
    started.effects.push(effectId);
    return { runId: `run-${effectId}` };
  },
}));

import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { systemTarget } from "@/lib/server/identity";
import { vid } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const job = systemTarget(ORDER, "test");
const TICKET = `order ${AMPHORA_ORDER(ORDER)} API`;

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  await q(`DELETE FROM ops_alerts`);
  started.effects.length = 0;
  for (const f of Object.values(amphora)) f.mockReset();
  amphora.byIds.mockResolvedValue([pendingRecord(ORDER)]);
});

/** A free SELF return changed by a deduction: committed, its three effects undispatched. */
async function committed() {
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
  return fixture;
}

const effect = async (kind: string, key: string) =>
  (await q(`SELECT * FROM shipment_effects WHERE method_change_id = $1 AND kind = $2 AND command_key = $3`, [CHANGE, kind, key]))[0];
const run = async (kind: string, key: string) => dispatchEffect(job, { effectId: String((await effect(kind, key)).id), orderId: ORDER });
/** cm-plan N1: the change's collection ask is its request's (the parcel's effect), not the change's. */
const askEffect = async () =>
  (await q(`SELECT e.* FROM shipment_effects e JOIN collection_requests c ON c.id = e.collection_request_id
             WHERE c.method_change_id = $1 AND e.kind = 'amphora_pickup'`, [CHANGE]))[0];
const runAsk = async () => dispatchEffect(job, { effectId: String((await askEffect()).id), orderId: ORDER });
const change = async () => (await q(`SELECT * FROM method_changes WHERE id = $1`, [CHANGE]))[0];
const holderOf = async (sub: string) => (await q(`SELECT holder, holder_method_change FROM return_submissions WHERE id = $1`, [sub]))[0];
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((a) => a.dedupe_key);
const approved = () => ({ ...pendingRecord(ORDER), internal_status: "APROVED" });

describe("the collection approve `collection:<id>` (C4, R2-8)", () => {
  it("approves the FROZEN return without carrier data; Amphora's approved record confirms it; the change is approved", async () => {
    await committed();
    amphora.approve.mockResolvedValue(approved());
    const out: any = await run("amphora_approve", `collection:${CHANGE}`);
    expect(out.status).toBe("confirmed");
    expect(amphora.approve).toHaveBeenCalledTimes(1);
    expect(amphora.approve.mock.calls[0][0]).toBe(AMPHORA_RETURN(ORDER));
    expect(amphora.approve.mock.calls[0][1]).toBeUndefined();
    expect((await effect("amphora_approve", `collection:${CHANGE}`)).request).toMatchObject({
      returnId: AMPHORA_RETURN(ORDER),
      carrierData: null,
      methodChangeId: CHANGE,
    });
    expect((await change()).state).toBe("approved");
    // Its pickup and arranging email were waiting on it: started now.
    const waiting = [
      ...(await q(`SELECT id FROM shipment_effects WHERE method_change_id = $1 AND kind = 'notify'`, [CHANGE])),
      await askEffect(),
    ];
    expect(started.effects.sort()).toEqual(waiting.map((r) => String(r.id)).sort());
  });

  it("a 422 is decided by reading the frozen id back: still PENDING → rejected, the change fails, its other effects superseded", async () => {
    const { submissionId } = await committed();
    const err = Object.assign(new Error("422"), { isAxiosError: true, response: { status: 422, data: { detail: "x" } } });
    amphora.approve.mockRejectedValue(err);
    // prepare reads PENDING; the 422's read-back still PENDING.
    const out: any = await run("amphora_approve", `collection:${CHANGE}`);
    expect(out).toMatchObject({ status: "rejected", state: "rejected" });
    expect((await change()).state).toBe("failed");
    expect(await q(`SELECT kind, state FROM shipment_effects WHERE method_change_id = $1 AND kind <> 'amphora_approve' ORDER BY kind`, [CHANGE])).toEqual([
      { kind: "notify", state: "superseded" },
    ]);
    // cm-plan N1: its collection request fails with it; its ask and notice are never sent.
    expect(await q(`SELECT c.state, c.failure FROM collection_requests c WHERE c.method_change_id = $1`, [CHANGE])).toEqual([
      { state: "failed", failure: "change-failed" },
    ]);
    expect(
      await q(`SELECT e.kind, e.state FROM shipment_effects e JOIN collection_requests c ON c.id = e.collection_request_id
                WHERE c.method_change_id = $1 ORDER BY e.kind`, [CHANGE])
    ).toEqual([
      { kind: "amphora_pickup", state: "superseded" },
      { kind: "notify", state: "superseded" },
    ]);
    expect(await holderOf(submissionId)).toEqual({ holder: null, holder_method_change: null });
    expect(await alerts()).toContain(`method-change-failed:${CHANGE}`);
  });

  it("a 422 whose read-back shows the frozen id approved (by an earlier send) is confirmed", async () => {
    await committed();
    amphora.approve.mockRejectedValue(Object.assign(new Error("422"), { isAxiosError: true, response: { status: 422, data: {} } }));
    amphora.byIds.mockResolvedValueOnce([pendingRecord(ORDER)]).mockResolvedValueOnce([approved()]);
    expect(((await run("amphora_approve", `collection:${CHANGE}`)) as any).status).toBe("confirmed");
    expect((await change()).state).toBe("approved");
  });

  it("refused before anything is sent when Amphora no longer holds the return PENDING", async () => {
    const { submissionId } = await committed();
    amphora.byIds.mockResolvedValue([approved()]);
    const out: any = await run("amphora_approve", `collection:${CHANGE}`);
    expect(out).toMatchObject({ status: "rejected", state: "refused" });
    expect(amphora.approve).not.toHaveBeenCalled();
    expect((await change()).state).toBe("failed");
    expect(await holderOf(submissionId)).toEqual({ holder: null, holder_method_change: null });
  });

  it("withheld by its claim guard when the frozen parcel changed after the prepare: refused, the change fails", async () => {
    const { registrationId } = await committed();
    amphora.byIds.mockImplementation(async () => {
      // Between the prepare's read and the claim: the parcel stops holding the frozen return.
      await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 999' WHERE id = $1`, [registrationId]);
      return [pendingRecord(ORDER)];
    });
    const out: any = await run("amphora_approve", `collection:${CHANGE}`);
    expect(out.status).toBe("withheld");
    expect(amphora.approve).not.toHaveBeenCalled();
    expect((await effect("amphora_approve", `collection:${CHANGE}`)).state).toBe("refused");
    expect((await change()).state).toBe("failed");
    expect(await alerts()).toContain(`method-change-failed:${CHANGE}`);
  });

  it("the kind guard: a change that is not committed is never approved", async () => {
    await committed();
    await q(`UPDATE method_changes SET state = 'approved' WHERE id = $1`, [CHANGE]);
    const out: any = await run("amphora_approve", `collection:${CHANGE}`);
    expect(out).toMatchObject({ status: "rejected", state: "refused" });
    expect(amphora.approve).not.toHaveBeenCalled();
  });
});

describe("the pickup ticket `pickup:<id>` (C4, R3-5)", () => {
  async function approvedChange() {
    const fixture = await committed();
    amphora.approve.mockResolvedValue(approved());
    await run("amphora_approve", `collection:${CHANGE}`);
    return fixture;
  }

  it("waits while the approve is not confirmed; nothing is read or written", async () => {
    await committed();
    const out: any = await runAsk();
    expect(out.status).toBe("waiting");
    expect(amphora.tickets).not.toHaveBeenCalled();
  });

  it("no open ticket: creates one on the FROZEN ORDER id (a RET return's SHP order), keeps the id the create answer names once read back on that order; ticket_sent, hold released", async () => {
    const { submissionId } = await approvedChange();
    amphora.tickets
      .mockResolvedValueOnce([{ gap: "order SHP 1 API", scope: "order", entity_id: "SHP 1", is_closed: false }])
      .mockResolvedValueOnce([{ gap: TICKET, scope: "order", entity_id: AMPHORA_ORDER(ORDER), is_closed: false }]);
    // cm-plan N1 R2-1: the documented create answer names the ticket; it is verified by reading it back on the order.
    amphora.create.mockResolvedValue({ ticket_id: TICKET, order_id: AMPHORA_ORDER(ORDER) });
    const out: any = await runAsk();
    expect(out).toMatchObject({ status: "confirmed", externalId: TICKET });
    expect(amphora.tickets.mock.calls.every((c) => c[0] === AMPHORA_ORDER(ORDER))).toBe(true);
    expect(amphora.create.mock.calls[0][0]).toMatchObject({ orderId: AMPHORA_ORDER(ORDER), subcategory: "order chn_ret" });
    const c = await change();
    expect(amphora.create.mock.calls[0][0].message).toContain(AMPHORA_RETURN(ORDER));
    expect(amphora.create.mock.calls[0][0].message).toContain(String(c.requested_date instanceof Date ? c.requested_date.toISOString().slice(0, 10) : c.requested_date).slice(0, 10));
    expect(c).toMatchObject({ state: "ticket_sent", ticket_id: TICKET });
    expect(await holderOf(submissionId)).toEqual({ holder: null, holder_method_change: null });
  });

  it("an open order ticket on that order: replies on it by its id, opens nothing", async () => {
    await approvedChange();
    amphora.tickets.mockResolvedValue([{ gap: TICKET, scope: "order", entity_id: AMPHORA_ORDER(ORDER), is_closed: false }]);
    amphora.say.mockResolvedValue(undefined);
    const out: any = await runAsk();
    expect(out).toMatchObject({ status: "confirmed", externalId: TICKET });
    expect(amphora.say.mock.calls[0][0]).toBe(TICKET);
    expect(amphora.create).not.toHaveBeenCalled();
    expect((await change()).ticket_id).toBe(TICKET);
  });

  it("a failed read before any write is not-sent: the claim is released for a retry", async () => {
    await approvedChange();
    amphora.tickets.mockRejectedValue(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    await expect(runAsk()).rejects.toThrow(/not sent/);
    expect((await askEffect()).state).toBe("undispatched");
    expect(amphora.create).not.toHaveBeenCalled();
  });

  it("Amphora refuses the ticket: rejected, the change fails and its hold is released, alerted once", async () => {
    const { submissionId } = await approvedChange();
    amphora.tickets.mockResolvedValue([]);
    amphora.create.mockRejectedValue(Object.assign(new Error("422"), { isAxiosError: true, response: { status: 422, data: "order not found" } }));
    const out: any = await runAsk();
    expect(out).toMatchObject({ status: "rejected", state: "rejected" });
    expect((await change()).state).toBe("failed");
    expect(await holderOf(submissionId)).toEqual({ holder: null, holder_method_change: null });
    expect((await alerts()).filter((k: string) => k === `method-change-failed:${CHANGE}`)).toHaveLength(1);
  });

  it("an unknown pickup keeps the hold; an operator's resolve-effect --rejected fails the change and releases it", async () => {
    const { submissionId } = await approvedChange();
    amphora.tickets.mockResolvedValue([]);
    amphora.create.mockRejectedValue(Object.assign(new Error("timeout"), { code: "ECONNABORTED" }));
    expect(((await runAsk()) as any).status).toBe("unknown");
    expect(await holderOf(submissionId)).toEqual({ holder: "method_change", holder_method_change: CHANGE });
    const { resolveEffect } = await import("@/lib/lifecycle/resolveEffect");
    const id = String((await askEffect()).id);
    const out = await resolveEffect(systemTarget("ops"), id, { verb: "rejected", by: "santi", evidence: "no ticket in Amphora" } as any, { write: true });
    expect(out).toMatchObject({ ok: true, written: true });
    expect((await change()).state).toBe("failed");
    expect(await holderOf(submissionId)).toEqual({ holder: null, holder_method_change: null });
  });
});
