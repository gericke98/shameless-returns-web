import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_ORDER, changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// Codex code review 283822e K4 on the REAL migrations (PGlite): a change's
// booking belongs to its FROZEN parcel only while that parcel is the return's
// live parcel. Reissue and both cancellation paths fail a bound change in
// their own statement (`target-replaced` / `cancelled`), supersede its unsent
// emails and alert; confirmCollection and the parcel notice's claim re-check
// the request's target under the shared locks (cm-plan N1 R3-a); /success
// reads a change only while it holds.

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
  wakeLifecycleForChange: async () => null,
}));

import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { confirmCollection } from "@/lib/collection/confirm";
import { claimForCancellation, finishCancellation } from "@/lib/server/submissionScope";
import { successInputOf } from "@/lib/server/successRead";
import * as ops from "@/lib/parcels/ops";
import { systemTarget } from "@/lib/server/identity";
import { vid, vsub } from "./support/verified";
import { confirmClaimedCancel } from "./support/cancelCommand";
import { refreshRegistration } from "@/lib/parcels/refresh";
import { Budget } from "@/lib/budget";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const KEY = (n: number) => `eeeeeeee-0000-4000-8000-00000000000${n}`;
const job = systemTarget(ORDER, "test");
const sys = systemTarget("test");
const mint = (orderId: string) => systemTarget(orderId, "test");
const TICKET = `order ${AMPHORA_ORDER(ORDER)} API`;
const STAMP = "2026-12-04T10:15:00.123Z";
const W = { write: true };

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  await q(`DELETE FROM ops_alerts`);
  sent.messages.length = 0;
  for (const f of Object.values(amphora)) f.mockReset();
  amphora.byIds.mockResolvedValue([pendingRecord(ORDER)]);
});

const effect = async (kind: string, key: string) =>
  (await q(`SELECT * FROM shipment_effects WHERE method_change_id = $1 AND kind = $2 AND command_key = $3`, [CHANGE, kind, key]))[0];
const run = async (kind: string, key: string) => dispatchEffect(job, { effectId: String((await effect(kind, key)).id), orderId: ORDER });
/** cm-plan N1: the change's collection ask is its request's (the parcel's effect), not the change's. */
const askEffect = async () =>
  (await q(`SELECT e.* FROM shipment_effects e JOIN collection_requests c ON c.id = e.collection_request_id
             WHERE c.method_change_id = $1 AND e.kind = 'amphora_pickup'`, [CHANGE]))[0];
const runAsk = async () => dispatchEffect(job, { effectId: String((await askEffect()).id), orderId: ORDER });
// cm-plan N1: the date is the change's collection request's (kept through its invalidation).
const change = async () =>
  (
    await q(
      `SELECT mc.state, mc.failure, to_char(c.confirmed_date, 'YYYY-MM-DD') AS confirmed_date
         FROM method_changes mc LEFT JOIN collection_requests c ON c.method_change_id = mc.id WHERE mc.id = $1`,
      [CHANGE]
    )
  )[0];
const requestOf = async () => String((await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [CHANGE]))[0].id);
/** The parcel's ONE "booked for <date>" notice: the change's request's milestone:collection (R3-b). */
const notice = async () =>
  (await q(`SELECT e.* FROM shipment_effects e JOIN collection_requests c ON c.id = e.collection_request_id
             WHERE c.method_change_id = $1 AND e.kind = 'notify'`, [CHANGE]))[0];
const runNotice = async () => dispatchEffect(job, { effectId: String((await notice()).id), orderId: ORDER });
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((a) => a.dedupe_key);
const changeEffects = async () =>
  q(`SELECT kind, command_key, state FROM shipment_effects WHERE method_change_id = $1 ORDER BY kind, command_key`, [CHANGE]);
