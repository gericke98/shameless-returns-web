import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { customerCtx } from "./support/verified";

// The submit's lane decision and what the free path does with it (F4-1 T6).
//
// The lane is decided server-side (`decideMethod`, never the client's claim)
// and handed to createStripeUrl, which saves it ON THE SUBMISSION
// (`return_method`). The webhook and the lifecycle read it from there, so the
// order row is no longer the channel that survives the Stripe redirect — the
// submit writes no `orders.return_method` at all.
//
// With nothing to pay, the submit records intent (acceptFreeSubmission) and
// starts the lifecycle run for the generation the accept returned. Booking is
// the run's effects, never the handler's.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});

const REDIRECTED = "NEXT_REDIRECT";

const order: Record<string, any> = {
  id: "13221047697734",
  orderNumber: "#311174",
  email: "customer@example.com",
  shippingCountry: "Italy",
  shippingZip: "20121",
  locale: "es",
  locator: null,
  returnMethod: null,
  products: [{ variant_id: "1", quantity: 1, action: "DEVOLUCIÓN" }],
};

const written: any[] = [];
const alerts: any[] = [];
const calls: string[] = [];
let stripeUrl: string | null = null;
let stripeMethodSeen: string | null = null;
let accepted: { generation: number } | null = { generation: 0 };
let startThrows = false;
// Return leg 6.50 by default. A zone whose return leg is FREE is the case
// `resolveReturnMethod` refuses SELF for — self-booking could only cost that
// customer more.
let bands = [{ maxGrams: 2147483647, returnFeeCents: 650, exchangeFeeCents: 1100 }];
// When the customer received the order (null: no delivery date). Today by default.
let deliveredAt: string | null = new Date().toISOString();

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(REDIRECTED), { to });
  },
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => ({ name: "locale", value: "es" }) }), // async, as in Next 16
}));
vi.mock("@/lib/orderAccess", () => ({ hasOrderAccess: async () => true }));
vi.mock("@/lib/server/submissionScope", () => ({
  // Every submit here is a new command (R5 replay: tests/submitCommand.test.ts).
  commandSubmission: async () => null,
  // Read when the acceptance CAS lost: still awaiting here, so it is not a won race.
  loadSubmission: async () => ({ submission: { state: "awaiting_payment" }, lines: [] }),
  acceptFreeSubmission: async (sub: { id: string }) => {
    calls.push(`accept:${sub.id}`);
    return accepted;
  },
}));
vi.mock("@/lib/lifecycle/run", () => ({
  startLifecycle: async (orderId: string, submissionId: string, generation: number) => {
    calls.push(`start:${orderId}:${submissionId}:g${generation}`);
    if (startThrows) throw new Error("workflow world unreachable");
    return { runId: "wrun_1", recorded: true };
  },
}));
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async (subject: string, body: string) => {
    alerts.push({ subject, body });
  },
}));
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async (alert: unknown) => {
    alerts.push(alert);
  },
}));

vi.mock("@/lib/server/payments", () => ({
  createStripeUrl: async (_id: string, _c: boolean, method: string) => {
    calls.push(`stripe:${method}`);
    stripeMethodSeen = method;
    return { ok: true, url: stripeUrl, submission: { id: "sub-1", orderId: _id } };
  },
}));

vi.mock("@/db/queries", () => ({
  getOrderDeliveries: async () => ({ orderedAt: new Date(Date.now() - 30 * 86_400_000), fulfillments: [{ status: "SUCCESS", deliveredAt }] }),
  getOrderById: async () => order,
  getOrderByIdFresh: async () => order,
}));

vi.mock("@/db/fees", () => ({ getFeeTable: async () => ({ "*": bands }) }));
vi.mock("@/lib/loadBasket", () => ({
  loadBasket: async () => ({
    order,
    catalogue: [],
    basket: { hasItems: true, netAmount: 52.5, grams: 500 },
  }),
}));

vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => {
  const chain: any = {
    update: () => chain,
    set: (values: Record<string, any>) => {
      written.push(values);
      return chain;
    },
    where: async () => {},
  };
  return { default: chain };
})()));

async function submit(method?: unknown) {
  // The handler behind `submitReturn` (F1), called with the context
  // `customerAction` builds. An absent claim is sent as the non-SELF default.
  const { submitReturnHandler } = await import("@/lib/server/handlers/customer/submitReturn");
  const result = await submitReturnHandler(await customerCtx(order.id), {
    payout: "refund",
    method: (method ?? "CORREOS") as any,
    commandId: crypto.randomUUID(),
  });
  return result;
}

