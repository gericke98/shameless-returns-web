import { beforeEach, describe, expect, it, vi } from "vitest";

// The reversal chain, in order.
//
// Step 1 (Amphora) aborts everything: it is the only booking either lane lets
// us release, and refunding past a failure there leaves the warehouse expecting
// a parcel forever.
//
// Past step 1 the logic inverts. The return is gone and, for Spain, the Correos
// label cannot be voided at all — so the customer is owed their money whatever
// else breaks. Later steps continue and raise a durable alert instead.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});

const calls = {
  // `getOrderByIdFresh` is the only order read this orchestrator may use — it
  // acts on what it reads, and `getOrderById` is memoized by React `cache()`
  // for a render pass, which can serve a stale snapshot on a warm serverless
  // instance. `memoizedRead` stays empty in every passing test; if the
  // implementation is ever switched back to the cached read, it fills in and
  // the "reads the order fresh" test below fails.
  orderRead: [] as string[],
  memoizedRead: [] as string[],
  carrierRead: [] as string[],
  amphoraCancel: [] as string[],
  shopifyCancel: [] as string[],
  refund: [] as string[],
  reset: [] as string[],
  claim: [] as string[],
  release: [] as string[],
  refundKey: [] as string[],
  refundIntent: [] as string[],
  customerEmail: [] as string[],
  opsAlert: [] as string[],
  // One shared log every mocked primitive pushes its own name onto, so the
  // ORDER of the chain is pinned, not just which primitives ran.
  sequence: [] as string[],
};

/** sub-1's return as Amphora issued it: a `RET …` id, not derivable from the order (#313313). */
const RET = "RET 179614317731942304";

const behaviour = {
  access: true,
  movement: "not-moved" as "moved" | "not-moved" | "unreadable",
  amphoraFails: false,
  // When amphoraFails is true, the HTTP status the mock's error carries.
  // Undefined mirrors a plain thrown Error with no `.response` at all, which
  // is what the pre-existing tests below expect to stay fatal.
  amphoraFailureStatus: undefined as number | undefined,
  shopifyFails: false,
  refundOutcome: { refunded: true } as any,
  resetFails: false,
  emailFails: false,
  // What the ownership claim answers (S2 plan L2): settlement may hold it.
  claim: oneMember() as any,
  // F7: each submission's Amphora return as our data stores it (lib/server/amphoraReturnOf.ts).
  stored: storedFor() as Record<string, any>,
};

function storedFor(): Record<string, any> {
  return { "sub-1": { kind: "stored", returnId: RET } };
}

const ORDER: Record<string, any> = {};

/** One submission, its own Shopify return and its own PaymentIntent. */
function oneMember() {
  return {
    ok: true,
    members: [
      { submission: { id: "sub-1", orderId: "13217168851270" }, returnId: "gid://shopify/Return/1", payment: { kind: "intent", paymentIntent: "pi_stored" } },
    ],
  };
}

/** The row as it looks with one live, unsettled return on it. */
function freshOrder(): Record<string, any> {
  return {
    id: "13217168851270",
    orderNumber: "#311148",
    email: "customer@example.com",
    locale: "es",
    locator: "PQ1ES",
    carrier: null,
    returnMethod: "CORREOS",
    returnStatus: "APROVED",
    stripePaymentIntent: "pi_stored",
    products: [{ confirmed: true, refunded: false, return_id: "gid://shopify/Return/1" }],
  };
}

