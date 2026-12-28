import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { customerCtx } from "./support/verified";

// The submit's lane decision and what the free path does with it (F4-1 T6,
// #64, plan 2026-12-16 Rev 6 R6-3).
//
// The lane of a new return is the address's (`defaultMethodFor`, never the
// client's claim; SELF was withdrawn on 17 Dec 2026 and is refused) and is
// handed to createStripeUrl, which saves it ON THE SUBMISSION
// (`return_method`). The webhook and the lifecycle read it from there, so the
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
// Return leg 6.50 by default; a test sets a free one to show SELF is refused
// there too (it used to be the one place SELF was refused).
let bands = [{ maxGrams: 2147483647, returnFeeCents: 650, exchangeFeeCents: 1100 }];
// When the customer received the order (null: no delivery date). Today by default.
let deliveredAt: string | null = new Date().toISOString();

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(REDIRECTED), { to });
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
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

// The durable refusal alert (lib/server/opsAlertOutbox). `outboxFails`
// simulates the outbox being unavailable: the refusal must stand regardless.
const outbox: Array<{ subject: string; body: string }> = [];
let outboxFails = false;
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async (alert: { subject: string; body: string }) => {
    if (outboxFails) throw new Error("outbox down");
    outbox.push(alert);
  },
}));
const reads = { deliveries: 0, order: 0 };

vi.mock("@/lib/server/payments", () => ({
  createStripeUrl: async (_id: string, _loaded: unknown, _c: boolean, method: string) => {
    calls.push(`stripe:${method}`);
    stripeMethodSeen = method;
    return { ok: true, url: stripeUrl, submission: { id: "sub-1", orderId: _id } };
  },
}));

vi.mock("@/db/queries", () => ({
  getOrderDeliveries: async () => (reads.deliveries++, { orderedAt: new Date(Date.now() - 30 * 86_400_000), fulfillments: [{ status: "SUCCESS", deliveredAt }] }),
  getOrderById: async () => (reads.order++, order),
  getOrderByIdFresh: async () => order,
}));

// The submit's one valuation: a €52.50 pure return, legs from `bands` (V4).
vi.mock("@/lib/loadBasket", async () => {
  const { pricedBasket, valued } = await import("./support/proposal");
  const { sameZone } = await import("@/lib/fees");
  return { loadBasket: async () => (reads.order++, pricedBasket([valued(1, 5250)], { order, legs: sameZone(bands) })) };
});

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

async function submit(method: unknown) {
  // The handler behind `submitReturn` (F1), called with the context
  // `customerAction` builds. `null`: the current portal, which sends no claim.
  const { submitReturnHandler } = await import("@/lib/server/handlers/customer/submitReturn");
  const shownTerms = (await import("./support/proposal")).SOME_SHOWN_TERMS;
  const commandId = crypto.randomUUID();
  const result = await submitReturnHandler(
    await customerCtx(order.id),
    method === null
      ? { payout: "refund", shownTerms, commandId }
      : { payout: "refund", method: method as any, shownTerms, commandId }
  );
  return result;
}

beforeEach(() => {
  written.length = 0;
  alerts.length = 0;
  outbox.length = 0;
  outboxFails = false;
  reads.deliveries = 0;
  reads.order = 0;
  calls.length = 0;
  stripeUrl = null;
  stripeMethodSeen = null;
  accepted = { generation: 0 };
  startThrows = false;
  deliveredAt = new Date().toISOString();
  bands = [{ maxGrams: 2147483647, returnFeeCents: 650, exchangeFeeCents: 1100 }];
  process.env.AMPHORA_INTL_RETURNS_ENABLED = "true";
});