beforeEach(() => {
  written.length = 0;
  alerts.length = 0;
  calls.length = 0;
  stripeUrl = null;
  stripeMethodSeen = null;
  accepted = { generation: 0 };
  startThrows = false;
  deliveredAt = new Date().toISOString();
  bands = [{ maxGrams: 2147483647, returnFeeCents: 650, exchangeFeeCents: 1100 }];
  process.env.AMPHORA_INTL_RETURNS_ENABLED = "true";
});

describe("the submit's lane decision", () => {
  it("prices (and saves on the submission) the method the customer chose", async () => {
    stripeUrl = "https://stripe.test/session";

    expect(await submit("SELF")).toMatchObject({ ok: true, value: { navigate: "https://stripe.test/session" } });

    expect(stripeMethodSeen).toBe("SELF");
  });

  it("still routes an unclaimed return from the address", async () => {
    await submit(undefined);

    expect(stripeMethodSeen).toBe("AMPHORA");
  });

  it("refuses SELF where our own return leg is already free", async () => {
    // The server-side money gate. Self-booking is offered only where our label
    // costs the customer something; where it is free, SELF could only cost
    // them more and would generate untracked parcels for nothing. Unit-tested
    // in returnMethods.test.ts — this is the wiring, which is what a
    // regression would actually break.
    bands = [{ maxGrams: 2147483647, returnFeeCents: 0, exchangeFeeCents: 450 }];

    await submit("SELF");

    expect(stripeMethodSeen).toBe("AMPHORA");
  });

  it("writes no lane onto the order row: the submission carries it", async () => {
    stripeUrl = "https://stripe.test/session";

    await submit("SELF");

    expect(written.some((w) => "returnMethod" in w)).toBe(false);
  });

  it("a paid return leaves for Stripe and neither accepts nor starts anything here", async () => {
    stripeUrl = "https://stripe.test/session";

    await submit("SELF");

    expect(calls).toEqual(["stripe:SELF"]);
  });
});

describe("the free path records intent and starts the lifecycle", () => {
  it("accepts, then starts the run for the submission and the generation the accept returned", async () => {
    accepted = { generation: 2 };

    expect(await submit("SELF")).toMatchObject({ ok: true, value: { navigate: expect.stringMatching(/^\/success\?submission=/) } });

    expect(calls).toEqual(["stripe:SELF", "accept:sub-1", `start:${order.id}:sub-1:g2`]);
    expect(alerts).toHaveLength(0);
  });

  it("a run that cannot be started still sends the customer to /success, with no alert (recovery owns it)", async () => {
    startThrows = true;

    expect(await submit(undefined)).toMatchObject({ ok: true, value: { navigate: expect.stringMatching(/^\/success\?submission=/) } });

    expect(alerts).toHaveLength(0);
  });

  it("starts nothing when the submission could not be accepted", async () => {
    accepted = null;

    await expect(submit(undefined)).rejects.toThrow(/could not be accepted/);

    expect(calls.some((c) => c.startsWith("start:"))).toBe(false);
  });
});

describe("the return window at submit", () => {
  // A customer with an earlier return keeps portal access after the window
  // closes (lookup), so submit must refuse a NEW return on its own — before
  // anything is written, booked or charged.
  it("refuses a return received more than 15 days ago, touching nothing", async () => {
    deliveredAt = new Date(Date.now() - 20 * 86_400_000).toISOString();
    expect(await submit("CORREOS")).toEqual({ ok: false, reason: "outside-window" });
    expect(written).toEqual([]);
    expect(stripeMethodSeen).toBeNull();
    expect(calls).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it("refuses when Shopify has no delivery date, touching nothing", async () => {
    deliveredAt = null;
    expect(await submit("CORREOS")).toEqual({ ok: false, reason: "no-delivery-date" });
    expect(written).toEqual([]);
    expect(stripeMethodSeen).toBeNull();
  });

  // Delivered Thu 5 Mar 2026 (CET): the 15th day is Fri 20 Mar, which ends at
  // 00:00 Madrid on 21 Mar = 23:00Z on 20 Mar. Only Date is faked.
  describe("at the edge of the 15th day", () => {
    afterEach(() => vi.useRealTimers());

    it("goes ahead in the last second of the 15th day", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-20T22:59:59Z") });
      deliveredAt = "2026-03-05T09:00:00Z";
      expect((await submit("CORREOS")).ok).toBe(true);
    });

    it("refuses from 00:00 Madrid on the 16th day", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-20T23:00:00Z") });
      deliveredAt = "2026-03-05T09:00:00Z";
      expect(await submit("CORREOS")).toEqual({ ok: false, reason: "outside-window" });
      expect(written).toEqual([]);
    });
  });
});
