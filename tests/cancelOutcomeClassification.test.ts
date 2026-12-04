import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import { settlementDatabase } from "./support/settlementDb";
import { bindPaidSubmission, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { sys, vid, vsub } from "./support/verified";
import type { RefundDispatch } from "@/lib/server/refundPayment";
import { cancelRecoveryForTests } from "./support/cancelRecovery";
import { ServiceNotConfigured } from "@/lib/server/serviceEnv";

// cm-plan Q1 (Codex code review 2, finding 1): ONE Amphora cancel classifier,
// with the engine's semantics (lib/lifecycle/providers/amphoraCreate.ts
// classifyAmphoraError). Only evidence that the cancel did NOT happen — a
// definitive 4xx refusal, or a request that provably never left — is
// `rejected` (obligations void, holds released). A 5xx, a timeout, a reset or
// an answer we cannot read after the send is `unknown`: the holds and the
// conditional refunds stay until a human resolves it.
//
// Codex's reproduction: Amphora cancelled the return, then answered HTTP 500.
// The old classifier called every HTTP answer a refusal: the command became
// `rejected`, the refund `void`, the hold was released, and neither recovery
// sent anything — the customer's return was cancelled and never refunded.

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

// The fake Amphora: what its cancel endpoint does, then what it answers.
const amphora = { cancelled: [] as string[], answer: null as null | (() => never) };
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  cancelAmphoraReturn: async (returnId: string) => {
    amphora.cancelled.push(returnId);
    if (amphora.answer) amphora.answer();
    return { id: returnId } as any;
  },
}));

const stripe = { sent: [] as string[] };
const send = async (payment: { id: string; paymentIntent: string }, key: string): Promise<RefundDispatch> => {
  stripe.sent.push(`${key}|${payment.paymentIntent}`);
  return { kind: "confirmed", externalId: `re_${stripe.sent.length}`, evidence: { status: "succeeded" } };
};
vi.mock("@/lib/server/refundPayment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/refundPayment")>()),
  sendPaymentRefund: (payment: { id: string; paymentIntent: string }) => send(payment, `payment-refund:${payment.id}`),
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const FAR = () => Date.now() + 60_000;

function httpError(status: number, data: unknown = { message: `status ${status}` }): never {
  throw new AxiosError(`Request failed with status code ${status}`, "ERR_BAD_RESPONSE", undefined, {}, {
    status,
    statusText: String(status),
    data,
    headers: {},
    config: { headers: new AxiosHeaders() },
  });
}
function transportError(code: string): never {
  throw new AxiosError(`${code} on the way`, code);
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  amphora.cancelled.length = 0;
  amphora.answer = null;
  stripe.sent.length = 0;
});

describe("Q1: the one cancel classifier has the engine's semantics", () => {
  const classify = async (answer: (() => never) | null) => {
    amphora.answer = answer;
    const { amphoraCancelClassified } = await import("@/lib/cancellation/customer");
    return amphoraCancelClassified("RET 9");
  };

  it("a 2xx is the cancel", async () => {
    expect(await classify(null)).toMatchObject({ kind: "confirmed" });
  });

  it.each([500, 502, 503, 504])("HTTP %i after the send is UNKNOWN — the cancel may have happened", async (status) => {
    expect(await classify(() => httpError(status))).toMatchObject({ kind: "unknown", detail: expect.stringContaining(String(status)) });
  });

  it.each(["ECONNRESET", "ETIMEDOUT", "ECONNABORTED"])("a transport failure after the send (%s) is UNKNOWN", async (code) => {
    expect(await classify(() => transportError(code))).toMatchObject({ kind: "unknown" });
  });

  it("an answer we cannot read (a plain throw after the send) is UNKNOWN", async () => {
    expect(
      await classify(() => {
        throw new SyntaxError("Unexpected token < in JSON");
      })
    ).toMatchObject({ kind: "unknown" });
  });

  it.each([400, 401, 403, 404, 409, 422])("a definitive HTTP %i refusal is REJECTED", async (status) => {
    expect(await classify(() => httpError(status))).toMatchObject({ kind: "rejected", detail: expect.stringContaining(String(status)) });
  });

  it("429 (not executed), a request that never left (ECONNREFUSED / ENOTFOUND) and missing configuration are REJECTED — nothing happened", async () => {
    expect(await classify(() => httpError(429))).toMatchObject({ kind: "rejected" });
    expect(await classify(() => transportError("ECONNREFUSED"))).toMatchObject({ kind: "rejected" });
    expect(await classify(() => transportError("ENOTFOUND"))).toMatchObject({ kind: "rejected" });
    expect(
      await classify(() => {
        throw new ServiceNotConfigured("amphora", ["AMPHORA_API_KEY"]);
      })
    ).toMatchObject({ kind: "rejected" });
  });
});

