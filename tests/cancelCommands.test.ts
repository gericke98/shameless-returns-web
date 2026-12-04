import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { bindPaidSubmission, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { sys, vid, vsub } from "./support/verified";
import type { RefundDispatch } from "@/lib/server/refundPayment";
import { cancelRecoveryForTests } from "./support/cancelRecovery";

// Codex code review 283822e K1, on the REAL migrations (PGlite): a
// cancellation OWNS its refunds. Both paths run on one durable command whose
// claim records one obligation per frozen payment, `conditional` on it; the
// statement that records Amphora's answer makes them owed (confirmed) or void
// (rejected/refused); settlement-recovery resumes every unfinished command.
//
// Codex's reproduction: pause after Amphora cancelled, before the obligation
// write — payment_refunds stayed empty, recovery sent nothing, the customer
// was never refunded. Here the pause leaves the obligations OWED already, and
// recovery finishes the cancel and refunds once.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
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

const stripe = { sent: [] as string[] };
const send = async (payment: { id: string; paymentIntent: string }, key: string): Promise<RefundDispatch> => {
  stripe.sent.push(`${key}|${payment.paymentIntent}`);
  return { kind: "confirmed", externalId: `re_${stripe.sent.length}`, evidence: { status: "succeeded" } };
};
// The ledger's default sender (recoverPaymentRefunds): the same fake Stripe.
vi.mock("@/lib/server/refundPayment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/refundPayment")>()),
  sendPaymentRefund: (payment: { id: string; paymentIntent: string }) => send(payment, `payment-refund:${payment.id}`),
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const FAR = () => Date.now() + 60_000;
const shopify = { cancelled: [] as string[] };
const customerDeps = () => ({
  shopifyCancel: async (gid: string) => {
    shopify.cancelled.push(gid);
    return { ok: true };
  },
  refundSender: send,
  startNotice: async () => undefined,
});

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  stripe.sent.length = 0;
  shopify.cancelled.length = 0;
});

/** A paid, accepted, not-yet-collected submission of order 100, with its Shopify return. */
async function paid() {
  const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
  await bindPaidSubmission(env.pg, s.id, 500, "pi_1");
  const [{ payment_id }] = await q(`SELECT payment_id FROM return_submissions WHERE id = $1`, [s.id]);
  return { sub: s, paymentId: String(payment_id) };
}
const refundState = async (paymentId: string) => (await q(`SELECT state, command_id FROM payment_refunds WHERE payment_id = $1`, [paymentId]))[0];
const commandOf = async (submissionId: string) =>
  (await q(`SELECT id, state, kind FROM registration_commands WHERE $1 = ANY (members) ORDER BY created_at DESC LIMIT 1`, [submissionId]))[0];
const holderOf = async (submissionId: string) =>
  (await q(`SELECT state, holder, holder_command FROM return_submissions WHERE id = $1`, [submissionId]))[0];
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((a) => a.dedupe_key);

async function claim(submissionId: string) {
  const { claimForCancellationWithPayments } = await import("@/lib/server/submissionScope");
  const out = await claimForCancellationWithPayments(vsub("100", submissionId));
  expect(out.outcome).toBe("claimed");
  const { loadCommand } = await import("@/lib/cancellation/customer");
  return (await loadCommand(out.commandId!))!;
}
async function dispatch(command: any, answer: any) {
  const { dispatchCustomerCancel } = await import("@/lib/cancellation/customer");
  return dispatchCustomerCancel(vid("100"), command, { shopifyReturnId: "gid://shopify/Return/1" }, { returnId: "RET 9" }, async () => answer);
}
async function recover() {
  const { recoverCancelCommands } = await import("@/lib/cancellation/recovery");
  return recoverCancelCommands(sys, cancelRecoveryForTests({ customer: customerDeps() }), { deadline: FAR() });
}

