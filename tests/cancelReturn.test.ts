import { beforeEach, describe, expect, it, vi } from "vitest";

// The reversal chain for ONE submission (F4-2 R3), in order.
//
// Step 1 (Amphora) aborts everything: it is the only booking either lane lets
// us release, and refunding past a failure there leaves the warehouse expecting
// a parcel forever.
//
// Past step 1 the logic inverts. The return is gone and, for Spain, the Correos
// label cannot be voided at all — so the customer is owed their money whatever
// else breaks. Later steps continue and raise a durable alert instead.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));

const ORDER_ID = "13217168851270";
const SUB = "5b0c3f0e-7f7e-4a51-9a51-0d1f2c3b4a5d";
const OTHER_ORDERS_SUB = "6c1d4f1f-8f8f-4b62-8b62-1e2f3d4c5b6e";
/** The submission's return as Amphora issued it: a `RET …` id, not derivable from the order (#313313). */
const RET = "RET 179614317731942304";
const PAYMENT = { id: "11111111-1111-4111-8111-111111111111", paymentIntent: "pi_stored" };

const calls = {
  liveRead: [] as string[],
  carrierRead: [] as string[],
  amphoraCancel: [] as string[],
  shopifyCancel: [] as string[],
  /** cm R3-2: the refund obligations recorded, and the payment ids dispatched after the commit. */
  obligations: [] as Array<{ orderId: string; paymentIds: readonly string[]; reason: string; requestedBy: string }>,
  refund: [] as string[],
  finish: [] as string[][],
  claim: [] as string[],
  release: [] as string[],
  customerEmail: [] as string[],
  directPostmark: [] as string[],
  opsAlert: [] as string[],
  // Every mocked primitive pushes its name, so the ORDER of the chain is pinned.
  sequence: [] as string[],
};

type Live = {
  submissionId: string;
  state: string;
  method: string;
  settling: boolean;
  registrationStatus: string | null;
  registrationException?: string | null;
  attemptDispatched: boolean;
  locator: string | null;
  carrier: string | null;
  carrierUrl: string | null;
};
const freshLive = (): Live => ({
  submissionId: SUB,
  state: "accepted",
  method: "CORREOS",
  settling: false,
  registrationStatus: "APROVED",
  attemptDispatched: false,
  locator: "PQ1ES",
  carrier: "CORREOS",
  carrierUrl: null,
});
const paidMember = () => ({
  ok: true,
  member: { submission: { id: SUB, orderId: ORDER_ID }, returnId: "gid://shopify/Return/1", payments: [PAYMENT] },
});

const behaviour = {
  access: true,
  live: freshLive() as Live | null,
  movement: "not-moved" as "moved" | "not-moved" | "unreadable",
  amphoraFails: false,
  amphoraFailureStatus: undefined as number | undefined,
  shopifyFails: false,
  /** What the ledger's dispatch answers for each payment. */
  refundRun: { state: "confirmed", refunded: true, detail: null } as any,
  recordFails: false,
  finishFails: false,
  emailFails: false,
  claim: paidMember() as any,
  stored: { [SUB]: { kind: "stored", returnId: RET } } as Record<string, any>,
};

const NOTICE = "e0000000-0000-4000-8000-0000000000e1";
const ORDER = { id: ORDER_ID, orderNumber: "#311148", email: "customer@example.com", locale: "es" };