/** A paid, accepted, not-yet-collected submission of order 100, with its Shopify return. */
async function paid() {
  const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
  await bindPaidSubmission(env.pg, s.id, 500, "pi_1");
  const [{ payment_id }] = await q(`SELECT payment_id FROM return_submissions WHERE id = $1`, [s.id]);
  await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 9' WHERE id = $1`, [s.registrationId]);
  return { sub: s, paymentId: String(payment_id) };
}
const refundState = async (paymentId: string) => (await q(`SELECT state FROM payment_refunds WHERE payment_id = $1`, [paymentId]))[0]?.state;
const commandOf = async (submissionId: string) =>
  (await q(`SELECT id, state FROM registration_commands WHERE $1 = ANY (members) ORDER BY created_at DESC LIMIT 1`, [submissionId]))[0];
const holderOf = async (submissionId: string) => (await q(`SELECT state, holder FROM return_submissions WHERE id = $1`, [submissionId]))[0];
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((a) => a.dedupe_key);

describe("Q1: Codex's reproduction — Amphora cancelled, then answered 500", () => {
  it("the customer's cancel: `unknown`, hold kept, refund CONDITIONAL, alerted; a human's confirmed refunds once", async () => {
    const { sub, paymentId } = await paid();
    const { claimForCancellationWithPayments } = await import("@/lib/server/submissionScope");
    const claimed = await claimForCancellationWithPayments(vsub("100", sub.id));
    expect(claimed.outcome).toBe("claimed");
    const { loadCommand, dispatchCustomerCancel } = await import("@/lib/cancellation/customer");
    const command = (await loadCommand(claimed.commandId!))!;

    amphora.answer = () => httpError(500);
    // The production classifier (the default argument).
    const sent = await dispatchCustomerCancel(vid("100"), command, { shopifyReturnId: "gid://shopify/Return/1" }, { returnId: "RET 9" });
    expect(amphora.cancelled).toEqual(["RET 9"]);
    expect(sent).toMatchObject({ kind: "unknown" });
    expect((await commandOf(sub.id)).state).toBe("unknown");
    expect(await refundState(paymentId)).toBe("conditional");
    expect(await holderOf(sub.id)).toMatchObject({ state: "accepted", holder: "cancellation" });
    expect(await alerts()).toContain(`cancel-command-unknown:${command.id}`);

    const { recoverCancelCommands } = await import("@/lib/cancellation/recovery");
    expect((await recoverCancelCommands(sys, cancelRecoveryForTests(), { deadline: FAR() })).runs).toEqual([]);
    expect(stripe.sent).toEqual([]);

    const ops = await import("@/lib/parcels/ops");
    expect(
      await ops.resolveCancel(sys, { commandId: command.id, verdict: "confirmed", by: "santi", evidence: "RET 9 cancelled in Amphora" }, { write: true })
    ).toMatch(/confirmed/);
    const deps = cancelRecoveryForTests({
      customer: { shopifyCancel: async () => ({ ok: true }), refundSender: send, startNotice: async () => undefined },
    });
    await recoverCancelCommands(sys, deps, { deadline: FAR() });
    expect((await holderOf(sub.id)).state).toBe("cancelled");
    expect(stripe.sent).toEqual([`payment-refund:${paymentId}|pi_1`]);
  });

  it("the registration cancel (production providers' classifier): `unknown`, holds kept, refund CONDITIONAL", async () => {
    const { sub, paymentId } = await paid();
    const ops = await import("@/lib/parcels/ops");
    const { cancelProviders } = await import("@/lib/parcels/providers");
    amphora.answer = () => httpError(500);
    const out = await ops.cancelRegistration(
      sys,
      { registrationId: sub.registrationId!, by: "santi" },
      { ...cancelProviders, refundSender: send, finish: async () => undefined } as any,
      { write: true }
    );
    expect(out).toMatch(/outcome unknown/);
    expect(amphora.cancelled).toEqual(["RET 9"]);
    expect((await commandOf(sub.id)).state).toBe("unknown");
    expect(await refundState(paymentId)).toBe("conditional");
    expect(await holderOf(sub.id)).toMatchObject({ state: "accepted", holder: "cancellation" });
    expect(stripe.sent).toEqual([]);
  });

  it("control: a definitive 404 still voids and releases (nothing was cancelled)", async () => {
    const { sub, paymentId } = await paid();
    const ops = await import("@/lib/parcels/ops");
    const { cancelProviders } = await import("@/lib/parcels/providers");
    amphora.answer = () => httpError(404);
    expect(
      await ops.cancelRegistration(
        sys,
        { registrationId: sub.registrationId!, by: "santi" },
        { ...cancelProviders, refundSender: send, finish: async () => undefined } as any,
        { write: true }
      )
    ).toMatch(/Amphora refused/);
    expect(await refundState(paymentId)).toBe("void");
    expect(await holderOf(sub.id)).toMatchObject({ holder: null });
  });
});