describe("SELF is no longer offered for a new return (Santi, 17 Dec 2026)", () => {
  // The server is the gate, not the portal: a tab opened before the deploy, or
  // a crafted request, still claims SELF. It is refused with a reason the
  // portal can show, before anything is written, booked or charged — never
  // swapped for one of our lanes, which would book a real, uncancellable
  // parcel the customer did not ask for.
  it("refuses a SELF claim, reading and touching nothing, and tells ops", async () => {
    stripeUrl = "https://stripe.test/session";

    expect(await submit("SELF")).toEqual({ ok: false, reason: "self-booking-withdrawn" });

    expect(reads).toEqual({ deliveries: 0, order: 0 });
    expect(written).toEqual([]);
    expect(stripeMethodSeen).toBeNull();
    expect(calls).toEqual([]);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].body).toContain("self-booking-withdrawn");
  });

  it("still refuses when the ops outbox is down", async () => {
    outboxFails = true;
    expect(await submit("SELF")).toEqual({ ok: false, reason: "self-booking-withdrawn" });
    expect(written).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("refuses SELF on a free return leg too", async () => {
    bands = [{ maxGrams: 2147483647, returnFeeCents: 0, exchangeFeeCents: 450 }];

    expect(await submit("SELF")).toEqual({ ok: false, reason: "self-booking-withdrawn" });
    expect(written).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("refuses SELF before the return window is even read", async () => {
    // The refusal is about the request, not the order: a closed window must
    // not mask it as "outside-window".
    deliveredAt = new Date(Date.now() - 20 * 86_400_000).toISOString();
    expect(await submit("SELF")).toEqual({ ok: false, reason: "self-booking-withdrawn" });
    expect(reads.deliveries).toBe(0);
  });
});

describe("the submit's wire schema (what customerAction validates)", () => {
  // A tab opened before the method choice was removed sends `method`; the
  // current portal does not. Both reach the handler, so the stale SELF claim
  // gets the clear refusal rather than `invalid-input`. The command id is
  // required (F4-2 R5): a tab from before the F4 deploy, which has none, gets
  // `invalid-input` and nothing is written (plan Rev 6.1 #8).
  const parse = async (input: unknown) =>
    (await import("@/lib/server/handlers/customer/submitReturn")).submitReturnInput.safeParse(input);
  const base = async () => ({
    expectedOrderId: "13221047697734",
    payout: "refund",
    commandId: crypto.randomUUID(),
    shownTerms: (await import("./support/proposal")).SOME_SHOWN_TERMS,
  });

  it("accepts no method, and a stale tab's CORREOS, AMPHORA or SELF", async () => {
    expect((await parse(await base())).success).toBe(true);
    for (const method of ["CORREOS", "AMPHORA", "SELF"]) {
      expect((await parse({ ...(await base()), method })).success).toBe(true);
    }
  });

  it("rejects an unknown method, an extra field, or a missing command id", async () => {
    expect((await parse({ ...(await base()), method: "FREE_PLEASE" })).success).toBe(false);
    expect((await parse({ ...(await base()), lane: "SELF" })).success).toBe(false);
    const { commandId: _drop, ...withoutCommand } = await base();
    expect((await parse(withoutCommand)).success).toBe(false);
  });
});

describe("routing a new return", () => {
  it("prices (and saves on the submission) the address lane when no method is claimed (the current portal)", async () => {
    stripeUrl = "https://stripe.test/session";

    expect(await submit(null)).toMatchObject({ ok: true, value: { navigate: "https://stripe.test/session" } });

    expect(stripeMethodSeen).toBe("AMPHORA");
  });

  it("ignores a stale tab's claim of one of our lanes: the address decides", async () => {
    await submit("CORREOS");

    expect(stripeMethodSeen).toBe("AMPHORA");
  });

  it("writes no lane onto the order row: the submission carries it", async () => {
    stripeUrl = "https://stripe.test/session";

    await submit(null);

    expect(written.some((w) => "returnMethod" in w)).toBe(false);
  });

  it("a paid return leaves for Stripe and neither accepts nor starts anything here", async () => {
    stripeUrl = "https://stripe.test/session";

    await submit(null);

    expect(calls).toEqual(["stripe:AMPHORA"]);
  });
});

describe("the free path records intent and starts the lifecycle", () => {
  it("accepts, then starts the run for the submission and the generation the accept returned", async () => {
    accepted = { generation: 2 };

    expect(await submit(null)).toMatchObject({ ok: true, value: { navigate: expect.stringMatching(/^\/success\?submission=/) } });

    expect(calls).toEqual(["stripe:AMPHORA", "accept:sub-1", `start:${order.id}:sub-1:g2`]);
    expect(alerts).toHaveLength(0);
  });

  it("a run that cannot be started still sends the customer to /success, with no alert (recovery owns it)", async () => {
    startThrows = true;

    expect(await submit(null)).toMatchObject({ ok: true, value: { navigate: expect.stringMatching(/^\/success\?submission=/) } });

    expect(alerts).toHaveLength(0);
  });

  it("starts nothing when the submission could not be accepted", async () => {
    accepted = null;

    await expect(submit(null)).rejects.toThrow(/could not be accepted/);

    expect(calls.some((c) => c.startsWith("start:"))).toBe(false);
  });
});

describe("the return window at submit", () => {
  // A customer with an earlier return keeps portal access after the window
  // closes (lookup), so submit must refuse a NEW return on its own — before
  // anything is written, booked or charged.
  afterEach(() => vi.useRealTimers());

  it("refuses a return received more than 15 days ago, touching nothing", async () => {
    // A fixed clock: the fixture orders 30 days before "now", and a real
    // clock lands that inside a return campaign (from 18 Dec 2026 it is
    // Black Friday 2026), which rightly keeps the window open.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-25T12:00:00Z") });
    deliveredAt = "2026-03-05T09:00:00Z";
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
