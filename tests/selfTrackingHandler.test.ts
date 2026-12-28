import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The customer's tracking submit (F4-2 §3, R3), at the handler: every check
// that must refuse BEFORE anything is written (the number is pinned write-once
// at Amphora), the carrier verdict, and what happens after the attempt commits.
// The attempt writer itself is tested on real SQL (tests/selfTrackingDb.test.ts).

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));

const order: Record<string, any> = { id: "13221047697734", orderNumber: "#311174", email: "customer@example.com" };
let access = true;
vi.mock("@/lib/orderAccess", () => ({ currentOrderId: async () => (access ? order.id : null) }));
vi.mock("@/lib/requireAdmin", () => ({ adminEmail: async () => null }));
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlert: async () => true }));
vi.mock("@/lib/server/orderScope", () => ({ orderScope: (id: string) => ({ id, read: async () => order }) }));
vi.mock("@/db/queries", () => ({ getOrderByIdFresh: async () => order, getOrderById: async () => order }));

const SUB = "11111111-1111-4111-8111-111111111111";
vi.mock("@/lib/server/submissionScope", () => ({
  submissionOf: async (orderId: string, id: string) => (id === SUB ? { id, orderId } : null),
}));

let verdict: "verified" | "unknown" | "unreadable" = "verified";
const lookedUp: Array<{ verifier: string; number: string }> = [];
vi.mock("@/lib/carrierLookup", () => ({
  verifyWithCarrier: async (option: { verify: string }, number: string) => {
    lookedUp.push({ verifier: option.verify, number });
    return verdict;
  },
}));

const attempts: any[] = [];
let writerAnswer: any = null;
vi.mock("@/lib/selfTracking", () => ({
  submitTrackingAttempt: async (sub: any, a: any) => {
    attempts.push({ sub, ...a });
    if (writerAnswer) return writerAnswer;
    return a.verifiedBy
      ? { kind: "verified", attemptId: "att-1", approveEffectId: "eff-1" }
      : { kind: "submitted", attemptId: "att-1" };
  },
}));
const registered: Array<{ attempt: string; option: string | null; number: string }> = [];
let registerFails = false;
vi.mock("@/lib/track17Check", () => ({
  registerAttempts: async (attempts: any[]) => {
    if (registerFails) throw new Error("17track unreachable");
    registered.push(...attempts.map((a) => ({ attempt: a.attemptId, option: a.carrierOption, number: a.number })));
    return { registered: [], failed: [], deferred: null };
  },
}));
const dispatched: string[] = [];
const woken: Array<{ submission: string; attempt: string }> = [];
let dispatchFails = false;
vi.mock("@/lib/lifecycle/run", () => ({
  startEffectDispatch: async (_job: unknown, id: string) => {
    if (dispatchFails) throw new Error("world unreachable");
    dispatched.push(id);
    return { runId: "r" };
  },
  wakeLifecycle: async (_job: unknown, submission: string, attempt: string) => {
    woken.push({ submission, attempt });
    return { woken: true, generation: 0 };
  },
}));

async function submit(carrier = "DHL", number = "JD0123456789", url?: unknown, submissionId = SUB) {
  const { submitTracking } = await import("@/actions/tracking");
  return submitTracking({
    expectedOrderId: order.id,
    submissionId,
    carrierOption: carrier,
    trackingNumber: number,
    ...(url === undefined ? {} : { trackingUrl: url as string }),
  });
}

beforeEach(() => {
  access = true;
  verdict = "verified";
  lookedUp.length = 0;
  attempts.length = 0;
  writerAnswer = null;
  dispatched.length = 0;
  woken.length = 0;
  dispatchFails = false;
  registered.length = 0;
  registerFails = false;
});