describe("K1: the customer's cancel owns its refunds", () => {
  it("the claim records the obligation CONDITIONAL — never sendable — in the same statement as the command and the hold", async () => {
    const { sub, paymentId } = await paid();
    const command = await claim(sub.id);
    expect(command).toMatchObject({ kind: "customer-cancel", state: "undispatched", payments: [paymentId], members: [sub.id] });
    expect(await refundState(paymentId)).toEqual({ state: "conditional", command_id: command.id });
    expect(await holderOf(sub.id)).toMatchObject({ holder: "cancellation", holder_command: command.id });
    const { recoverPaymentRefunds } = await import("@/lib/payments/refundLedger");
    await recoverPaymentRefunds(sys, { deadline: FAR() });
    expect(stripe.sent).toEqual([]);
  });

  it("Codex's reproduction: paused right after Amphora confirmed — the refund is already owed; recovery finishes and refunds ONCE", async () => {
    const { sub, paymentId } = await paid();
    const command = await claim(sub.id);
    expect(await dispatch(command, { kind: "confirmed" })).toEqual({ kind: "confirmed" });
    // The request dies here: no Shopify cancel, no finish, no refund dispatch.
    expect(await refundState(paymentId)).toEqual({ state: "undispatched", command_id: command.id });
    expect((await commandOf(sub.id)).state).toBe("confirmed");
    // Another customer claim answers `cancelled` (the hold is the command's).
    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    expect(await claimForCancellation(vsub("100", sub.id))).toBe("cancelled");

    const { runs } = await recover();
    expect(runs).toEqual([expect.objectContaining({ command: command.id, kind: "customer-cancel", from: "confirmed" })]);
    expect(shopify.cancelled).toEqual(["gid://shopify/Return/1"]);
    expect((await holderOf(sub.id)).state).toBe("cancelled");
    expect((await commandOf(sub.id)).state).toBe("finished");
    expect(stripe.sent).toEqual([`payment-refund:${paymentId}|pi_1`]);
    expect((await refundState(paymentId)).state).toBe("confirmed");

    // Again: nothing more is sent.
    expect((await recover()).runs).toEqual([]);
    const { recoverPaymentRefunds } = await import("@/lib/payments/refundLedger");
    await recoverPaymentRefunds(sys, { deadline: FAR() });
    expect(stripe.sent).toHaveLength(1);
  });

  it("the same, through the cron's sweep (recoverSettlements)", async () => {
    const { sub, paymentId } = await paid();
    await dispatch(await claim(sub.id), { kind: "confirmed" });
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const report = await recoverSettlements(sys, { deadline: FAR(), cancellation: cancelRecoveryForTests({ customer: customerDeps() }) });
    expect(report.cancelCommands).toHaveLength(1);
    expect(stripe.sent).toEqual([`payment-refund:${paymentId}|pi_1`]);
  });

  it("Amphora refuses: the obligation is VOID (kept), the hold released — in the outcome's statement; recovery never refunds", async () => {
    const { sub, paymentId } = await paid();
    const command = await claim(sub.id);
    expect(await dispatch(command, { kind: "rejected", detail: "HTTP 409" })).toMatchObject({ kind: "rejected" });
    expect(await refundState(paymentId)).toEqual({ state: "void", command_id: command.id });
    expect(await holderOf(sub.id)).toMatchObject({ state: "accepted", holder: null, holder_command: null });
    expect((await recover()).runs).toEqual([]);
    const { recoverPaymentRefunds } = await import("@/lib/payments/refundLedger");
    await recoverPaymentRefunds(sys, { deadline: FAR() });
    expect(stripe.sent).toEqual([]);

    // The customer asks again: the void obligation is re-armed for the NEW command, history kept.
    const again = await claim(sub.id);
    expect(await refundState(paymentId)).toEqual({ state: "conditional", command_id: again.id });
    const [{ outcome }] = await q(`SELECT outcome FROM payment_refunds WHERE payment_id = $1`, [paymentId]);
    expect(JSON.stringify(outcome)).toContain(command.id);
  });

  it("no answer from Amphora: `unknown`, alerted, refunds stay conditional; a human's confirmed makes them owed, recovery refunds once", async () => {
    const { sub, paymentId } = await paid();
    const command = await claim(sub.id);
    expect(await dispatch(command, { kind: "unknown", detail: "socket hang up" })).toMatchObject({ kind: "unknown" });
    expect((await commandOf(sub.id)).state).toBe("unknown");
    expect(await alerts()).toContain(`cancel-command-unknown:${command.id}`);
    expect((await refundState(paymentId)).state).toBe("conditional");
    expect((await recover()).runs).toEqual([]);
    expect(stripe.sent).toEqual([]);

    const ops = await import("@/lib/parcels/ops");
    expect(
      await ops.resolveCancel(sys, { commandId: command.id, verdict: "confirmed", by: "santi", evidence: "cancelled in Amphora" }, { write: true })
    ).toMatch(/confirmed: its refunds are owed/);
    expect((await refundState(paymentId)).state).toBe("undispatched");
    await recover();
    expect((await holderOf(sub.id)).state).toBe("cancelled");
    expect(stripe.sent).toEqual([`payment-refund:${paymentId}|pi_1`]);
  });

  it("a crash mid-send (dispatched past the fence): recovery records `unknown` and alerts; Amphora is never asked again", async () => {
    const { sub, paymentId } = await paid();
    const command = await claim(sub.id);
    await q(`UPDATE registration_commands SET state = 'dispatched', claim_token = gen_random_uuid(), dispatched_at = now() - interval '1 day' WHERE id = $1`, [command.id]);
    expect((await recover()).runs).toEqual([expect.objectContaining({ command: command.id, result: "unknown" })]);
    expect(await alerts()).toContain(`cancel-command-unknown:${command.id}`);
    expect((await refundState(paymentId)).state).toBe("conditional");
    expect(await holderOf(sub.id)).toMatchObject({ holder: "cancellation" });
  });

  it("a request that died between claim and send: recovery refuses the command past the fence — void, hold released", async () => {
    const { sub, paymentId } = await paid();
    const command = await claim(sub.id);
    expect((await recover()).runs).toEqual([]); // inside the fence: the request may still be running
    await q(`UPDATE registration_commands SET created_at = now() - interval '1 day' WHERE id = $1`, [command.id]);
    expect((await recover()).runs).toEqual([expect.objectContaining({ command: command.id, result: "refused" })]);
    expect((await refundState(paymentId)).state).toBe("void");
    expect(await holderOf(sub.id)).toMatchObject({ state: "accepted", holder: null });
  });
});

