import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedOrder, propose as proposeFixture } from "./support/lifecycleFixture";
import { vid } from "./support/verified";

// F4-1 T9.2: one holder per line, and Stripe's evidence — never age — settles
// a proposal that went to checkout (lib/server/checkoutSettlement.ts). Real
// drizzle/0017 on PGlite, the real proposal / acceptance / abandonment code;
// only Stripe (its session store), the Workflow start and the alert outbox are
// stubbed, at their boundaries.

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

/** Stripe's checkout sessions, as Stripe would answer about them. */
const stripe = {
  sessions: new Map<string, { id: string; status: "open" | "complete" | "expired"; amount_total: number; payment_intent: string | null }>(),
  calls: [] as string[],
  /** What `expire` does to an open session: Stripe expires it, unless the customer paid in the meantime. */
  onExpire: (id: string) => {
    const s = stripe.sessions.get(id)!;
    if (s.status !== "open") throw new Error(`Only Checkout Sessions with a status of open can be expired`);
    s.status = "expired";
  },
};
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        retrieve: async (id: string) => {
          stripe.calls.push(`retrieve:${id}`);
          const s = stripe.sessions.get(id);
          if (!s) throw new Error(`No such checkout.session: ${id}`);
          return {
            id: s.id,
            status: s.status,
            amount_total: s.amount_total,
            currency: "eur",
            payment_status: s.status === "complete" ? "paid" : "unpaid",
            payment_intent: s.payment_intent,
          };
        },
        expire: async (id: string) => {
          stripe.calls.push(`expire:${id}`);
          stripe.onExpire(id);
          return { id };
        },
      },
    },
  }),
}));
const started: Array<{ submissionId: string; generation: number }> = [];
vi.mock("@/lib/lifecycle/run", () => ({
  startLifecycle: async (_job: string, submissionId: string, generation: number) => {
    started.push({ submissionId, generation });
    return { runId: `run-${submissionId}-${generation}`, recorded: true };
  },
}));
const alerts: Array<{ dedupeKey: string; subject: string }> = [];
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async (a: any) => {
    alerts.push(a);
    return true;
  },
  enqueueOpsAlerts: async () => ({ failed: 0 }),
}));

import { applyCheckoutPayment, proposeAgreement, settleCheckoutSession, settleStaleProposals } from "@/lib/server/checkoutSettlement";
import { attachStripeSession, submissionOf } from "@/lib/server/submissionScope";
import { buildAgreement } from "@/lib/agreement";
import { aCommand } from "./support/submitCommand";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "100";
const X = 1001; // the order's first garment (seedOrder)

/** An agreement for the order's first garment, as an exchange that owes 25.00 (so it goes to Stripe). */
const proposalInput = {
  returnMethod: "CORREOS",
  agreement: buildAgreement({
    lines: [{ id: X, action: "CAMBIO", quantity: 1, returnedCents: 3000, replacementCents: 6000, degraded: false }],
    returnLegCents: 500,
    outboundLegCents: 0,
    feeCents: 500,
    selfBooked: false,
    tender: "refund",
  }),
  lines: [
    {
      productsorderId: X,
      shopifyLineItemId: "L1",
      fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/1",
      newVariantId: "gid://shopify/ProductVariant/999",
      newVariantTitle: "M",
      reason: "size",
      notes: null,
    },
  ],
};
const B = () => proposeAgreement(vid(ORDER), { ...proposalInput, command: aCommand() });

/** Proposal A for X, with its checkout session `S` attached (as createStripeUrl would). */
async function awaitingWithSession(status: "open" | "complete" | "expired", sessionId = "cs_A") {
  const a = await proposeFixture(ORDER, "CORREOS", true);
  const [row] = await q(`SELECT stripe_charge_cents FROM return_submissions WHERE id = $1`, [a.id]);
  stripe.sessions.set(sessionId, { id: sessionId, status, amount_total: row.stripe_charge_cents, payment_intent: `pi_${sessionId}` });
  expect(await attachStripeSession(a, sessionId, null)).toEqual({ attached: true });
  return a;
}
const stateOf = async (id: string) => (await q(`SELECT state FROM return_submissions WHERE id = $1`, [id]))[0]?.state;
const holdersOfX = () =>
  q(`SELECT submission_id, submission_state FROM submission_lines
      WHERE productsorder_id = $1 AND submission_state IN ('awaiting_payment', 'processing', 'accepted', 'failed')`, [X]);
const age = (id: string, hours: number) =>
  q(`UPDATE return_submissions SET created_at = now() - make_interval(hours => $2) WHERE id = $1`, [id, hours]);

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  stripe.sessions.clear();
  stripe.calls.length = 0;
  stripe.onExpire = (id) => {
    const s = stripe.sessions.get(id)!;
    if (s.status !== "open") throw new Error(`Only Checkout Sessions with a status of open can be expired`);
    s.status = "expired";
  };
  started.length = 0;
  alerts.length = 0;
  await seedOrder(q, ORDER);
});