describe("refused before anything is written", () => {
  it("no portal session", async () => {
    access = false;
    expect((await submit()).ok).toBe(false);
    expect(attempts).toEqual([]);
  });

  it("a submission of another order (R3: bound by submissionOf)", async () => {
    expect(await submit("DHL", "JD0123456789", undefined, "22222222-2222-4222-8222-222222222222")).toEqual({
      ok: false,
      reason: "no-active-self-return",
    });
    expect(attempts).toEqual([]);
  });

  it("an unknown carrier, an empty or absurd number, the order's own reference", async () => {
    expect(await submit("Correos de mi primo", "X1")).toEqual({ ok: false, reason: "unknown-carrier" });
    expect((await submit("DHL", "   ")).ok).toBe(false);
    expect(await submit("DHL", "1Z".repeat(200))).toEqual({ ok: false, reason: "too-long" });
    for (const typed of ["#311174", "311174", "311 174", order.id]) {
      expect(await submit("CORREOS", typed)).toEqual({ ok: false, reason: "order-number" });
    }
    expect(attempts).toEqual([]);
    expect(lookedUp).toEqual([]); // a number refused for its shape is never looked up
  });

  it("a non-string number never reaches the handler (the schema refuses it)", async () => {
    const { submitTracking } = await import("@/actions/tracking");
    for (const junk of [{ toString: () => "1Z999" }, ["1Z999"], 1234, null, undefined]) {
      expect(
        await submitTracking({ expectedOrderId: order.id, submissionId: SUB, carrierOption: "DHL", trackingNumber: junk as any })
      ).toEqual({ ok: false, reason: "invalid-input" });
    }
    expect(attempts).toEqual([]);
  });

  it("'Other' with no link; a NACEX number its link cannot be built from", async () => {
    expect(await submit("OTHER", "7280/13972666")).toEqual({ ok: false, reason: "missing-url" });
    expect(await submit("NACEX", "13972666")).toEqual({ ok: false, reason: "wrong-format" });
    expect(attempts).toEqual([]);
  });

  it("17track R4-7: a character a tracking number cannot hold is refused before any lookup", async () => {
    expect(await submit("UPS", "1Z3EF3226828092é06")).toEqual({ ok: false, reason: "invalid-tracking" });
    expect(attempts).toEqual([]);
    expect(lookedUp).toEqual([]);
  });

  it("a number the carrier says it does not know", async () => {
    verdict = "unknown";
    expect(await submit("CORREOS", "PQ0000000000000000000XX")).toEqual({ ok: false, reason: "not-at-carrier" });
    expect(attempts).toEqual([]);
  });
});