describe("K1: the registration cancel owns its refunds the same way", () => {
  const providers = (over: Record<string, unknown> = {}) => ({
    amphoraCancel: async () => ({ kind: "confirmed" }) as const,
    shopifyCancel: async () => ({ ok: true }),
    refundSender: send,
    finish: async (orderId: string, ids: string[], commandId: string) =>
      (await import("@/lib/parcels/providers")).registrationCancelFinisher((id) => vid(id))(orderId, ids, commandId),
    ...over,
  });

  it("Codex's reproduction: the process dies after Amphora confirmed — the refund is owed; recovery finishes and refunds once", async () => {
    const { sub, paymentId } = await paid();
    const ops = await import("@/lib/parcels/ops");
    const crash = providers({
      shopifyCancel: async () => {
        throw new Error("process terminated");
      },
    });
    await expect(ops.cancelRegistration(sys, { registrationId: sub.registrationId!, by: "santi" }, crash as any, { write: true })).rejects.toThrow(
      /terminated/
    );
    const command = await commandOf(sub.id);
    expect(command).toMatchObject({ kind: "amphora_cancel", state: "confirmed" });
    expect(await refundState(paymentId)).toEqual({ state: "undispatched", command_id: command.id });

    const { recoverCancelCommands } = await import("@/lib/cancellation/recovery");
    const out = await recoverCancelCommands(sys, cancelRecoveryForTests({ registration: providers() as any }), { deadline: FAR() });
    expect(out.runs).toEqual([expect.objectContaining({ command: command.id, kind: "amphora_cancel" })]);
    expect((await holderOf(sub.id)).state).toBe("cancelled");
    expect(stripe.sent).toEqual([`payment-refund:${paymentId}|pi_1`]);
    expect((await recoverCancelCommands(sys, cancelRecoveryForTests(), { deadline: FAR() })).runs).toEqual([]);
  });

  it("Amphora refuses: void and released, nothing refunded", async () => {
    const { sub, paymentId } = await paid();
    const ops = await import("@/lib/parcels/ops");
    const refused = providers({ amphoraCancel: async () => ({ kind: "rejected", detail: "HTTP 409" }) });
    await ops.cancelRegistration(sys, { registrationId: sub.registrationId!, by: "santi" }, refused as any, { write: true });
    expect((await refundState(paymentId)).state).toBe("void");
    expect(await holderOf(sub.id)).toMatchObject({ holder: null });
    expect(stripe.sent).toEqual([]);
  });

  it("one open cancel per parcel, whichever path opened it", async () => {
    const { sub } = await paid();
    await claim(sub.id);
    const ops = await import("@/lib/parcels/ops");
    expect(await ops.cancelRegistration(sys, { registrationId: sub.registrationId!, by: "santi" }, providers() as any, { write: true })).toMatch(
      /^refused/
    );
    expect(await q(`SELECT kind FROM registration_commands`)).toEqual([{ kind: "customer-cancel" }]);
  });
});