vi.mock("@/lib/orderAccess", () => ({ currentOrderId: async () => (behaviour.access ? ORDER_ID : null) }));
vi.mock("@/lib/server/orderScope", () => ({ orderScope: (id: string) => ({ id, read: async () => ORDER }) }));
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlert: async () => true }));
vi.mock("@/lib/requireAdmin", () => ({ adminEmail: async () => null }));
vi.mock("@/lib/server/liveReturns", () => ({
  liveReturnOf: async (sub: { id: string }) => {
    calls.liveRead.push(sub.id);
    return behaviour.live;
  },
}));
vi.mock("@/lib/submissionCancellation", () => ({
  claimSubmissionForCancellation: async (sub: { id: string }) => {
    calls.claim.push(sub.id);
    calls.sequence.push("claim");
    return behaviour.claim;
  },
  cancelShopifyReturn: async (id: string) => {
    calls.shopifyCancel.push(id);
    calls.sequence.push("shopify");
    return behaviour.shopifyFails ? { success: false, errors: "nope" } : { success: true };
  },
}));
vi.mock("@/lib/server/submissionScope", () => ({
  // R3: bound to the session's order — another order's submission is none.
  submissionOf: async (orderId: string, id: string) => (id === SUB ? { id, orderId } : null),
  releaseCancellation: async (sub: { id: string }) => {
    calls.release.push(sub.id);
    calls.sequence.push("release-claim");
  },
  finishCancellation: async (_orderId: string, subs: Array<{ id: string }>) => {
    calls.finish.push(subs.map((s) => s.id));
    calls.sequence.push("finish");
    if (behaviour.finishFails) throw new Error("neon: connection terminated");
    behaviour.live = null; // the submission is cancelled: it owns no lines any more
    // F7: the cancellation notice, inserted with the cancellation.
    return [NOTICE];
  },
}));
vi.mock("@/lib/server/shipping", () => ({
  readCarrierMovement: async (locator: string | null, carrier: string | null) => {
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
      if (behaviour.amphoraFailureStatus !== undefined) error.response = { status: behaviour.amphoraFailureStatus };
      throw error;
    }
    calls.amphoraCancel.push(id);
    calls.sequence.push("amphora");
    return { id };
  },
}));
// cm R3-2: the handler never calls Stripe. It records obligations in the
// refund ledger and dispatches them after its commit; the ledger sends them
// (tests/refundLedger.test.ts) and raises its own alerts.
vi.mock("@/lib/server/refundPayment", () => ({
  refundPayment: async () => {
    throw new Error("the customer's cancel must not call Stripe itself");
  },
  sendPaymentRefund: async () => {
    throw new Error("the customer's cancel must not call Stripe itself");
  },
}));
vi.mock("@/lib/payments/refundLedger", () => ({
  requestRefunds: async (_cap: unknown, input: any) => {
    calls.sequence.push("obligations");
    if (behaviour.recordFails) throw new Error("neon: connection terminated");
    calls.obligations.push(input);
  },
  dispatchPaymentRefunds: async (_cap: unknown, ids: readonly string[]) => {
    calls.refund.push(...ids);
    calls.sequence.push("refund");
    return ids.map((paymentId) => ({ paymentId, ...behaviour.refundRun }));
  },
}));
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async (subject: string, body: string) => {
    calls.opsAlert.push(`${subject}::${body}`);
  },
}));
// F7: the customer email is the notice effect finishCancellation inserted,
// started through the effect engine after the commit — never a direct send.
vi.mock("@/lib/lifecycle/run", () => ({
  startEffectDispatch: async (_orderId: string, effectId: string) => {
    if (behaviour.emailFails) throw new Error("workflow start failed");
    calls.customerEmail.push(effectId);
    calls.sequence.push("email");
    return { runId: "r" };
  },
}));
vi.mock("axios", () => ({
  default: {
    post: async (url: string) => {
      if (String(url).includes("postmarkapp.com")) calls.directPostmark.push(url);
      return { status: 200 };
    },
  },
}));

async function cancel(submissionId = SUB) {
  const { cancelReturn } = await import("@/actions/cancelReturn");
  return cancelReturn({ expectedOrderId: ORDER_ID, submissionId });
}
const nothingExternal = () => {
  expect(calls.amphoraCancel).toHaveLength(0);
  expect(calls.shopifyCancel).toHaveLength(0);
  expect(calls.obligations).toHaveLength(0);
  expect(calls.refund).toHaveLength(0);
  expect(calls.finish).toHaveLength(0);
  expect(calls.customerEmail).toHaveLength(0);
};
/**
 * The handler's answer: success, with a coarse public state per refund (cm
 * R3-2). Payment ids and the ledger's detail stay server-side (logs, alerts).
 */