// The portal session (F1: read by `customerAction`, not by the handler).
vi.mock("@/lib/orderAccess", () => ({ currentOrderId: async () => (behaviour.access ? ORDER.id : null) }));
// The handler reads the order through its scope, fresh.
vi.mock("@/lib/server/orderScope", () => ({
  orderScope: (id: string) => ({
    id,
    read: async () => {
      calls.orderRead.push(id);
      return ORDER;
    },
  }),
}));
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlert: async () => true }));
vi.mock("@/lib/requireAdmin", () => ({ adminEmail: async () => null }));
vi.mock("@/db/queries", () => ({
  // Present so an accidental revert to the memoized read doesn't crash the
  // module load — it would instead get called and caught by the assertion in
  // "reads the order fresh, not through the memoized cache".
  getOrderById: async (id: string) => {
    calls.memoizedRead.push(id);
    return ORDER;
  },
  getOrderByIdFresh: async (id: string) => {
    calls.orderRead.push(id);
    return ORDER;
  },
}));
vi.mock("@/lib/submissionCancellation", () => ({
  claimOrderForCancellation: async () => {
    calls.claim.push(ORDER.id);
    calls.sequence.push("claim");
    return behaviour.claim;
  },
  cancelShopifyReturn: async (id: string) => {
    calls.shopifyCancel.push(id);
    calls.sequence.push("shopify");
    return behaviour.shopifyFails ? { success: false, errors: "nope" } : { success: true };
  },
  // Mirrors the real final transaction (lib/submissionCancellation.ts) against
  // the in-memory row, so a SECOND cancellation of the same order sees what the
  // first one left behind. `refunded` is left alone on purpose — that is what
  // the real one does.
}));
vi.mock("@/lib/server/submissionScope", () => ({
  releaseCancellation: async (sub: { id: string }) => {
    calls.release.push(sub.id);
    calls.sequence.push("release-claim");
  },
  finishCancellation: async (id: string) => {
    calls.reset.push(id);
    calls.sequence.push("reset");
    if (behaviour.resetFails) throw new Error("neon: connection terminated");
    ORDER.locator = null;
    ORDER.carrier = null;
    ORDER.carrierUrl = null;
    ORDER.returnStatus = null;
    ORDER.stripePaymentIntent = null;
    ORDER.products = ORDER.products.map((line: any) => ({
      ...line,
      confirmed: false,
      return_id: null,
      return_line_item_id: null,
    }));
  },
}));
vi.mock("@/lib/server/shipping", () => ({
  readCarrierMovement: async (locator: string | null | undefined, carrier?: string | null) => {
    calls.carrierRead.push(`${locator}/${carrier ?? ""}`);
    return behaviour.movement;
  },
}));
vi.mock("@/lib/server/amphoraReturnOf", () => ({
  storedAmphoraReturns: async (_orderId: string, ids: string[]) =>
    new Map(ids.map((id) => [id, behaviour.stored[id] ?? { kind: "missing", why: `test: nothing stored for ${id}` }])),
}));
vi.mock("@/lib/server/amphora", () => ({
  cancelAmphoraReturn: async (id: string) => {
    if (behaviour.amphoraFails) {
      const error: any = new Error("amphora cancel failed");
      if (behaviour.amphoraFailureStatus !== undefined) {
        error.response = { status: behaviour.amphoraFailureStatus };
      }
      throw error;
    }
    calls.amphoraCancel.push(id);
    calls.sequence.push("amphora");
    return { id };
  },
}));
vi.mock("@/lib/server/refundPayment", () => ({
  refundOrderPayment: async (order: any, submissionKey: string) => {
    calls.refund.push(order.id);
    calls.refundIntent.push(order.stripePaymentIntent);
    calls.refundKey.push(submissionKey);
    calls.sequence.push("refund");
    return behaviour.refundOutcome;
  },
}));
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async (subject: string, body: string) => {
    calls.opsAlert.push(`${subject}::${body}`);
  },
}));
vi.mock("axios", () => ({
  default: {
    post: async (url: string) => {
      if (String(url).includes("postmarkapp.com")) {
        if (behaviour.emailFails) throw new Error("postmark down");
        calls.customerEmail.push(url);
        calls.sequence.push("email");
      }
      return { status: 200 };
    },
  },
}));

async function cancel() {
  const { cancelReturn } = await import("@/actions/cancelReturn");
  return cancelReturn({ expectedOrderId: ORDER.id });
}

beforeEach(() => {
  for (const key of Object.keys(calls)) (calls as any)[key].length = 0;
  behaviour.access = true;
  behaviour.movement = "not-moved";
  behaviour.amphoraFails = false;
  behaviour.amphoraFailureStatus = undefined;
  behaviour.shopifyFails = false;
  behaviour.refundOutcome = { refunded: true };
  behaviour.resetFails = false;
  behaviour.emailFails = false;
  behaviour.claim = oneMember();
  behaviour.stored = storedFor();
  for (const key of Object.keys(ORDER)) delete ORDER[key];
  Object.assign(ORDER, freshOrder());
  process.env.POSTMARK_SERVER_TOKEN = "test-token";
});