const ticketList = () => [
  {
    gap: TICKET,
    entity_id: AMPHORA_ORDER(ORDER),
    scope: "order",
    is_closed: false,
    messages: [{ date: STAMP, side: "amphora", user: "ops", message: "Recogida el 10/12" }],
  },
];
const confirm = async (n: number) =>
  confirmCollection(
    mint,
    { confirmationId: KEY(n), requestId: await requestOf(), request: { date: weekdayIn(7), ticketId: TICKET, messageStamp: STAMP, by: "santi" } },
    { readTickets: async () => ticketList(), start: async () => undefined }
  );

/** The change requested and committed: it HOLDS its submission while its sends are in flight. */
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

/** Codex's set-up: the change committed, then the REAL approve and pickup effects — the pickup releases the hold. */
async function ticketSent() {
  const fixture = await committed();
  amphora.approve.mockResolvedValue({ ...pendingRecord(ORDER), internal_status: "APROVED" });
  expect(((await run("amphora_approve", `collection:${CHANGE}`)) as any).status).toBe("confirmed");
  amphora.tickets.mockResolvedValue([{ gap: TICKET, scope: "order", entity_id: AMPHORA_ORDER(ORDER), is_closed: false }]);
  amphora.say.mockResolvedValue(undefined);
  expect(((await runAsk()) as any).status).toBe("confirmed");
  expect((await change()).state).toBe("ticket_sent");
  expect(await q(`SELECT holder FROM return_submissions WHERE id = $1`, [fixture.submissionId])).toEqual([{ holder: null }]);
  return fixture;
}

const reissue = (registrationId: string) =>
  ops.reissue(sys as any, { registrationId, labelId: null, locator: null, carrier: null, by: "santi", evidence: "new label" }, W);

describe("K4: reissue fails a change bound to the old parcel, in its own statement", () => {
  it("Codex's reproduction: the old ticket can no longer confirm, nothing booked is sent", async () => {
    const { registrationId } = await ticketSent();
    const out = await reissue(registrationId);
    expect(out).toMatch(/^superseded .*method change\(s\) failed \(target-replaced\): dddddddd/);
    expect(await change()).toMatchObject({ state: "failed", failure: "target-replaced" });
    // The arranging email was never sent: superseded with the change.
    expect(await changeEffects()).toContainEqual({ kind: "notify", command_key: `collection-arranging:${CHANGE}`, state: "superseded" });
    expect(await alerts()).toEqual([`method-change-failed:${CHANGE}`]);

    const answer = await confirm(1);
    expect(answer).toMatchObject({ kind: "answered", state: "refused", refusal: "not-awaiting-confirmation" });
    expect((await notice()).state).toBe("superseded");
    expect(sent.messages).toEqual([]);
    expect((await change()).state).toBe("failed");
  });

  it("a confirmed change keeps its date as history, fails, and its unsent booked email is withdrawn", async () => {
    const { registrationId } = await ticketSent();
    expect(await confirm(1)).toMatchObject({ state: "confirmed" });
    await reissue(registrationId);
    expect(await change()).toMatchObject({ state: "failed", failure: "target-replaced", confirmed_date: weekdayIn(7) });
    expect((await notice()).state).toBe("superseded");
    expect(sent.messages).toEqual([]);
  });

  it("a change already terminal (done) is left as it is", async () => {
    const { registrationId } = await ticketSent();
    await confirm(1);
    expect(((await runNotice()) as any).status).toBe("confirmed");
    expect((await change()).state).toBe("done");
    expect(await reissue(registrationId)).not.toMatch(/method change/);
    expect((await change()).state).toBe("done");
    expect(await alerts()).toEqual([]);
  });
});

