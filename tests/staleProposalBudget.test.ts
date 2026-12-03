import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedOrder, propose } from "./support/lifecycleFixture";
import { vid } from "./support/verified";

// F4-1 T9 fix round (Codex #2): the stale-checkout sweep's budget holds INSIDE
// the Stripe calls. The REAL stripe-node client (its own timeout and retry
// machinery) talks to a Stripe that never answers; the real sweep and the real
// amphora-sync route run on PGlite. A stalled Stripe must not hold the sweep
// past its deadline, and the rest of the cron (the registration refresh) still runs.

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

/** Stripe's HTTP boundary: every request hangs until the client aborts it. */
const stalled = vi.hoisted(() => {
  const requests: string[] = [];
  const fetch = (url: any, init?: any) => {
    requests.push(String(url));
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")));
    });
  };
  return { requests, fetch };
});
const stripeRequests = stalled.requests;
vi.mock("@/lib/stripe", async () => {
  const { default: StripeClient } = await import("stripe");
  const client = new StripeClient("sk_test_stalled", {
    apiVersion: "2025-05-28.basil",
    httpClient: StripeClient.createFetchHttpClient(stalled.fetch as any),
  });
  return { stripeClient: () => client };
});

// The rest of amphora-sync, at its boundaries.
const amphora = vi.hoisted(() => ({ listed: 0 }));
// F4-3 §7: the refresh pages (counted: the refresh still ran after the stalled Stripe).
vi.mock("@/lib/parcels/refresh", () => ({
  registrationsToRefresh: async () => {
    amphora.listed++;
    return [];
  },
  refreshRegistrations: async () => [],
}));
vi.mock("@/lib/server/selfReturnSweep", () => ({ sweepSelfReturns: async () => ({}) }));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async () => {} }));
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async () => true,
  enqueueOpsAlerts: async () => ({ failed: 0 }),
}));

import { settleStaleProposals } from "@/lib/server/checkoutSettlement";
import { attachStripeSession } from "@/lib/server/submissionScope";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

/** Two paid proposals with sessions, both older than a Stripe session can stay open. */
async function twoStaleProposals() {
  const ids: string[] = [];
  for (const order of ["100", "200"]) {
    await seedOrder(q, order);
    const sub = await propose(order, "CORREOS", true);
    expect(await attachStripeSession(sub, `cs_${order}`, null)).toEqual({ attached: true });
    ids.push(sub.id);
  }
  await q(`UPDATE return_submissions SET created_at = now() - interval '26 hours'`);
  // The first is the older one: the sweep reaches it first.
  await q(`UPDATE return_submissions SET created_at = created_at - interval '1 hour' WHERE id = $1`, [ids[0]]);
  return ids;
}
const states = async () => (await q(`SELECT state FROM return_submissions ORDER BY created_at`)).map((r) => r.state);

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  stripeRequests.length = 0;
  amphora.listed = 0;
  process.env.CRON_SECRET = "s3cret";
});
afterEach(() => {
  vi.useRealTimers();
});

describe("settleStaleProposals: the deadline holds inside the Stripe calls", () => {
  it("a stalled Stripe read ends at the deadline: one request (no retries), budgetExhausted, the next proposal untried", async () => {
    const [first, second] = await twoStaleProposals();
    const budget = 400;
    const started = Date.now();
    const report = await settleStaleProposals((id) => vid(id), { deadline: started + budget });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(budget + 250);
    expect(report.budgetExhausted).toBe(true);
    expect(report.failed.map((f) => f.submission)).toEqual([first]);
    expect(report.failed[0].error).toMatch(/timeout/i);
    expect(report).toMatchObject({ released: [], paid: [], unsettled: [] });
    // The client's automatic retries would each get a fresh timeout: off.
    expect(stripeRequests).toHaveLength(1);
    expect(stripeRequests[0]).toContain("/v1/checkout/sessions/cs_100");
    // Nothing was decided on a read that never came back; `second` was never tried.
    expect(await states()).toEqual(["awaiting_payment", "awaiting_payment"]);
    expect(second).toBeTruthy();
  }, 5_000);

  it("a deadline already past: no Stripe call at all", async () => {
    await twoStaleProposals();
    const report = await settleStaleProposals((id) => vid(id), { deadline: Date.now() - 1 });
    expect(report).toMatchObject({ budgetExhausted: true, failed: [], released: [], paid: [], unsettled: [] });
    expect(stripeRequests).toEqual([]);
  });
});

describe("amphora-sync with a stalled Stripe", () => {
  it("the sweep gives up at its 15 s budget and the registration refresh still runs, inside the 60 s invocation", async () => {
    await twoStaleProposals();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const start = Date.now();
    const { GET } = await import("@/app/api/cron/amphora-sync/route");
    let done = false;
    const response = GET(new Request("https://x.test/api/cron/amphora-sync", { headers: { authorization: "Bearer s3cret" } })).finally(() => {
      done = true;
    });
    // Advance the (virtual) clock in steps until the route answers, or the
    // platform would have killed it (maxDuration = 60 s).
    while (!done && Date.now() - start < 60_000) await vi.advanceTimersByTimeAsync(250);

    expect(done).toBe(true);
    expect((await response).status).toBe(200);
    expect(amphora.listed).toBe(1);
    expect(Date.now() - start).toBeLessThanOrEqual(15_000 + 1_000);
    expect(stripeRequests).toHaveLength(1);
    expect(await states()).toEqual(["awaiting_payment", "awaiting_payment"]);
  }, 20_000);
});
