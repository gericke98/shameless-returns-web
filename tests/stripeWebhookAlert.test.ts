import { beforeEach, describe, expect, it, vi } from "vitest";

// The Stripe webhook (F4-1 T6): it records intent (acceptPaidSubmission — ONE
// statement: processing + shipment + planned effects) and starts the return
// lifecycle run. The Shopify return, the booking and the email are the run's
// effects, never this handler's.
//
// Order #310741 sat TEN DAYS paid with no return because the only trace of a
// failure was a `console.error`. So a delivery that fails before intent is
// recorded must still reach a human, with what a human needs to act: the
// order, the customer, the amount and the PaymentIntent. And a payment that is
// not the one the submission asked for is never accepted.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});

const ORDER: any = {
  id: "13158935429446",
  orderNumber: "#310741",
  email: "coeneleanor@gmail.com",
  shippingCountry: "United States",
  products: [],
};

const alerts: Array<{ subject: string; body: string }> = [];
const behaviour: {
  acceptThrows: boolean;
  startThrows: boolean;
  outcome: { kind: string; [k: string]: unknown };
  submissionId: string | null;
} = {
  acceptThrows: false,
  startThrows: false,
  outcome: { kind: "accepted", generation: 0 },
  submissionId: "sub-1",
};

const calls: string[] = [];
const outbox: Array<{ dedupeKey: string; subject: string; body: string }> = [];

vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async (subject: string, body: string) => {
    alerts.push({ subject, body });
  },
}));

vi.mock("@/lib/lifecycle/run", () => ({
  startLifecycle: async (orderId: string, submissionId: string, generation: number) => {
    calls.push(`start:${orderId}:${submissionId}:g${generation}`);
    if (behaviour.startThrows) throw new Error("workflow world unreachable");
    return { runId: "wrun_1", recorded: true };
  },
}));

vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async (alert: { dedupeKey: string; subject: string; body: string }) => {
    outbox.push(alert);
  },
}));

vi.mock("@/lib/server/submissionScope", () => ({
  // The submission belongs to the order the signed metadata names (F1).
  submissionOf: async (orderId: string, id: string) => ({ id, orderId }),
  acceptPaidSubmission: async (sub: { id: string }, evidence: { sessionId: string }) => {
    calls.push(`accept:${sub.id}:${evidence.sessionId}`);
    if (behaviour.acceptThrows) throw new Error("Neon: connection terminated unexpectedly");
    return behaviour.outcome;
  },
}));

vi.mock("@/db/queries", () => ({
  getOrderById: async () => ORDER,
  getOrderByIdFresh: async () => ORDER,
}));

vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => {
  const chain: any = {
    update: () => chain,
    set: (values: Record<string, unknown>) => {
      if ("stripePaymentIntent" in values) calls.push(`store-intent:${values.stripePaymentIntent}`);
      return chain;
    },
    where: () => Promise.resolve(),
  };
  return { default: chain };
})()));

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({
  headers: () => ({ get: () => "sig_test" }),
}));

vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    webhooks: {
      constructEvent: () => ({
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_test_1",
            metadata: {
              id: "13158935429446",
              isCredit: "false",
              ...(behaviour.submissionId ? { submission_id: behaviour.submissionId } : {}),
            },
            payment_intent: "pi_3U0QOAJSZ88eqCu00q2IRbdy",
            payment_status: "paid",
            amount_total: 3496,
            currency: "eur",
          },
        },
      }),
    },
  }),
}));

async function post() {
  const { POST } = await import("@/app/api/webhooks/stripe/route");
  return POST(new Request("https://x/api/webhooks/stripe", { method: "POST", body: "{}" }) as any);
}

const ORDER_ID = "13158935429446";

beforeEach(() => {
  alerts.length = 0;
  calls.length = 0;
  outbox.length = 0;
  behaviour.acceptThrows = false;
  behaviour.startThrows = false;
  behaviour.outcome = { kind: "accepted", generation: 0 };
  behaviour.submissionId = "sub-1";
  ORDER.products = [];
  // The route reads the signing secret through serviceEnv; the client is mocked.
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_x";
  vi.resetModules();
});

