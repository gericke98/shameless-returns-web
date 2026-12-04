import { beforeEach, describe, expect, it, vi } from "vitest";

// The customer's cancel HANDLER (F4-2 R3, K1): what it reads, what it decides
// and what it answers. The cancel itself runs on a durable command
// (lib/cancellation/customer.ts); its database semantics — the conditional
// refunds, their activation or voiding in the outcome's own statement,
// recovery — are pinned against real migrations in tests/cancelCommands.test.ts.
// Here that module is the seam: the handler must take the claim before any
// effect, send through the command only, answer from what it decided, and
// never call Stripe.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));

const ORDER_ID = "13217168851270";
const SUB = "5b0c3f0e-7f7e-4a51-9a51-0d1f2c3b4a5d";
const OTHER_ORDERS_SUB = "6c1d4f1f-8f8f-4b62-8b62-1e2f3d4c5b6e";
/** The submission's return as Amphora issued it: a `RET …` id, not derivable from the order (#313313). */
const RET = "RET 179614317731942304";
const PAYMENT = { id: "11111111-1111-4111-8111-111111111111", paymentIntent: "pi_stored" };

const CMD = "c0000000-0000-4000-8000-0000000000c1";

const calls = {
  liveRead: [] as string[],
  carrierRead: [] as string[],
  /** The Amphora return id each dispatch sent (null: no Amphora record). */
  dispatched: [] as Array<string | null>,
  refused: [] as string[],
  shopifyCancel: [] as string[],
  refund: [] as string[],
  finish: [] as string[],
  claim: [] as string[],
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
  commandId: CMD,
});