describe("K4: confirm and the booked email re-check the target under the locks", () => {
  /** The parcel stops holding the frozen Amphora return behind the change's back (what no current writer may do without failing it). */
  async function targetMovedBehindTheChange(registrationId: string, _shipmentId: string) {
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 777' WHERE id = $1`, [registrationId]);
  }

  it("confirm refuses target-not-current; no booked email", async () => {
    const { registrationId, shipmentId } = await ticketSent();
    await targetMovedBehindTheChange(registrationId, shipmentId);
    expect(await confirm(1)).toMatchObject({ kind: "answered", state: "refused", refusal: "target-not-current" });
    expect((await change()).state).toBe("ticket_sent");
    expect((await notice()).collection_confirmation_id).toBeNull();
  });

  it("the booked email's claim is withheld once the target is no longer current: nothing sent", async () => {
    const { registrationId, shipmentId } = await ticketSent();
    expect(await confirm(1)).toMatchObject({ state: "confirmed" });
    await targetMovedBehindTheChange(registrationId, shipmentId);
    const out: any = await runNotice();
    expect(out.status).toBe("withheld");
    expect((await notice()).state).toBe("refused");
    expect(sent.messages).toEqual([]);
  });

  it("control: with the target current the booked email is sent and the change is done", async () => {
    await ticketSent();
    await confirm(1);
    expect(((await runNotice()) as any).status).toBe("confirmed");
    expect(sent.messages).toHaveLength(1);
  });
});

describe("K4: both cancellation paths fail a bound change (`cancelled`)", () => {
  it("the registration cancel command", async () => {
    const { registrationId } = await ticketSent();
    const providers = {
      amphoraCancel: async () => ({ kind: "confirmed" }) as const,
      shopifyCancel: async () => ({ ok: true }),
      refundSender: async () => {
        throw new Error("a free return refunds nothing");
      },
      finish: async (orderId: string, ids: string[], commandId: string) =>
        (await import("@/lib/parcels/providers")).registrationCancelFinisher((id) => vid(id))(orderId, ids, commandId),
    };
    expect(await ops.cancelRegistration(sys as any, { registrationId, by: "santi" }, providers as any, W)).toMatch(/^cancelled parcel/);
    expect(await change()).toMatchObject({ state: "failed", failure: "cancelled" });
    expect(await changeEffects()).toContainEqual({ kind: "notify", command_key: `collection-arranging:${CHANGE}`, state: "superseded" });
    expect(await alerts()).toContain(`method-change-failed:${CHANGE}`);
    expect(await confirm(1)).toMatchObject({ state: "refused", refusal: "not-awaiting-confirmation" });
  });

  it("the customer's cancel (its claim; the finishing transaction finds it already failed)", async () => {
    const { submissionId } = await ticketSent();
    const sub = vsub(ORDER, submissionId);
    expect(await claimForCancellation(sub)).toBe("claimed");
    await finishCancellation(vid(ORDER), [sub], await confirmClaimedCancel(env.pg, submissionId));
    expect(await change()).toMatchObject({ state: "failed", failure: "cancelled" });
    expect(await changeEffects()).toContainEqual({ kind: "notify", command_key: `collection-arranging:${CHANGE}`, state: "superseded" });
    expect(await alerts()).toContain(`method-change-failed:${CHANGE}`);
  });
});