const refunded = { state: "refunded" };
const paidOk = () => ({ ok: true, value: { refunds: [refunded] } });

beforeEach(() => {
  for (const key of Object.keys(calls)) (calls as any)[key].length = 0;
  behaviour.access = true;
  behaviour.live = freshLive();
  behaviour.movement = "not-moved";
  behaviour.amphoraFails = false;
  behaviour.amphoraFailureStatus = undefined;
  behaviour.shopifyFails = false;
  behaviour.refundRun = { state: "confirmed", refunded: true, detail: null };
  behaviour.recordFails = false;
  behaviour.finishFails = false;
  behaviour.emailFails = false;
  behaviour.claim = paidMember();
  behaviour.stored = { [SUB]: { kind: "stored", returnId: RET } };
  process.env.POSTMARK_SERVER_TOKEN = "test-token";
});

describe("cancelling an eligible return", () => {
  it("reports success, with the state of every refund", async () => {
    expect(await cancel()).toEqual(paidOk());
  });

  it("reads the named submission's return, and asks the carrier with ITS registration's locator and carrier", async () => {
    await cancel();
    expect(calls.liveRead).toEqual([SUB]);
    expect(calls.carrierRead).toEqual(["PQ1ES/CORREOS"]);
  });

  it("(F7 a) cancels the Amphora return by the id Amphora gave us and we stored", async () => {
    await cancel();
    expect(calls.amphoraCancel).toEqual([RET]);
  });

  it("cancels its own Shopify return, refunds the payment it owns through the ledger, finishes only it, and emails", async () => {
    await cancel();
    expect(calls.shopifyCancel).toEqual(["gid://shopify/Return/1"]);
    expect(calls.obligations).toEqual([{ orderId: ORDER_ID, paymentIds: [PAYMENT.id], reason: `cancellation:${SUB}`, requestedBy: "customer" }]);
    expect(calls.refund).toEqual([PAYMENT.id]);
    expect(calls.finish).toEqual([[SUB]]);
    expect(calls.customerEmail).toEqual([NOTICE]);
    expect(calls.directPostmark).toEqual([]);
  });

  it("runs the reversal chain in the exact documented order", async () => {
    await cancel();
    // R3-2: the obligation is recorded as soon as Amphora has cancelled (the
    // customer is owed it from there), dispatched after the finishing commit.
    expect(calls.sequence).toEqual(["claim", "amphora", "obligations", "shopify", "finish", "refund", "email"]);
  });

  it("R3-1/R3-2: a topped-up submission records ONE obligation per payment it owns, and dispatches each", async () => {
    const TOP_UP = { id: "33333333-3333-4333-8333-333333333333", paymentIntent: "pi_topup" };
    behaviour.claim = { ...paidMember(), member: { ...paidMember().member, payments: [PAYMENT, TOP_UP] } };
    expect(await cancel()).toEqual({ ok: true, value: { refunds: [refunded, refunded] } });
    expect(calls.obligations.map((o) => o.paymentIds)).toEqual([[PAYMENT.id, TOP_UP.id]]);
    expect(calls.refund).toEqual([PAYMENT.id, TOP_UP.id]);
  });

  it("a free return refunds nothing and alerts nothing", async () => {
    behaviour.claim = { ...paidMember(), member: { ...paidMember().member, payments: [] } };
    expect(await cancel()).toEqual({ ok: true, value: { refunds: [] } });
    expect(calls.refund).toHaveLength(0);
    expect(calls.opsAlert).toHaveLength(0);
  });
});