describe("the attempt", () => {
  it("verified by the carrier: written verified, its approval dispatched and the SELF run woken after the commit", async () => {
    expect(await submit("CORREOS", "PQ0B7K0000043680128110B")).toEqual({ ok: true, value: { pending: false } });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ sub: { id: SUB }, carrier: "CORREOS", number: "PQ0B7K0000043680128110B", verifiedBy: "carrier:correos", why: null });
    expect(dispatched).toEqual(["eff-1"]);
    expect(woken).toEqual([{ submission: SUB, attempt: "att-1" }]);
  });

  it("17track R4-7: the carrier is asked about, and the writer stores, the CANONICAL number", async () => {
    await submit("CORREOS", " pq0b7k\u00A00000043680128110b\uFEFF ");
    expect(lookedUp).toEqual([{ verifier: "correos", number: "PQ0B7K0000043680128110B" }]);
    expect(attempts[0].number).toBe("PQ0B7K0000043680128110B");
  });

  it("a NACEX number NACEX verified carries its NACEX tracking page", async () => {
    await submit("NACEX", "7280/13972666");
    expect(attempts[0].carrierUrl).toBe("https://www.nacex.es/seguimientoDetalle.do?agencia_origen=7280&numero_albaran=13972666&externo=N");
  });

  it.each([
    ["a carrier we cannot ask", "DHL", "JD0123456789", "cannot be checked"],
    ["a carrier that did not answer", "CORREOS", "PQ0B7K0000043680128110B", "did not answer"],
  ])("%s: written for ops to confirm, nothing dispatched", async (_l, carrier, number, why) => {
    verdict = "unreadable";
    expect(await submit(carrier, number)).toEqual({ ok: true, value: { pending: true } });
    expect(attempts[0]).toMatchObject({ verifiedBy: null, number });
    expect(attempts[0].why).toContain(why);
    expect(dispatched).toEqual([]);
  });

  it("does not ask a carrier that has no check", async () => {
    await submit("DHL", "JD0123456789");
    expect(lookedUp).toEqual([]);
  });

  it("'Other' keeps the customer's link (trimmed); a carrier whose link we build ignores the client's", async () => {
    const LINK = "https://www.cttexpresso.pt/track?ref=7280-13972666";
    await submit("OTHER", "7280/13972666", `  ${LINK}  `);
    await submit("DHL", "JD0123456789", "https://evil.example.com/x");
    expect(attempts[0].carrierUrl).toBe(LINK);
    expect(attempts[1].carrierUrl).toContain("dhl.com");
  });

  describe("17track (R4-1, R4-2)", () => {
    afterEach(() => {
      delete process.env.TRACK17_TOKEN;
    });

    it("DHL Parcel (Spain): the option id is stored, the Amphora code is DHL; unreadable with the token → the cron's", async () => {
      process.env.TRACK17_TOKEN = "t";
      verdict = "unreadable";
      expect(await submit("DHL_PARCEL_ES", "JJD00026866038333887001")).toEqual({ ok: true, value: { pending: true } });
      expect(lookedUp).toEqual([{ verifier: "track17", number: "JJD00026866038333887001" }]);
      expect(attempts[0]).toMatchObject({ carrier: "DHL", carrierOption: "DHL_PARCEL_ES", autoCheck: true, verifiedBy: null });
    });

    it("R4-4: the cron's attempt is registered after the commit; a failure there still answers the customer", async () => {
      process.env.TRACK17_TOKEN = "t";
      verdict = "unreadable";
      writerAnswer = { kind: "submitted", attemptId: "att-9", autoCheck: true };
      await submit("GLS_ES", "610003228800080017");
      expect(registered).toEqual([{ attempt: "att-9", option: "GLS_ES", number: "610003228800080017" }]);
      registerFails = true;
      expect(await submit("GLS_ES", "610003228800080017")).toEqual({ ok: true, value: { pending: true } });
      // Not the cron's: nothing to register.
      registerFails = false;
      registered.length = 0;
      writerAnswer = { kind: "submitted", attemptId: "att-10", autoCheck: false };
      await submit("GLS_ES", "610003228800080017");
      expect(registered).toEqual([]);
    });

    it("no token: today's path exactly — not the cron's", async () => {
      verdict = "unreadable";
      await submit("UPS", "1Z3EF3226828092006");
      expect(attempts[0]).toMatchObject({ carrier: "UPS", carrierOption: "UPS", autoCheck: false, verifiedBy: null });
    });

    it("verified at submit pins at once (carrier:track17); unknown is refused; a carrier without a key is never the cron's", async () => {
      process.env.TRACK17_TOKEN = "t";
      await submit("UPS", "1Z3EF3226828092006");
      expect(attempts[0]).toMatchObject({ verifiedBy: "carrier:track17", autoCheck: false });
      verdict = "unknown";
      expect(await submit("UPS", "1Z3EF3226828092006")).toEqual({ ok: false, reason: "not-at-carrier" });
      verdict = "unreadable";
      await submit("CORREOS", "PQ0B7K0000043680128110B");
      expect(attempts[attempts.length - 1]).toMatchObject({ autoCheck: false });
    });
  });

  it("the writer's refusal is the customer's answer", async () => {
    writerAnswer = { kind: "refused", reason: "tracking-in-use" };
    expect(await submit("CORREOS", "PQ0B7K0000043680128110B")).toEqual({ ok: false, reason: "tracking-in-use" });
    expect(dispatched).toEqual([]);
  });

  it("a dispatch that fails after the commit still answers the customer: recovery owns it (R7)", async () => {
    dispatchFails = true;
    expect(await submit("CORREOS", "PQ0B7K0000043680128110B")).toEqual({ ok: true, value: { pending: false } });
  });
});
