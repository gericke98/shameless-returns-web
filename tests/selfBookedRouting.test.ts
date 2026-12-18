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
// Return leg 6.50 by default. A zone whose return leg is FREE is the case
// `resolveReturnMethod` refuses SELF for — self-booking could only cost that
// customer more.
let bands = [{ maxGrams: 2147483647, returnFeeCents: 650, exchangeFeeCents: 1100 }];
// Simulates the `orders` write failing — a dead connection, or the
// `orders_self_return_needs_carrier` CHECK rejecting SELF on a row that still
// carries a live Correos label.
let persistFails = false;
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
  getOrderDeliveries: async () => ({ orderedAt: new Date(Date.now() - 30 * 86_400_000), fulfillments: [{ status: "SUCCESS", deliveredAt }] }),
  getOrderById: async () => order,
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
      if (persistFails && "returnMethod" in values) {
        throw new Error("dead connection");
      }
      if ("returnMethod" in values) events.push(`persist:${values.returnMethod}`);
      written.push(values);
      Object.assign(order, values);
    },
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
    shownTerms: (await import("./support/proposal")).SOME_SHOWN_TERMS,
  });
  return result;
}

beforeEach(() => {
  calls.self = 0;
  calls.correos = 0;
  calls.amphora = 0;
  written.length = 0;
  alerts.length = 0;
  events.length = 0;
  stripeUrl = null;
  stripeMethodSeen = null;
  persistFails = false;
  deliveredAt = new Date().toISOString();
  bands = [{ maxGrams: 2147483647, returnFeeCents: 650, exchangeFeeCents: 1100 }];
  order.returnMethod = null;
  order.locator = null;
  process.env.AMPHORA_INTL_RETURNS_ENABLED = "true";
});

describe("routing a self-booked return", () => {
  it("books no carrier of ours when the customer ships it themselves", async () => {
    await submit("SELF");

    expect(calls.self).toBe(1);
    expect(calls.correos).toBe(0);
    expect(calls.amphora).toBe(0);
  });

  it("still routes an unclaimed return exactly as before", async () => {
    await submit(undefined);

    expect(calls.amphora).toBe(1);
    expect(calls.self).toBe(0);
  });

  it("persists the method before leaving for Stripe", async () => {
    // The webhook has no session and no client state; the row is the only
    // channel that survives the round trip — so "a write happened" is not the
    // claim. The write has to land BEFORE the redirect, and one shared ordered
    // log is what proves it: asserting on two separate arrays would pass just
    // as happily with the calls the other way round.
    stripeUrl = "https://stripe.test/session";

    await submit("SELF");

    expect(events).toEqual(["persist:SELF", "stripe:SELF"]);
  });

  it("falls back to our own lane when the method could not be persisted", async () => {
    // The row is the ONLY channel that survives the redirect. If the write
    // fails and we price the checkout at the SELF rate anyway, the customer is
    // charged the outbound leg alone and the webhook — reading a null column —
    // then books a full Correos/Amphora lane on top.
    //
    // Deterministically reachable once the deferred DDL lands: the
    // `orders_self_return_needs_carrier` CHECK rejects SELF on a row with a
    // live Correos label, which is exactly a second return on an order that
    // already has one.
    stripeUrl = "https://stripe.test/session";
    persistFails = true;

    await submit("SELF");

    // Italy with Amphora enabled: the address-derived lane, and what the
    // webhook will book.
    expect(stripeMethodSeen).toBe("AMPHORA");
    expect(alerts).toHaveLength(1);
  });

  it("refuses SELF where our own return leg is already free", async () => {
    // The server-side money gate. Self-booking is offered only where our label
    // costs the customer something; where it is free, SELF could only cost
    // them more and would generate untracked parcels for nothing. Unit-tested
    // in returnMethods.test.ts — this is the wiring, which is what a
    // regression would actually break.
    bands = [{ maxGrams: 2147483647, returnFeeCents: 0, exchangeFeeCents: 450 }];

    await submit("SELF");

    expect(calls.self).toBe(0);
    expect(calls.amphora).toBe(1);
    expect(stripeMethodSeen).toBe("AMPHORA");
    expect(written.some((w) => w.returnMethod === "AMPHORA")).toBe(true);
  });

  it("prices the checkout with the method the customer chose", async () => {
    stripeUrl = "https://stripe.test/session";

    await submit("SELF");

    expect(stripeMethodSeen).toBe("SELF");
  });
});

describe("the return window at submit", () => {
  // A customer with an earlier return keeps portal access after the window
  // closes (lookup), so submit must refuse a NEW return on its own — before
  // anything is written, booked or charged.
  it("refuses a return received more than 15 days ago, touching nothing", async () => {
    deliveredAt = new Date(Date.now() - 20 * 86_400_000).toISOString();
    expect(await submit("CORREOS")).toEqual({ ok: false, reason: "outside-window" });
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