describe("when the return may not be cancelled", () => {
  it("refuses a caller with no session, and touches nothing at all", async () => {
    behaviour.access = false;
    expect(await cancel()).toEqual({ ok: false, reason: "no-session" });
    expect(calls.liveRead).toHaveLength(0);
    expect(calls.carrierRead).toHaveLength(0);
    nothingExternal();
  });

  it("R3: another order's submission id reads as no return", async () => {
    expect(await cancel(OTHER_ORDERS_SUB)).toEqual({ ok: false, reason: "no-return" });
    expect(calls.liveRead).toHaveLength(0);
    nothingExternal();
  });

  it("refuses once the parcel has moved (carrier, registration status, or a submitted attempt)", async () => {
    behaviour.movement = "moved";
    expect(await cancel()).toEqual({ ok: false, reason: "in-transit" });
    behaviour.movement = "not-moved";
    behaviour.live = { ...freshLive(), registrationStatus: "TRAVELLING" };
    expect(await cancel()).toEqual({ ok: false, reason: "in-transit" });
    behaviour.live = { ...freshLive(), method: "SELF", attemptDispatched: true };
    expect(await cancel()).toEqual({ ok: false, reason: "in-transit" });
    expect(calls.claim).toHaveLength(0);
    nothingExternal();
  });

  it("refuses when the carrier cannot be reached", async () => {
    behaviour.movement = "unreadable";
    expect(await cancel()).toEqual({ ok: false, reason: "carrier-unreadable" });
    nothingExternal();
  });

  it("refuses once settlement has it", async () => {
    behaviour.live = { ...freshLive(), settling: true };
    expect(await cancel()).toEqual({ ok: false, reason: "already-settled" });
    nothingExternal();
  });
});

describe("ownership of the submission (S2 plan L2)", () => {
  it("is taken BEFORE the first external effect", async () => {
    await cancel();
    expect(calls.sequence[0]).toBe("claim");
  });

  it("refuses as the claim decided (under its lock), and touches nothing external", async () => {
    behaviour.claim = { ok: false, reason: "in-transit" };
    expect(await cancel()).toEqual({ ok: false, reason: "in-transit" });
    nothingExternal();
  });

  it("needs-support (a shared payment or parcel, no payment binding) refuses BEFORE anything external, and alerts", async () => {
    behaviour.claim = { ok: false, reason: "needs-support", detail: "submission x shares its payment with another live submission" };
    expect(await cancel()).toEqual({ ok: false, reason: "needs-support" });
    nothingExternal();
    expect(calls.opsAlert.join("\n")).toContain("shares its payment");
  });

  it("gives the submission back when Amphora refuses — nothing moved", async () => {
    behaviour.amphoraFails = true;
    expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
    expect(calls.release).toEqual([SUB]);
  });

  it("keeps the submission once Amphora has cancelled, whatever fails after", async () => {
    behaviour.shopifyFails = true;
    behaviour.refundRun = { state: "unknown", refunded: false, detail: "socket hang up" };
    await cancel();
    expect(calls.release).toHaveLength(0);
  });
});