describe("the Stripe webhook records intent and starts the lifecycle", () => {
  it("accepts the session's own submission, stores the intent, then starts that submission's run", async () => {
    const res: any = await post();

    expect(res.status).toBe(200);
    expect(calls).toEqual([
      "accept:sub-1:cs_test_1",
      "store-intent:pi_3U0QOAJSZ88eqCu00q2IRbdy",
      `start:${ORDER_ID}:sub-1:g0`,
    ]);
    expect(alerts).toHaveLength(0);
    expect(outbox).toHaveLength(0);
  });

  it("starts the run for the generation the accept returned", async () => {
    behaviour.outcome = { kind: "accepted", generation: 3 };

    await post();

    expect(calls).toContain(`start:${ORDER_ID}:sub-1:g3`);
  });

  it("a run that cannot be started is logged only: intent is recorded, recovery owns it, Stripe gets 200", async () => {
    behaviour.startThrows = true;

    const res: any = await post();

    expect(res.status).toBe(200);
    expect(alerts).toHaveLength(0);
    expect(outbox).toHaveLength(0);
  });

  it("a redelivery that finds the submission still processing starts its run (idempotent per generation)", async () => {
    // The first delivery recorded intent and died before start().
    behaviour.outcome = { kind: "duplicate", state: "processing", generation: 1 };

    const res: any = await post();

    expect(res.status).toBe(200);
    expect(calls).toEqual(["accept:sub-1:cs_test_1", `start:${ORDER_ID}:sub-1:g1`]);
    expect(outbox).toHaveLength(0);
    expect(alerts).toHaveLength(0);
  });

  it("a redelivery for a submission past processing does nothing at all", async () => {
    for (const state of ["accepted", "failed", "cancelled"]) {
      calls.length = 0;
      behaviour.outcome = { kind: "duplicate", state, generation: 0 };
      vi.resetModules();

      const res: any = await post();

      expect(res.status).toBe(200);
      expect(calls).toEqual(["accept:sub-1:cs_test_1"]);
    }
    expect(outbox).toHaveLength(0);
    expect(alerts).toHaveLength(0);
  });
});

describe("a delivery that fails before intent is recorded reaches a human", () => {
  it("alerts, with what a human needs to act: customer, amount, PaymentIntent and the cause", async () => {
    behaviour.acceptThrows = true;

    const res: any = await post();

    // Changing the status code changes Stripe's retry behaviour for every
    // failure mode at once. Pinned deliberately: if that is ever revisited it
    // should be a decision, not a side effect of touching this handler.
    expect(res.status).toBe(200);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].subject).toContain("#310741");
    const body = alerts[0].body;
    expect(body).toContain("coeneleanor@gmail.com");
    expect(body).toContain("pi_3U0QOAJSZ88eqCu00q2IRbdy");
    expect(body).toContain("34.96");
    expect(body).toContain("connection terminated");
    expect(calls.some((c) => c.startsWith("start:"))).toBe(false);
  });

  it("tells the responder how to read which of the two outcomes happened, not that anything was reverted", async () => {
    behaviour.acceptThrows = true;

    await post();

    expect(alerts[0].body).toContain("awaiting_payment");
    expect(alerts[0].body).toContain("processing");
    expect(alerts[0].body).not.toContain("has been reverted");
  });
});

describe("the webhook accepts only the submission the customer paid for", () => {
  it("starts nothing and raises one alert when the payment is for a replaced checkout", async () => {
    // Customer opened checkout in two tabs and paid the older one.
    behaviour.outcome = { kind: "superseded", state: "superseded" };

    const res: any = await post();

    expect(res.status).toBe(200);
    expect(calls.some((c) => c.startsWith("start:"))).toBe(false);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].dedupeKey).toBe("paid-unconfirmed:cs_test_1");
    expect(outbox[0].body).toContain("pi_3U0QOAJSZ88eqCu00q2IRbdy");
    // Not the PAID BUT NO RETURN alert: nothing failed.
    expect(alerts).toHaveLength(0);
  });

  it("does not let a rejected payment overwrite the order's payment intent", async () => {
    // Checkout B was accepted; the customer then pays the superseded A. A
    // cancellation refunds the order's stored intent — it must still be B's.
    behaviour.outcome = { kind: "superseded", state: "superseded" };

    await post();

    expect(calls.some((c) => c.startsWith("store-intent:"))).toBe(false);
  });

  it("starts nothing when the amount paid is not the amount agreed", async () => {
    behaviour.outcome = { kind: "mismatch", detail: "amount=2500/3496" };

    await post();

    expect(calls.some((c) => c.startsWith("start:"))).toBe(false);
    expect(outbox[0].body).toContain("amount=2500/3496");
  });

  it("starts nothing for a submission the order does not have", async () => {
    behaviour.outcome = { kind: "unknown-submission" };

    await post();

    expect(calls.some((c) => c.startsWith("start:"))).toBe(false);
    expect(outbox.map((a) => a.dedupeKey)).toEqual(["paid-unconfirmed:cs_test_1"]);
  });

  it("a paid session naming no submission starts nothing and alerts payment-unbound (S3 R3)", async () => {
    behaviour.submissionId = null;

    const res = await post();

    expect(res.status).toBe(200);
    // Nothing accepted, stored or started.
    expect(calls).toEqual([]);
    expect(outbox.map((a) => a.dedupeKey)).toEqual(["payment-unbound:cs_test_1"]);
  });
});
