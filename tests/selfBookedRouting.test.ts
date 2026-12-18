import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { customerCtx } from "./support/verified";

// The chosen lane must survive the Stripe round trip. returnFunction redirects
// to Stripe for a paid return and comes back through the webhook, which has no
// session and no client state — so the method has to be ON THE ORDER ROW before
// the redirect, exactly as persistOrderLocale already does for the language.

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

const calls = { self: 0, correos: 0, amphora: 0 };
const written: any[] = [];
const alerts: any[] = [];
// One shared, ordered log. `written` and a separate "createStripeUrl was
// called" flag are two independent facts with no sequence between them — only
// an interleaved log can prove the row was written BEFORE the customer left
// for Stripe, which is the whole claim.
const events: string[] = [];
let stripeUrl: string | null = null;
let stripeMethodSeen: string | null = null;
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
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: () => ({ get: () => ({ name: "locale", value: "es" }) }),
}));
vi.mock("@/lib/orderAccess", () => ({ hasOrderAccess: async () => true }));
vi.mock("@/lib/submissionConfirmation", () => ({
  confirmSubmission: async () => {},
  revertFinalOrder: async () => {},
}));
vi.mock("@/lib/server/submissionScope", () => ({ acceptFreeSubmission: async () => true }));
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
    events.push(`stripe:${method}`);
    stripeMethodSeen = method;
    return { ok: true, url: stripeUrl, submission: { id: "sub-1", orderId: _id } };
  },
}));

vi.mock("@/lib/server/selfBookedReturn", () => ({
  createSelfBookedReturn: async () => {
    calls.self += 1;
    return 200;
  },
}));
vi.mock("@/lib/server/shipping", () => ({
  createShippingLabel: async () => {
    calls.correos += 1;
    return 200;
  },
}));
vi.mock("@/lib/server/amphoraReturn", () => ({
  createInternationalReturn: async () => {
    calls.amphora += 1;
    return 200;
  },
  isInternationalOrder: (c: string) => String(c).toLowerCase() !== "spain",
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
  return { loadBasket: async () => pricedBasket([valued(1, 5250)], { order, legs: sameZone(bands) }) };
});

vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => {
  const chain: any = {
    update: () => chain,
    set: (values: Record<string, any>) => {
      chain._pending = values;
      return chain;
    },
    where: async () => {
      const values = chain._pending;
      if ("returnMethod" in values) events.push(`persist:${values.returnMethod}`);
      written.push(values);
      Object.assign(order, values);
    },
  };
  return { default: chain };
})()));

async function submit(method: unknown) {
  // The handler behind `submitReturn` (F1), called with the context
  // `customerAction` builds. `null`: the current portal, which sends no claim.
  const { submitReturnHandler } = await import("@/lib/server/handlers/customer/submitReturn");
  const shownTerms = (await import("./support/proposal")).SOME_SHOWN_TERMS;
  const result = await submitReturnHandler(
    await customerCtx(order.id),
    method === null ? { payout: "refund", shownTerms } : { payout: "refund", method: method as any, shownTerms }
  );
  return result;
}

beforeEach(() => {
  calls.self = 0;
  calls.correos = 0;
  calls.amphora = 0;
  written.length = 0;
  alerts.length = 0;
  outbox.length = 0;
  outboxFails = false;
  reads.deliveries = 0;
  reads.order = 0;
  events.length = 0;
  stripeUrl = null;
  stripeMethodSeen = null;
  deliveredAt = new Date().toISOString();
  bands = [{ maxGrams: 2147483647, returnFeeCents: 650, exchangeFeeCents: 1100 }];
  order.returnMethod = null;
  order.locator = null;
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
    expect(events).toEqual([]);
    expect(written).toEqual([]);
    expect(stripeMethodSeen).toBeNull();
    expect(calls).toEqual({ self: 0, correos: 0, amphora: 0 });
    expect(outbox).toHaveLength(1);
    expect(outbox[0].body).toContain("self-booking-withdrawn");
  });

  it("still refuses when the ops outbox is down", async () => {
    outboxFails = true;
    expect(await submit("SELF")).toEqual({ ok: false, reason: "self-booking-withdrawn" });
    expect(written).toEqual([]);
    expect(calls).toEqual({ self: 0, correos: 0, amphora: 0 });
  });

  it("refuses SELF on a free return leg too", async () => {
    bands = [{ maxGrams: 2147483647, returnFeeCents: 0, exchangeFeeCents: 450 }];

    expect(await submit("SELF")).toEqual({ ok: false, reason: "self-booking-withdrawn" });
    expect(written).toEqual([]);
    expect(calls).toEqual({ self: 0, correos: 0, amphora: 0 });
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
  // A tab opened before the deploy sends `method`; the current portal does
  // not. Both must reach the handler, so the stale SELF claim gets the clear
  // refusal rather than `invalid-input`.
  const parse = async (input: unknown) =>
    (await import("@/lib/server/handlers/customer/submitReturn")).submitReturnInput.safeParse(input);
  const base = async () => ({
    expectedOrderId: "13221047697734",
    payout: "refund",
    shownTerms: (await import("./support/proposal")).SOME_SHOWN_TERMS,
  });

  it("accepts no method, and a stale tab's CORREOS, AMPHORA or SELF", async () => {
    expect((await parse(await base())).success).toBe(true);
    for (const method of ["CORREOS", "AMPHORA", "SELF"]) {
      expect((await parse({ ...(await base()), method })).success).toBe(true);
    }
  });

  it("rejects an unknown method or an extra field", async () => {
    expect((await parse({ ...(await base()), method: "FREE_PLEASE" })).success).toBe(false);
    expect((await parse({ ...(await base()), lane: "SELF" })).success).toBe(false);
  });
});

describe("routing a new return", () => {
  it("books the address lane when no method is claimed (the current portal)", async () => {
    await submit(null);

    expect(calls.amphora).toBe(1);
    expect(calls.self).toBe(0);
  });

  it("ignores a stale tab's claim of one of our lanes: the address decides", async () => {
    await submit("CORREOS");

    expect(calls.amphora).toBe(1);
    expect(calls.correos).toBe(0);
    expect(written.some((w) => w.returnMethod === "AMPHORA")).toBe(true);
  });

  it("persists the method before leaving for Stripe", async () => {
    // The webhook has no session and no client state; the row is the only
    // channel that survives the round trip — so "a write happened" is not the
    // claim. The write has to land BEFORE the redirect, and one shared ordered
    // log is what proves it.
    stripeUrl = "https://stripe.test/session";

    await submit(null);

    expect(events).toEqual(["persist:AMPHORA", "stripe:AMPHORA"]);
  });
});

describe("the return window at submit", () => {
  // A customer with an earlier return keeps portal access after the window
  // closes (lookup), so submit must refuse a NEW return on its own — before
  // anything is written, booked or charged.
  it("refuses a return received more than 15 days ago, touching nothing", async () => {
    // A fixed clock: the fixture orders 30 days before "now", and a real
    // clock lands that inside a return campaign (from 18 Dec 2026 it is
    // Black Friday 2026), which rightly keeps the window open.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-25T12:00:00Z") });
    deliveredAt = "2026-03-05T09:00:00Z";
    expect(await submit("CORREOS")).toEqual({ ok: false, reason: "outside-window" });
    vi.useRealTimers();
    expect(events).toEqual([]);
    expect(written).toEqual([]);
    expect(stripeMethodSeen).toBeNull();
    expect(calls).toEqual({ self: 0, correos: 0, amphora: 0 });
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