describe("N1 REV 3 R3-a: the cancel CLAIM fails the change — never later", () => {
  const holderOf = async (id: string) => (await q(`SELECT holder, holder_command FROM return_submissions WHERE id = $1`, [id]))[0];

  it("the customer's claim alone: the change is failed and its notice superseded before any Amphora answer; confirm refuses", async () => {
    const { submissionId } = await ticketSent();
    expect(await claimForCancellation(vsub(ORDER, submissionId))).toBe("claimed");
    // No confirmation yet: the command is undispatched.
    expect(await q(`SELECT state FROM registration_commands WHERE $1 = ANY (members)`, [submissionId])).toEqual([{ state: "undispatched" }]);
    expect(await change()).toMatchObject({ state: "failed", failure: "cancelled" });
    expect(await changeEffects()).toContainEqual({ kind: "notify", command_key: `collection-arranging:${CHANGE}`, state: "superseded" });
    expect(await alerts()).toContain(`method-change-failed:${CHANGE}`);
    expect(await confirm(1)).toMatchObject({ state: "refused", refusal: "not-awaiting-confirmation" });
    expect((await notice()).state).toBe("superseded");
  });

  it("a confirmed change whose booked email is unsent: the claim withdraws the email; nothing is sent", async () => {
    const { submissionId } = await ticketSent();
    expect(await confirm(1)).toMatchObject({ state: "confirmed" });
    expect(await claimForCancellation(vsub(ORDER, submissionId))).toBe("claimed");
    expect(await change()).toMatchObject({ state: "failed", failure: "cancelled", confirmed_date: weekdayIn(7) });
    expect((await notice()).state).toBe("superseded");
    expect(sent.messages).toEqual([]);
  });

  it("the cancel is then rejected by Amphora: the hold is released, the change STAYS failed (the customer may ask again)", async () => {
    const { submissionId } = await ticketSent();
    const { claimForCancellationWithPayments } = await import("@/lib/server/submissionScope");
    const { dispatchCustomerCancel, loadCommand } = await import("@/lib/cancellation/customer");
    const claim = await claimForCancellationWithPayments(vsub(ORDER, submissionId));
    expect(claim.outcome).toBe("claimed");
    const out = await dispatchCustomerCancel(vid(ORDER), (await loadCommand(claim.commandId!))!, { shopifyReturnId: "gid://shopify/Return/1" }, { returnId: "RET 1" },
      async () => ({ kind: "rejected", detail: "HTTP 409" }));
    expect(out.kind).toBe("rejected");
    expect(await holderOf(submissionId)).toEqual({ holder: null, holder_command: null });
    expect(await change()).toMatchObject({ state: "failed", failure: "cancelled" });
  });

  it("the registration cancel's claim fails it too, even when Amphora's answer is unknown", async () => {
    const { registrationId } = await ticketSent();
    const providers = {
      amphoraCancel: async () => ({ kind: "unknown", detail: "socket hang up" }) as const,
      shopifyCancel: async () => ({ ok: true }),
      refundSender: async () => {
        throw new Error("nothing is owed while the cancel is unknown");
      },
      finish: async () => {
        throw new Error("nothing finishes while the cancel is unknown");
      },
    };
    expect(await ops.cancelRegistration(sys as any, { registrationId, by: "santi" }, providers as any, W)).toMatch(/unknown/);
    expect(await change()).toMatchObject({ state: "failed", failure: "cancelled" });
  });
});

describe("N1 REV 3 R3-a: holders are reciprocal", () => {
  it("while a method change holds (its sends in flight), BOTH cancel claims refuse `held` and nothing is written", async () => {
    const { submissionId, registrationId } = await committed();
    expect(await q(`SELECT holder FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ holder: "method_change" }]);
    expect(await claimForCancellation(vsub(ORDER, submissionId))).toBe("held");
    expect(await ops.cancelRegistration(sys as any, { registrationId, by: "santi" }, {} as any, W)).toMatch(/^refused: cancel-refused:held/);
    expect(await q(`SELECT id FROM registration_commands`)).toEqual([]);
    expect(await q(`SELECT payment_id FROM payment_refunds`)).toEqual([]);
    expect((await change()).state).toBe("committed");
  });

  it("an `unknown` send keeps the change's hold: the cancel claims still refuse `held`", async () => {
    const { submissionId } = await committed();
    amphora.approve.mockRejectedValue(new Error("socket hang up"));
    expect(((await run("amphora_approve", `collection:${CHANGE}`)) as any).status).toBe("unknown");
    expect(await q(`SELECT holder FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ holder: "method_change" }]);
    expect(await claimForCancellation(vsub(ORDER, submissionId))).toBe("held");
  });

  it("while a cancellation holds, a new method change is refused `held`", async () => {
    const fixture = await changeableSelf(q, ORDER);
    expect(await claimForCancellation(vsub(ORDER, fixture.submissionId))).toBe("claimed");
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
    expect(out.change).toMatchObject({ state: "refused", refusal: "held" });
  });
});