describe("one holder per line (drizzle/0017)", () => {
  it("(a) A is processing with X: B's proposal for X conflicts — no Stripe call, no B row", async () => {
    const { acceptFreeSubmission } = await import("@/lib/server/submissionScope");
    const a = await proposeFixture(ORDER, "CORREOS");
    expect(await acceptFreeSubmission(a)).not.toBeNull();

    expect(await B()).toEqual({ ok: false, reason: "submission-in-progress" });
    expect(stripe.calls).toEqual([]);
    expect(await q(`SELECT id FROM return_submissions`)).toEqual([{ id: a.id }]);
    expect(await holdersOfX()).toEqual([{ submission_id: a.id, submission_state: "processing" }]);
  });

  it("(b) supersede, abandonment by evidence and cancellation each release the lines", async () => {
    // Supersede: A never had a session.
    const a = await proposeFixture(ORDER, "CORREOS", true);
    const b = await B();
    expect(b.ok).toBe(true);
    expect(await stateOf(a.id)).toBe("superseded");
    expect(await holdersOfX()).toEqual([{ submission_id: (b as any).submission.id, submission_state: "awaiting_payment" }]);

    // Abandonment by evidence: B's session expired at Stripe.
    const bSub = (b as any).submission;
    stripe.sessions.set("cs_B", { id: "cs_B", status: "expired", amount_total: 0, payment_intent: null });
    await attachStripeSession(bSub, "cs_B", null);
    expect(await settleCheckoutSession(vid(ORDER), bSub, "cs_B")).toEqual({ kind: "released" });
    expect(await stateOf(bSub.id)).toBe("abandoned");
    expect(await holdersOfX()).toEqual([]);

    // Cancellation: a processing submission's lines go free when it is cancelled.
    const { acceptFreeSubmission } = await import("@/lib/server/submissionScope");
    const c = await proposeAgreement(vid(ORDER), {
      ...proposalInput,
      command: aCommand(),
      agreement: buildAgreement({
        lines: [{ id: X, action: "DEVOLUCIÓN", quantity: 1, returnedCents: 3000, replacementCents: 0, degraded: false }],
        returnLegCents: 500,
        outboundLegCents: 0,
        feeCents: 500,
        selfBooked: false,
        tender: "refund",
      }),
      lines: [{ ...proposalInput.lines[0], newVariantId: null }],
    });
    const cSub = (c as any).submission;
    expect(await acceptFreeSubmission(cSub)).not.toBeNull();
    expect(await holdersOfX()).toHaveLength(1);
    await q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [cSub.id]);
    expect(await holdersOfX()).toEqual([]);
  });
});

describe("Stripe's evidence settles a proposal before it is replaced", () => {
  it("(c) open: expired at Stripe BEFORE it is superseded, read again, then B is saved", async () => {
    const a = await awaitingWithSession("open");
    const b = await B();
    expect(b.ok).toBe(true);
    expect(stripe.calls).toEqual(["retrieve:cs_A", "expire:cs_A", "retrieve:cs_A"]);
    // F5c: B's locked write supersedes it (on the session Stripe answered for).
    expect(await stateOf(a.id)).toBe("superseded");
    expect(await holdersOfX()).toEqual([{ submission_id: (b as any).submission.id, submission_state: "awaiting_payment" }]);
  });

  it("(c) complete: B is refused AND A is accepted at once (the webhook's path)", async () => {
    const a = await awaitingWithSession("complete");
    expect(await B()).toEqual({ ok: false, reason: "previous-return-paid" });
    expect(await stateOf(a.id)).toBe("processing");
    expect(started).toEqual([{ submissionId: a.id, generation: 0 }]);
    // Q1: the acceptance owns the payment; the order row is not written.
    expect(await q(`SELECT p.stripe_payment_intent FROM return_submissions s JOIN order_payments p ON p.id = s.payment_id WHERE s.id = $1`, [a.id])).toEqual([{ stripe_payment_intent: "pi_cs_A" }]);
    expect(await q(`SELECT stripe_payment_intent FROM orders WHERE id = $1`, [ORDER])).toEqual([{ stripe_payment_intent: null }]);
    expect(await holdersOfX()).toEqual([{ submission_id: a.id, submission_state: "processing" }]);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 1 }]);
  });

  it("(c) F5c paid race — the customer pays while the expiry is in flight: the re-read decides — A accepted, B refused previous-return-paid, no PAID-NOT-CONFIRMED", async () => {
    const a = await awaitingWithSession("open");
    stripe.onExpire = (id) => {
      stripe.sessions.get(id)!.status = "complete"; // paid a moment before the expiry arrived
      throw new Error("Only Checkout Sessions with a status of open can be expired");
    };
    expect(await B()).toEqual({ ok: false, reason: "previous-return-paid" });
    expect(await stateOf(a.id)).toBe("processing");
    expect(started).toEqual([{ submissionId: a.id, generation: 0 }]);
    expect(await holdersOfX()).toEqual([{ submission_id: a.id, submission_state: "processing" }]);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 1 }]);
    expect(alerts.filter((x) => /PAID, NOT CONFIRMED/.test(x.subject))).toEqual([]);
    // The webhook's own late delivery is a duplicate, never an alert.
    const { applyCheckoutPayment } = await import("@/lib/server/checkoutSettlement");
    const { submissionOf } = await import("@/lib/server/submissionScope");
    expect(await applyCheckoutPayment(vid(ORDER), (await submissionOf(vid(ORDER), a.id))!, stripe.sessions.get("cs_A") as any))
      .toMatchObject({ kind: "duplicate" });
  });
});