const behaviour = {
  access: true,
  live: freshLive() as Live | null,
  movement: "not-moved" as "moved" | "not-moved" | "unreadable",
  /** What the command's dispatch recorded. */
  dispatch: { kind: "confirmed" } as any,
  shopifyFails: false,
  /** What the ledger's dispatch answers for each payment. */
  refundRun: { state: "confirmed", refunded: true, detail: null } as any,
  followUpFails: false,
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
}));
// K1: the command module — the handler's seam. The follow-up calls the deps
// the handler gave it (Shopify, the notice) as the real one does, in its order.
vi.mock("@/lib/cancellation/customer", () => ({
  loadCommand: async (id: string) => ({ id, order_id: ORDER_ID, registration_id: "r", kind: "customer-cancel", members: [SUB], payments: [] }),
  refuseCustomerCancel: async (_order: string, command: { id: string }) => {
    calls.refused.push(command.id);
    calls.sequence.push("refuse");
    return true;
  },
  dispatchCustomerCancel: async (_order: string, _command: unknown, _plan: unknown, amphora: { returnId: string | null }) => {
    calls.dispatched.push(amphora.returnId);
    calls.sequence.push("dispatch");
    return amphora.returnId ? behaviour.dispatch : { kind: "confirmed" };
  },
  followUpCustomerCancel: async (order: string, _id: string, deps: any) => {
    calls.sequence.push("follow-up");
    const shopify = await deps.shopifyCancel("gid://shopify/Return/1");
    if (!shopify.ok) calls.opsAlert.push(`shopify open: ${shopify.detail}`);
    if (behaviour.followUpFails) throw new Error("neon: connection terminated");
    calls.finish.push(SUB);
    calls.sequence.push("finish");
    behaviour.live = null; // the submission is cancelled: it owns no lines any more
    try {
      await deps.startNotice(order, NOTICE);
    } catch {
      // recovery owns a notice that did not start
    }
    calls.refund.push(...behaviour.claim.member.payments.map((p: any) => p.id));
    calls.sequence.push("refund");
    return { finished: true, problems: [], refunds: behaviour.claim.member.payments.map((p: any) => ({ paymentId: p.id, ...behaviour.refundRun })) };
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
// The handler never calls Amphora, Stripe or the ledger directly: the command does.
vi.mock("@/lib/server/amphora", () => ({
  cancelAmphoraReturn: async () => {
    throw new Error("the handler must not call Amphora itself");
  },
}));
vi.mock("@/lib/server/refundPayment", () => ({
  refundPayment: async () => {
    throw new Error("the customer's cancel must not call Stripe itself");
  },
  sendPaymentRefund: async () => {
    throw new Error("the customer's cancel must not call Stripe itself");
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
  expect(calls.dispatched).toHaveLength(0);
  expect(calls.shopifyCancel).toHaveLength(0);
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
  behaviour.dispatch = { kind: "confirmed" };
  behaviour.shopifyFails = false;
  behaviour.refundRun = { state: "confirmed", refunded: true, detail: null };
  behaviour.followUpFails = false;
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

  it("(F7 a) sends the cancel through its command, by the Amphora id we stored", async () => {
    await cancel();
    expect(calls.dispatched).toEqual([RET]);
  });

  it("the follow-up cancels its own Shopify return, finishes, emails through the effect engine, and reports the refunds", async () => {
    await cancel();
    expect(calls.shopifyCancel).toEqual(["gid://shopify/Return/1"]);
    expect(calls.finish).toEqual([SUB]);
    expect(calls.customerEmail).toEqual([NOTICE]);
    expect(calls.refund).toEqual([PAYMENT.id]);
    expect(calls.directPostmark).toEqual([]);
  });

  it("runs in the documented order: claim, dispatch, then the follow-up", async () => {
    await cancel();
    expect(calls.sequence).toEqual(["claim", "dispatch", "follow-up", "shopify", "finish", "email", "refund"]);
  });

  it("R3-1: a topped-up submission reports one refund per payment it owns", async () => {
    const TOP_UP = { id: "33333333-3333-4333-8333-333333333333", paymentIntent: "pi_topup" };
    behaviour.claim = { ...paidMember(), member: { ...paidMember().member, payments: [PAYMENT, TOP_UP] } };
    expect(await cancel()).toEqual({ ok: true, value: { refunds: [refunded, refunded] } });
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
});

describe("what the command recorded decides the answer (K1)", () => {
  it("Amphora refused (the command released the hold and voided the refunds): carrier-cancel-failed, no follow-up", async () => {
    behaviour.dispatch = { kind: "rejected", detail: "HTTP 404" };
    expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
    expect(calls.sequence).toEqual(["claim", "dispatch"]);
  });

  it("no answer from Amphora (the command is unknown, holds kept, ops alerted): needs-support, no follow-up", async () => {
    behaviour.dispatch = { kind: "unknown", detail: "socket hang up" };
    expect(await cancel()).toEqual({ ok: false, reason: "needs-support" });
    expect(calls.sequence).toEqual(["claim", "dispatch"]);
  });

  it("another run took the command: needs-support, no follow-up", async () => {
    behaviour.dispatch = { kind: "lost", detail: "taken" };
    expect(await cancel()).toEqual({ ok: false, reason: "needs-support" });
    expect(calls.finish).toHaveLength(0);
  });

  it("(F7 c) a SELF submission whose Amphora create never happened: dispatched with no Amphora id", async () => {
    behaviour.live = { ...freshLive(), method: "SELF" };
    behaviour.stored = { [SUB]: { kind: "none" } };
    expect(await cancel()).toEqual(paidOk());
    expect(calls.dispatched).toEqual([null]);
  });

  it("(F7 d) no stored Amphora return: the command is refused before any send, and ops alerted", async () => {
    behaviour.stored = {};
    expect(await cancel()).toEqual({ ok: false, reason: "carrier-cancel-failed" });
    expect(calls.refused).toEqual([CMD]);
    nothingExternal();
    expect(calls.opsAlert.join("\n")).toContain("no stored Amphora return");
  });

  it("a Shopify return that will not cancel does not strand the customer: refunded, alerted", async () => {
    behaviour.shopifyFails = true;
    expect(await cancel()).toEqual(paidOk());
    expect(calls.refund).toEqual([PAYMENT.id]);
    expect(calls.opsAlert.join("\n")).toContain("shopify open");
  });

  it("a follow-up that throws after the confirmation: the refunds are owed already — pending, recovery resumes", async () => {
    behaviour.followUpFails = true;
    expect(await cancel()).toEqual({ ok: true, value: { refunds: [{ state: "pending" }] } });
    expect(calls.customerEmail).toHaveLength(0);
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
  });

  it("still reports success when the confirmation email fails", async () => {
    behaviour.emailFails = true;
    expect(await cancel()).toEqual(paidOk());
    expect(calls.finish).toEqual([SUB]);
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