describe("K4: /success reads a change only while its target is current", () => {
  it("before the reissue it shows the change; after, none", async () => {
    const { submissionId, registrationId } = await ticketSent();
    expect((await successInputOf(ORDER, submissionId))?.change).toMatchObject({ state: "ticket_sent" });
    await reissue(registrationId);
    expect((await successInputOf(ORDER, submissionId))?.change).toBeNull();
  });

  it("a done change whose parcel was later re-issued is not shown as booked", async () => {
    const { submissionId, registrationId } = await ticketSent();
    await confirm(1);
    await runNotice();
    expect((await successInputOf(ORDER, submissionId))?.change).toMatchObject({ state: "done" });
    await reissue(registrationId);
    expect((await successInputOf(ORDER, submissionId))?.change).toBeNull();
  });
});

describe("cm-plan N1: the booking is the change's collection request's, never a carrier assignment", () => {
  const collectionEffects = (registrationId: string) =>
    q(`SELECT id, state FROM shipment_effects WHERE registration_id = $1 AND command_key = 'milestone:collection'`, [registrationId]);
  const requestRow = async () =>
    (await q(`SELECT state, to_char(confirmed_date, 'YYYY-MM-DD') AS confirmed_date, confirmation_id FROM collection_requests WHERE method_change_id = $1`, [CHANGE]))[0];

  it("Codex's reproduction: APROVED + UPS + a tracking number on an unconfirmed change plans NO collection email", async () => {
    const { registrationId } = await ticketSent();
    amphora.byIds.mockResolvedValue([pendingRecord(ORDER, { internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z999", carrier_url: null })]);
    await refreshRegistration(sys as any, registrationId, Budget.of(60_000));
    expect(await q(`SELECT locator, carrier FROM parcel_registrations WHERE id = $1`, [registrationId])).toEqual([{ locator: "1Z999", carrier: "UPS" }]);
    // The parcel's ONE notice was planned with the change's request at commit; the refresh adds none and sends nothing.
    const notices = await collectionEffects(registrationId);
    expect(notices.map((n: any) => n.state)).toEqual(["undispatched"]);
    expect((await change()).state).toBe("ticket_sent");
    expect(sent.messages).toEqual([]);
  });

  it("the notice waits (its prerequisite) on an unconfirmed request, even with a tracking number; once confirmed, it goes", async () => {
    const { registrationId } = await ticketSent();
    await q(`UPDATE parcel_registrations SET locator = '1Z999', carrier = 'UPS' WHERE id = $1`, [registrationId]);
    const [{ id }] = await collectionEffects(registrationId);
    expect(((await dispatchEffect(job, { effectId: String(id), orderId: ORDER })) as any).status).toBe("waiting");
    expect(sent.messages).toEqual([]);
    expect(await confirm(1)).toMatchObject({ state: "confirmed" });
    expect(((await dispatchEffect(job, { effectId: String(id), orderId: ORDER })) as any).status).toBe("confirmed");
    expect(sent.messages[0].htmlBody).toContain("1Z999");
  });

  it("confirmCollection is the writer: the request names its confirmation, which names who, the stamp and the observation", async () => {
    await ticketSent();
    expect(await requestRow()).toMatchObject({ state: "asked", confirmation_id: null });
    expect(await confirm(1)).toMatchObject({ state: "confirmed" });
    expect(await requestRow()).toEqual({ state: "confirmed", confirmed_date: weekdayIn(7), confirmation_id: KEY(1) });
    const [c] = await q(`SELECT request, observation_id FROM collection_confirmations WHERE id = $1`, [KEY(1)]);
    expect(c.request).toMatchObject({ by: "santi", messageStamp: STAMP, ticketId: TICKET, date: weekdayIn(7) });
    expect(c.observation_id).not.toBeNull();
  });

  it("a refused confirmation records nothing on the request", async () => {
    const { registrationId } = await ticketSent();
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 777' WHERE id = $1`, [registrationId]);
    expect(await confirm(1)).toMatchObject({ state: "refused", refusal: "target-not-current" });
    expect(await requestRow()).toMatchObject({ state: "asked", confirmation_id: null });
  });
});