describe("the abandonment job settles on evidence; age only selects", () => {
  const run = () => settleStaleProposals((id) => vid(id), { deadline: Date.now() + 60_000 });

  it("(f) paid but the webhook was lost: the job accepts A; B then conflicts; the late webhook is a duplicate", async () => {
    const a = await awaitingWithSession("complete");
    await age(a.id, 26);

    expect(await run()).toMatchObject({ released: [], paid: [a.id], unsettled: [], failed: [] });
    expect(await stateOf(a.id)).toBe("processing");
    // Q1: the acceptance owns the payment; the order row is not written.
    expect(await q(`SELECT p.stripe_payment_intent FROM return_submissions s JOIN order_payments p ON p.id = s.payment_id WHERE s.id = $1`, [a.id])).toEqual([{ stripe_payment_intent: "pi_cs_A" }]);
    expect(await q(`SELECT stripe_payment_intent FROM orders WHERE id = $1`, [ORDER])).toEqual([{ stripe_payment_intent: null }]);
    expect(started).toEqual([{ submissionId: a.id, generation: 0 }]);
    expect(await holdersOfX()).toEqual([{ submission_id: a.id, submission_state: "processing" }]);

    expect(await B()).toEqual({ ok: false, reason: "submission-in-progress" });

    const sub = await submissionOf(vid(ORDER), a.id);
    const session: any = await (await import("@/lib/stripe")).stripeClient().checkout.sessions.retrieve("cs_A");
    expect(await applyCheckoutPayment(vid(ORDER), sub, session)).toEqual({ kind: "duplicate", state: "processing", generation: 0 });
    expect(await q(`SELECT count(*)::int AS n FROM return_shipments`)).toEqual([{ n: 1 }]);
    expect(alerts).toEqual([]);
  });

  it("(g) open at abandonment: expired at Stripe, read again, abandoned", async () => {
    const a = await awaitingWithSession("open");
    await age(a.id, 26);
    expect(await run()).toMatchObject({ released: [a.id] });
    expect(stripe.calls).toEqual(["retrieve:cs_A", "expire:cs_A", "retrieve:cs_A"]);
    expect(await stateOf(a.id)).toBe("abandoned");
    expect(await holdersOfX()).toEqual([]);
  });

  it("(g) expired: abandoned; a fresh proposal and one without a session are judged on their own terms", async () => {
    const a = await awaitingWithSession("expired");
    await age(a.id, 26);
    expect(await run()).toMatchObject({ released: [a.id] });
    expect(await stateOf(a.id)).toBe("abandoned");

    // Fresh (under 25 h): not even read at Stripe.
    stripe.calls.length = 0;
    const fresh = await awaitingWithSession("open", "cs_F");
    expect(await run()).toMatchObject({ released: [], paid: [], unsettled: [] });
    expect(stripe.calls).toEqual([]);
    expect(await stateOf(fresh.id)).toBe("awaiting_payment");

    // No session at all, and stale: it never had a payable URL — abandoned on "still no session".
    await q(`UPDATE return_submissions SET stripe_session_id = NULL WHERE id = $1`, [fresh.id]);
    await age(fresh.id, 26);
    expect(await run()).toMatchObject({ released: [fresh.id] });
    expect(stripe.calls).toEqual([]);
  });

  it("(g) a session id that changed since the read: the compare-and-set writes nothing", async () => {
    const a = await awaitingWithSession("expired", "cs_old");
    await q(`UPDATE return_submissions SET stripe_session_id = 'cs_new' WHERE id = $1`, [a.id]);
    const sub = (await submissionOf(vid(ORDER), a.id))!;
    expect(await settleCheckoutSession(vid(ORDER), sub, "cs_old")).toMatchObject({ kind: "unsettled" });
    expect(await stateOf(a.id)).toBe("awaiting_payment");
    expect(await holdersOfX()).toHaveLength(1);
  });

  it("a session still open at Stripe (the expiry failed) releases nothing", async () => {
    const a = await awaitingWithSession("open");
    stripe.onExpire = () => {
      throw new Error("Stripe is down");
    };
    await age(a.id, 26);
    const report = await run();
    expect(report.unsettled).toEqual([{ submission: a.id, detail: expect.stringMatching(/is open; expire failed: Stripe is down/) }]);
    expect(await stateOf(a.id)).toBe("awaiting_payment");
  });
});