describe("when a step fails", () => {
  it("aborts before any money moves if Amphora will not cancel (any status, 404 included)", async () => {
    for (const status of [undefined, 404, 500]) {
      for (const key of Object.keys(calls)) (calls as any)[key].length = 0;
      behaviour.amphoraFails = true;
      behaviour.amphoraFailureStatus = status;
      expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
      expect(calls.shopifyCancel).toHaveLength(0);
      expect(calls.obligations).toHaveLength(0);
      expect(calls.refund).toHaveLength(0);
      expect(calls.finish).toHaveLength(0);
    }
  });

  it("(F7 c) a SELF submission whose Amphora create never happened: continues WITHOUT calling Amphora", async () => {
    behaviour.live = { ...freshLive(), method: "SELF" };
    behaviour.stored = { [SUB]: { kind: "none" } };
    expect(await cancel()).toEqual(paidOk());
    expect(calls.amphoraCancel).toHaveLength(0);
    expect(calls.sequence).toEqual(["claim", "obligations", "shopify", "finish", "refund", "email"]);
  });

  it("(F7 d) no stored Amphora return: refused and alerted, before anything external", async () => {
    behaviour.stored = {};
    expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
    expect(calls.release).toEqual([SUB]);
    nothingExternal();
    expect(calls.opsAlert.join("\n")).toContain("no stored Amphora return");
  });

  it("still refunds when Shopify will not cancel, and alerts a human", async () => {
    behaviour.shopifyFails = true;
    expect(await cancel()).toEqual(paidOk());
    expect(calls.refund).toEqual([PAYMENT.id]);
    expect(calls.opsAlert.join("\n")).toContain("still open after cancellation");
  });

  it("a refund the ledger could not finish is reported in the answer; the LEDGER owns it and alerts (not the handler)", async () => {
    behaviour.refundRun = { state: "unknown", refunded: false, detail: "socket hang up" };
    expect(await cancel()).toEqual({ ok: true, value: { refunds: [{ state: "needs-support" }] } });
    expect(calls.opsAlert).toEqual([]);
  });

  it("security: the customer's answer carries ONLY a coarse state per refund — no payment id, no detail, whatever the ledger said", async () => {
    const cases: Array<[any, string]> = [
      [{ state: "confirmed", refunded: true, detail: null }, "refunded"],
      [{ state: "resolved", refunded: true, detail: "re_hand" }, "refunded"],
      [{ state: "undispatched", refunded: false, detail: "blocked: StripeAuthenticationError (401): Invalid API Key sk_live_…" }, "pending"],
      [{ state: "dispatched", refunded: false, detail: null }, "pending"],
      [{ state: "not-run", refunded: false, detail: "not dispatched: neon: password authentication failed" }, "pending"],
      [{ state: "rejected", refunded: false, detail: "charge_disputed (400): …" }, "needs-support"],
      [{ state: "unknown", refunded: false, detail: "socket hang up" }, "needs-support"],
      [{ state: "resolved", refunded: false, detail: "none in Stripe" }, "needs-support"],
    ];
    for (const [run, state] of cases) {
      behaviour.refundRun = run;
      behaviour.live = freshLive();
      const out: any = await cancel();
      expect(out).toEqual({ ok: true, value: { refunds: [{ state }] } });
      for (const r of out.value.refunds) expect(Object.keys(r)).toEqual(["state"]);
      expect(JSON.stringify(out)).not.toContain(PAYMENT.id);
    }
    behaviour.recordFails = true;
    behaviour.live = freshLive();
    const out: any = await cancel();
    expect(out).toEqual({ ok: true, value: { refunds: [{ state: "needs-support" }] } });
    expect(JSON.stringify(out)).not.toMatch(/connection terminated|11111111/);
  });

  it("an obligation that could not be recorded: alerts a human naming the payment and its intent, dispatches nothing, and says so", async () => {
    behaviour.recordFails = true;
    expect(await cancel()).toEqual({ ok: true, value: { refunds: [{ state: "needs-support" }] } });
    expect(calls.refund).toEqual([]);
    const alert = calls.opsAlert.find((a) => a.startsWith("Refund NOT recorded"))!;
    expect(alert).toContain(PAYMENT.id);
    expect(alert).toContain(PAYMENT.paymentIntent);
    // The rest of the cancellation still runs: the return is gone.
    expect(calls.finish).toEqual([[SUB]]);
  });

  it("F7: when the final write throws, nothing is queued or sent, and the alert says the customer was not emailed", async () => {
    behaviour.finishFails = true;
    expect(await cancel()).toEqual(paidOk());
    // The obligation was recorded before the failed write: it is still dispatched.
    expect(calls.refund).toEqual([PAYMENT.id]);
    expect(calls.customerEmail).toHaveLength(0);
    expect(calls.opsAlert.join("\n")).toContain("NOT finished");
    expect(calls.opsAlert.join("\n")).toContain("has NOT been emailed");
  });

  it("still reports success when the confirmation email fails", async () => {
    behaviour.emailFails = true;
    expect(await cancel()).toEqual(paidOk());
    expect(calls.finish).toEqual([[SUB]]);
  });
});

describe("cancelling the same return twice", () => {
  it("the second call finds no live return: no-return, and nothing runs again", async () => {
    expect(await cancel()).toEqual(paidOk());
    const sequence = [...calls.sequence];
    expect(await cancel()).toEqual({ ok: false, reason: "no-return" });
    expect(calls.sequence).toEqual(sequence);
    expect(calls.refund).toHaveLength(1);
  });
});