describe("cancelling an eligible return", () => {
  it("reports success", async () => {
    expect(await cancel()).toEqual({ ok: true, value: {} });
  });

  it("reads the order fresh, not through the memoized cache", async () => {
    await cancel();
    expect(calls.orderRead).toEqual([ORDER.id]);
    expect(calls.memoizedRead).toHaveLength(0);
  });

  it("(F7 a) cancels the Amphora return by the id Amphora gave us and we stored — never `SHP <order>`", async () => {
    await cancel();
    expect(calls.amphoraCancel).toEqual([RET]);
  });

  it("cancels the Shopify return the lines carry", async () => {
    await cancel();
    expect(calls.shopifyCancel).toEqual(["gid://shopify/Return/1"]);
  });

  it("refunds the customer", async () => {
    await cancel();
    expect(calls.refund).toEqual([ORDER.id]);
  });

  it("resets the order to a clean slate", async () => {
    await cancel();
    expect(calls.reset).toEqual([ORDER.id]);
  });

  it("emails the customer", async () => {
    await cancel();
    expect(calls.customerEmail).toHaveLength(1);
  });

  it("runs the reversal chain in the exact documented order", async () => {
    await cancel();
    expect(calls.sequence).toEqual([
      "claim",
      "amphora",
      "shopify",
      "refund",
      "reset",
      "email",
    ]);
  });
});

describe("when the return may not be cancelled", () => {
  it("refuses a caller with no session, and touches nothing at all", async () => {
    behaviour.access = false;
    expect(await cancel()).toEqual({ ok: false, reason: "no-session" });
    expect(calls.orderRead).toHaveLength(0);
    expect(calls.memoizedRead).toHaveLength(0);
    expect(calls.carrierRead).toHaveLength(0);
    expect(calls.amphoraCancel).toHaveLength(0);
    expect(calls.shopifyCancel).toHaveLength(0);
    expect(calls.refund).toHaveLength(0);
    expect(calls.reset).toHaveLength(0);
    expect(calls.customerEmail).toHaveLength(0);
  });

  it("refuses once the parcel has moved, even if the action is called directly", async () => {
    behaviour.movement = "moved";
    expect(await cancel()).toEqual({ ok: false, reason: "in-transit" });
    expect(calls.refund).toHaveLength(0);
  });

  it("refuses when the carrier cannot be reached", async () => {
    behaviour.movement = "unreadable";
    expect(await cancel()).toEqual({ ok: false, reason: "carrier-unreadable" });
    expect(calls.amphoraCancel).toHaveLength(0);
  });

  it("refuses once an admin has settled it", async () => {
    ORDER.products = [{ confirmed: true, refunded: true, return_id: "gid://shopify/Return/1" }];
    expect(await cancel()).toEqual({ ok: false, reason: "already-settled" });
    expect(calls.refund).toHaveLength(0);
  });
});

describe("ownership of the submission (S2 plan L2)", () => {
  it("is taken BEFORE the first external effect", async () => {
    await cancel();
    expect(calls.sequence.indexOf("claim")).toBe(0);
    expect(calls.sequence.indexOf("claim")).toBeLessThan(calls.sequence.indexOf("amphora"));
  });

  it("refuses as already-settled when settlement holds it, and touches nothing external", async () => {
    behaviour.claim = { ok: false, reason: "already-settled" };
    expect(await cancel()).toEqual({ ok: false, reason: "already-settled" });
    expect(calls.amphoraCancel).toHaveLength(0);
    expect(calls.shopifyCancel).toHaveLength(0);
    expect(calls.refund).toHaveLength(0);
    expect(calls.reset).toHaveLength(0);
  });

  it("gives the submission back when Amphora refuses — nothing moved", async () => {
    behaviour.amphoraFails = true;
    expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
    expect(calls.release).toEqual(["sub-1"]);
  });

  it("keeps the submission once Amphora has cancelled, whatever fails after", async () => {
    behaviour.resetFails = true;
    await cancel();
    expect(calls.release).toHaveLength(0);
  });

  it("keys the Stripe refund on the cancelled submission", async () => {
    await cancel();
    expect(calls.refundKey).toEqual(["sub-1"]);
  });

  it("refuses, before ANY external effect, when membership cannot be established — and alerts (finding 3)", async () => {
    behaviour.claim = { ok: false, reason: "needs-support", detail: "confirmed row(s) 7 carry no Shopify return line item" };
    expect(await cancel()).toEqual({ ok: false, reason: "needs-support" });
    expect(calls.sequence).toEqual(["claim"]);
    expect(calls.opsAlert.some((a) => a.includes("carry no Shopify return line item"))).toBe(true);
  });

  it("reverses EACH submission's own Shopify return and own payment, keyed by its own id (finding 3)", async () => {
    behaviour.claim = {
      ok: true,
      members: [
        { submission: { id: "sub-a", orderId: "13217168851270" }, returnId: "gid://shopify/Return/1", payment: { kind: "intent", paymentIntent: "pi_a" } },
        { submission: { id: "sub-b", orderId: "13217168851270" }, returnId: "gid://shopify/Return/2", payment: { kind: "intent", paymentIntent: "pi_b" } },
        { submission: { id: "sub-c", orderId: "13217168851270" }, returnId: "gid://shopify/Return/3", payment: { kind: "none" } },
      ],
    };
    behaviour.stored = {
      "sub-a": { kind: "stored", returnId: "RET 1" },
      "sub-b": { kind: "stored", returnId: "SHP 13217168851270" },
      "sub-c": { kind: "none", why: "SELF, never created" },
    };
    expect(await cancel()).toEqual({ ok: true, value: {} });
    expect(calls.amphoraCancel).toEqual(["RET 1", "SHP 13217168851270"]);
    expect(calls.shopifyCancel).toEqual(["gid://shopify/Return/1", "gid://shopify/Return/2", "gid://shopify/Return/3"]);
    expect(calls.refundKey).toEqual(["sub-a", "sub-b"]);
    expect(calls.refundIntent).toEqual(["pi_a", "pi_b"]);
    expect(calls.sequence).toEqual([
      "claim", "amphora", "amphora", "shopify", "shopify", "shopify", "refund", "refund", "reset", "email",
    ]);
  });

  it("a legacy submission's refund is resolved from the order's payment", async () => {
    behaviour.claim = {
      ok: true,
      members: [{ submission: { id: "sub-l", orderId: "13217168851270" }, returnId: "gid://shopify/Return/1", payment: { kind: "order-payment" } }],
    };
    behaviour.stored = { "sub-l": { kind: "stored", returnId: "RET 2" } };
    await cancel();
    expect(calls.refundKey).toEqual(["sub-l"]);
    expect(calls.refundIntent).toEqual(["pi_stored"]);
  });
});

describe("when a step fails", () => {
  it("aborts before any money moves if Amphora will not cancel", async () => {
    behaviour.amphoraFails = true;

    expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
    expect(calls.shopifyCancel).toHaveLength(0);
    expect(calls.refund).toHaveLength(0);
    expect(calls.reset).toHaveLength(0);
  });

  it("(F7 c) a SELF submission whose Amphora create never happened: continues WITHOUT calling Amphora (decided from the data)", async () => {
    // A self-booked return is only cancellable before the customer posts it
    // (a null locator; cancelEligibility).
    ORDER.returnMethod = "SELF";
    ORDER.locator = null;
    behaviour.stored = { "sub-1": { kind: "none", why: "SELF shipment: amphora_create is refused" } };

    expect(await cancel()).toEqual({ ok: true, value: {} });
    expect(calls.amphoraCancel).toHaveLength(0);
    expect(calls.sequence).not.toContain("amphora");
    expect(calls.refund).toEqual([ORDER.id]);
    expect(calls.reset).toEqual([ORDER.id]);
  });

  it("(F7 d) no stored Amphora return on a non-SELF submission: refused and alerted, before anything external", async () => {
    behaviour.stored = { "sub-1": { kind: "missing", why: "shipment S (AMPHORA) stores no Amphora return id; amphora_create is unknown" } };

    expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
    expect(calls.sequence).toEqual(["claim", "release-claim"]);
    expect(calls.amphoraCancel).toHaveLength(0);
    expect(calls.refund).toHaveLength(0);
    expect(calls.opsAlert.some((a) => a.includes("no stored Amphora return") && a.includes("amphora_create is unknown"))).toBe(true);
  });

  it("(F7 e) a 404 on the stored id is a failure — refused, nothing refunded — for SELF too", async () => {
    for (const method of ["SELF", "CORREOS"]) {
      for (const key of Object.keys(calls)) (calls as any)[key].length = 0;
      Object.assign(ORDER, freshOrder(), { returnMethod: method, locator: method === "SELF" ? null : "PQ1ES" });
      behaviour.amphoraFails = true;
      behaviour.amphoraFailureStatus = 404;

      expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
      expect(calls.refund).toHaveLength(0);
      expect(calls.reset).toHaveLength(0);
      expect(calls.release).toEqual(["sub-1"]);
    }
  });

  it("still aborts when Amphora fails for any other reason (500)", async () => {
    behaviour.amphoraFails = true;
    behaviour.amphoraFailureStatus = 500;

    expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
    expect(calls.refund).toHaveLength(0);
    expect(calls.reset).toHaveLength(0);
  });

  it("still refunds when Shopify will not cancel, and alerts a human", async () => {
    // The return is already gone from Amphora. Stopping here would leave the
    // customer with no return and no money.
    behaviour.shopifyFails = true;

    expect(await cancel()).toEqual({ ok: true, value: {} });
    expect(calls.refund).toEqual([ORDER.id]);
    expect(calls.opsAlert.length).toBeGreaterThan(0);
  });

  it("alerts a human when the refund cannot be issued", async () => {
    behaviour.refundOutcome = { refunded: false, reason: "error" };

    expect(await cancel()).toEqual({ ok: true, value: {} });
    expect(calls.opsAlert.length).toBeGreaterThan(0);
    expect(calls.reset).toEqual(["13217168851270"]);
  });

  it("names the payment intent in the refund-failure alert", async () => {
    // `resetOrderReturn` clears `stripe_payment_intent` moments later (it must:
    // a stale intent poisons the next return's refund). The alert is therefore
    // the ONLY surviving pointer to the charge ops has to reverse by hand —
    // without it they are left searching Stripe by email.
    behaviour.refundOutcome = { refunded: false, reason: "error" };

    await cancel();

    expect(calls.opsAlert.some((entry) => entry.includes("pi_stored"))).toBe(true);
  });

  it("still emails the customer, and alerts a human, when the reset throws", async () => {
    // The customer's money has already moved. An escaping throw here would
    // skip the email AND the alert, and leave the row `confirmed` with a
    // `return_id` for a Shopify return that no longer exists — so the
    // dashboard shows a phantom live return and an admin validating it refunds
    // the garment on top of the fee.
    behaviour.resetFails = true;

    expect(await cancel()).toEqual({ ok: true, value: {} });
    expect(calls.customerEmail).toHaveLength(1);
    expect(calls.opsAlert.some((entry) => entry.includes("13217168851270"))).toBe(true);
  });

  it("does not alert for a return that never owed anything", async () => {
    // A free return has nothing to refund; that is not a failure.
    behaviour.refundOutcome = { refunded: false, reason: "not-found" };

    expect(await cancel()).toEqual({ ok: true, value: {} });
    expect(calls.opsAlert).toHaveLength(0);
  });

  it("still reports success and resets the order when the confirmation email fails", async () => {
    // The cancellation is already done and correct by the time we try to
    // announce it; a dead Postmark call must not undo that or skip the reset.
    behaviour.emailFails = true;

    expect(await cancel()).toEqual({ ok: true, value: {} });
    expect(calls.customerEmail).toHaveLength(0);
    expect(calls.reset).toEqual([ORDER.id]);
  });
});

describe("cancelling the same return twice", () => {
  // The realistic shape of this is not a hostile replay: it is a customer on a
  // slow connection clicking "Yes, cancel it" twice, or refreshing the page and
  // clicking again on a return that is already gone. The action is reachable
  // directly, so the guarantee has to live in the action, not the panel's
  // `isPending` flag.

  it("refunds exactly once and does not re-run the chain", async () => {
    const first = await cancel();
    const second = await cancel();

    expect(first).toEqual({ ok: true, value: {} });
    // The second click reads the row the first one reset: no confirmed line,
    // so there is no return to cancel. It is refused at the gate, before
    // anything destructive or anything that moves money.
    expect(second).toEqual({ ok: false, reason: "no-return" });

    expect(calls.refund).toEqual(["13217168851270"]);
    expect(calls.amphoraCancel).toHaveLength(1);
    expect(calls.shopifyCancel).toHaveLength(1);
    expect(calls.reset).toHaveLength(1);
    expect(calls.customerEmail).toHaveLength(1);
    expect(calls.opsAlert).toHaveLength(0);
  });

  it("runs the reversal chain exactly once across both calls", async () => {
    await cancel();
    await cancel();

    expect(calls.sequence).toEqual([
      "claim",
      "amphora",
      "shopify",
      "refund",
      "reset",
      "email",
    ]);
  });

  it("does not hand the second call the first call's payment intent", async () => {
    // `resetOrderReturn` clears `stripe_payment_intent`. If it did not, a
    // second cancellation — of a return that may have cost nothing — would be
    // handed `pi_stored` and either replay the refund or fail into a
    // manual-refund alert for money that was never taken.
    await cancel();

    expect(ORDER.stripePaymentIntent).toBeNull();
  });

  it("leaves an already-settled return refused rather than refunded again", async () => {
    // Belt and braces on the same click: if an admin settles the return in the
    // window between the two calls, the second is refused as settled — never
    // walked into a second refund.
    await cancel();
    ORDER.products = [{ confirmed: true, refunded: true, return_id: "gid://shopify/Return/2" }];

    expect(await cancel()).toEqual({ ok: false, reason: "already-settled" });
    expect(calls.refund).toHaveLength(1);
  });
});

