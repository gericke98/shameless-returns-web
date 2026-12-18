import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// F4-1 T8, layer "intent" (T6 wiring, end to end): the portal's free submit
// (lib/server/handlers/customer/submitReturn.ts) and the Stripe webhook
// (app/api/webhooks/stripe/route.ts), each REAL, record intent — the
// submission in `processing`, its one shipment, the lane's planned effects in
// `plannedEffects()` order — and start the lifecycle run exactly once, on the
// real Workflow runtime (@workflow/vitest) over PGlite. A Stripe redelivery
// records nothing twice and starts nothing twice. A crash between intent and
// start is picked up by lifecycle recovery once its grace has passed.
//
// Faked: the Postgres driver and providers (as in lifecycleRuntime), and in
// the TEST's module graph only, what lies outside T6: the Stripe SDK's
// signature check, the checkout-session creation (createStripeUrl, whose
// agreement is the real proposeSubmission via tests/support/lifecycleFixture),
// Next's request scope, and the SELF lane's fee lookup.

const db = await vi.hoisted(async () => {
  const { settlementDatabase } = await import("./support/settlementDb");
  return settlementDatabase();
});
const providers = await vi.hoisted(async () => (await import("./support/fakeProviders")).fakeProviders());
const world = vi.hoisted(() => ({ crashStarts: 0, starts: 0 }));
const stripe = vi.hoisted(() => ({ event: null as any }));
const checkout = vi.hoisted(() => ({ paid: false, sessionId: "cs_test_1", lane: "CORREOS" as "CORREOS" | "AMPHORA" | "SELF" }));

vi.mock("@neondatabase/serverless", async (importOriginal) => ({
  // Every real export (NeonDbError, which lib/describeError.ts matches on); only `neon` is replaced.
  ...(await importOriginal<object>()),
  ...(await import("./support/neonOverPglite")).neonOver(() => db),
}));
vi.mock("drizzle-orm/neon-http", async () => (await import("./support/neonOverPglite")).neonHttpOver(() => db));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      post: (url: string, body: unknown) => providers.post(url, body),
      request: (config: any) => providers.request(config),
    },
  };
});
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  cache: (fn: unknown) => fn,
}));
// The crash: Workflow's `start` fails after intent was recorded (the world
// unreachable, the function killed). Counted, so "started once" is measured.
vi.mock("workflow/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("workflow/api")>();
  return {
    ...actual,
    start: (async (...args: Parameters<typeof actual.start>) => {
      if (world.crashStarts > 0) {
        world.crashStarts--;
        throw new Error("workflow world unreachable");
      }
      world.starts++;
      return actual.start(...args);
    }) as typeof actual.start,
  };
});
vi.mock("next/headers", () => ({
  headers: async () => ({ get: () => "t=1,v1=sig" }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({ webhooks: { constructEvent: () => stripe.event } }),
}));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async () => {} }));
vi.mock("@/lib/server/payments", () => ({
  // The submit's lane decision is tested in tests/selfBookedRouting.test.ts;
  // here the proposal stands for each lane's STORED agreement (SELF included:
  // a SELF agreement made before #64 still runs its lifecycle).
  createStripeUrl: async (orderId: string) => {
    const { propose } = await import("./support/lifecycleFixture");
    const submission = await propose(orderId, checkout.lane, checkout.paid);
    if (!checkout.paid) return { ok: true, url: null, submission };
    const { attachStripeSession } = await import("@/lib/server/submissionScope");
    if (!(await attachStripeSession(submission, checkout.sessionId, null)).attached) throw new Error("not attached");
    return { ok: true, url: `https://checkout.stripe.example/${checkout.sessionId}`, submission };
  },
}));
// The submit's one valuation (V4): a pure return.
vi.mock("@/lib/loadBasket", async () => {
  const { pricedBasket, valued } = await import("./support/proposal");
  return { loadBasket: async () => pricedBasket([valued(1, 5000)], { order: { shippingCountry: "Spain" } }) };
});

import { getRun } from "workflow/api";
import { getWorld } from "workflow/runtime";
import { DOMESTIC_APPROVAL_KEY, plannedEffects, type LaneMethod } from "@/lib/lifecycle/lanes";
import { lifecycleCandidates, recoverLifecycles } from "@/lib/lifecycle/recovery";
import { submitReturnHandler } from "@/lib/server/handlers/customer/submitReturn";
import { POST as stripeWebhook } from "@/app/api/webhooks/stripe/route";
import { seedOrder } from "./support/lifecycleFixture";
import { vid } from "./support/verified";
import { SOME_SHOWN_TERMS } from "./support/proposal";

Object.assign(process.env, {
  SHOPIFY_ADMIN_TOKEN: "shpat_test",
  SHOPIFY_SHOP_URL: "https://shop.invalid",
  USERNAME_CORREOS: "correos-user",
  PASSWORD_CORREOS: "correos-pass",
  CODIGO_ETIQUETADOR_CORREOS: "LBL1",
  AMPHORA_API_KEY: "amphora-key",
  AMPHORA_TENANT_ID: "Shameless",
  POSTMARK_SERVER_TOKEN: "pm-token",
  NEXT_PUBLIC_APP_URL: "https://returns.example",
  STRIPE_WEBHOOK_SECRET: "whsec_test",
  AMPHORA_INTL_RETURNS_ENABLED: "true",
});

const q = async (text: string, params: any[] = []) => (await db.pg.query<any>(text, params)).rows;
const realFetch = globalThis.fetch;
const ORDER = "100";
const mint = (orderId: string) => vid(orderId);

type Lane = { name: string; method: LaneMethod; preregister: boolean; country: string };
const LANES: Lane[] = [
  { name: "CORREOS, pre-registration on", method: "CORREOS", preregister: true, country: "Spain" },
  { name: "CORREOS, pre-registration off", method: "CORREOS", preregister: false, country: "Spain" },
  { name: "AMPHORA", method: "AMPHORA", preregister: true, country: "France" },
  { name: "SELF", method: "SELF", preregister: true, country: "Spain" },
];

async function setUp(lane: Lane) {
  if (lane.preregister) delete process.env.AMPHORA_DOMESTIC_PREREGISTER;
  else process.env.AMPHORA_DOMESTIC_PREREGISTER = "off";
  checkout.lane = lane.method;
  await seedOrder(q, ORDER);
  await q(`UPDATE orders SET shipping_country = $1 WHERE id = $2`, [lane.country, ORDER]);
}

const ctx = () => ({ orderId: vid(ORDER), order: {} as any });
const submissions = () => q(`SELECT * FROM return_submissions WHERE order_id = $1 ORDER BY created_at`, [ORDER]);
async function intentOf(submissionId: string) {
  const shipments = await q(`SELECT id, method FROM return_shipments WHERE submission_id = $1`, [submissionId]);
  const effects = await q(
    `SELECT e.kind, e.command_key, e.seq, e.state FROM shipment_effects e
       JOIN return_shipments sh ON sh.id = e.shipment_id WHERE sh.submission_id = $1 ORDER BY e.seq`,
    [submissionId]
  );
  return { shipments, effects };
}
/** Every run the local world holds. */
async function runs(): Promise<any[]> {
  return (await (await getWorld()).runs.list({ pagination: { limit: 100 } } as any)).data;
}
/** The intent T6 must record for `lane`: one shipment of the lane, its planned effects in order. */
async function expectIntent(submissionId: string, lane: Lane) {
  const { shipments, effects } = await intentOf(submissionId);
  expect(shipments.map((s) => s.method)).toEqual([lane.method]);
  expect(effects.map((e) => [e.kind, e.command_key, e.seq])).toEqual(
    plannedEffects(lane.method, { domesticPreregister: lane.preregister }).map((p, i) => [p.kind, p.commandKey, i + 1])
  );
  if (lane.method === "CORREOS" && lane.preregister) {
    expect(effects.at(-1)?.command_key).toBe(DOMESTIC_APPROVAL_KEY);
  }
}
function paidEvent(sub: any) {
  return {
    type: "checkout.session.completed",
    data: {
      object: {
        id: checkout.sessionId,
        metadata: { id: ORDER, isCredit: "false", submission_id: sub.id },
        payment_intent: "pi_test_1",
        payment_status: "paid",
        amount_total: Number(sub.stripe_charge_cents),
        currency: "eur",
      },
    },
  };
}
const deliver = () =>
  stripeWebhook(new Request("https://returns.example/api/webhooks/stripe", { method: "POST", body: "{}" }) as any);

/** A paid submission awaiting Stripe, created through the real submit. */
async function awaitingPayment(lane: Lane) {
  checkout.paid = true;
  await setUp(lane);
  const res = await submitReturnHandler(ctx(), { payout: "refund", shownTerms: SOME_SHOWN_TERMS, commandId: crypto.randomUUID() });
  expect(res).toMatchObject({ ok: true, value: { navigate: `https://checkout.stripe.example/${checkout.sessionId}` } });
  const [sub] = await submissions();
  expect(sub.state).toBe("awaiting_payment");
  expect(world.starts).toBe(0);
  stripe.event = paidEvent(sub);
  return sub;
}

beforeAll(async () => {
  await db.ready;
  vi.stubGlobal("fetch", (url: unknown, init?: any) =>
    String(url).startsWith("https://shop.invalid") ? providers.fetch(url, init) : realFetch(url as any, init)
  );
});
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  for (const r of await runs()) {
    const run = getRun(r.runId);
    if (!["completed", "failed", "cancelled"].includes(await run.status)) await run.cancel();
  }
  await db.reset();
  providers.reset();
  world.crashStarts = 0;
  world.starts = 0;
  checkout.paid = false;
  stripe.event = null;
});

/** Runs this file's earlier tests left behind (the local world outlives a test), which a test must not count. */
let baseline = new Set<string>();
beforeEach(async () => {
  baseline = new Set((await runs()).map((r) => r.runId));
});
const ownRuns = async () => (await runs()).filter((r) => !baseline.has(r.runId));
/** Exchange reservation plan R2-1: an exchanged garment's Amphora hold is reserved by its own unplanned run (effectDispatch). */
const isLifecycleRun = (r: any) => String(r.workflowName ?? "").includes("returnLifecycle");
const lifecycleRuns = async () => (await ownRuns()).filter(isLifecycleRun);

describe.each(LANES)("free submit — $name", (lane) => {
  it("records intent and starts the lifecycle exactly once", async () => {
    await setUp(lane);
    const res = await submitReturnHandler(ctx(), { payout: "refund", shownTerms: SOME_SHOWN_TERMS, commandId: crypto.randomUUID() });
    expect(res).toEqual({ ok: true, value: { navigate: `/success?submission=${(await submissions())[0].id}` } });

    const [sub] = await submissions();
    expect(sub.return_method).toBe(lane.method);
    expect(sub.processing_at).toBeTruthy();
    await expectIntent(sub.id, lane);
    const owned = await ownRuns();
    expect(owned).toHaveLength(1);
    expect(owned[0].runId).toBe(sub.workflow_run_id);
    expect(world.starts).toBe(1);
    await expectOneRunOwn(sub.id, lane);
  });
});

describe.each(LANES)("Stripe webhook — $name", (lane) => {
  it("records intent and starts once; a redelivery records nothing twice and starts nothing twice", async () => {
    const sub = await awaitingPayment(lane);

    expect((await deliver()).status).toBe(200);
    const [after] = await submissions();
    expect(after.stripe_payment_intent).toBe("pi_test_1");
    // Q1: the payment is the submission's (order_payments); the order row is not written.
    expect((await q(`SELECT p.stripe_payment_intent FROM order_payments p WHERE p.id = $1`, [after.payment_id]))[0].stripe_payment_intent).toBe("pi_test_1");
    expect((await q(`SELECT stripe_payment_intent FROM orders WHERE id = $1`, [ORDER]))[0].stripe_payment_intent).toBeNull();
    await expectIntent(sub.id, lane);
    const run = await expectOneRunOwn(sub.id, lane);
    const before = await intentOf(sub.id);

    // Stripe redelivers the same event.
    expect((await deliver()).status).toBe(200);
    expect(await intentOf(sub.id)).toEqual(before);
    expect((await lifecycleRuns()).map((r) => r.runId)).toEqual([run.runId]);
    expect((await submissions())[0].workflow_run_id).toBe(run.runId);
    expect(providers.count("shopify", "CreateReturn")).toBe(1);
    // The exchanged garment's replacement is reserved at Amphora exactly once, redelivery or not.
    const [{ n: holds }] = await q(`SELECT count(*)::int AS n FROM amphora_stock_holds WHERE submission_id = $1`, [sub.id]);
    expect(holds).toBe(1); // the paid submission exchanges one garment
    expect(providers.count("amphora", "reserve")).toBe(holds);
    expect((await ownRuns()).filter((r) => !isLifecycleRun(r))).toHaveLength(holds);
  });
});

/** The run the submission records is the ONLY run this test made, started once, and it does the lane's work. */
async function expectOneRunOwn(submissionId: string, lane: Lane) {
  const [row] = await q(`SELECT workflow_run_id FROM return_submissions WHERE id = $1`, [submissionId]);
  expect(row.workflow_run_id).toBeTruthy();
  expect((await lifecycleRuns()).map((r) => r.runId)).toEqual([row.workflow_run_id]);
  const run = getRun(row.workflow_run_id);
  if (lane.method === "SELF") {
    // It waits for the customer's tracking; its booking is done.
    await vi.waitFor(async () => expect(providers.count("postmark", "instructions")).toBe(1), { timeout: 20_000 });
  } else {
    expect(await run.returnValue).toEqual({ done: true });
  }
  expect(providers.count("shopify", "CreateReturn")).toBe(1);
  // The lifecycle was started once from outside it (the reserve runs a paid
  // exchange's hold starts are started inside its step, which this mock does not count).
  expect(world.starts).toBe(1);
  // Exchange reservation plan R2-1: each Amphora hold's reserve is sent exactly once.
  const [{ n: holds }] = await q(`SELECT count(*)::int AS n FROM amphora_stock_holds WHERE submission_id = $1`, [submissionId]);
  await vi.waitFor(async () => expect(providers.count("amphora", "reserve")).toBe(holds), { timeout: 20_000 });
  return run;
}

describe("a crash between intent and start", () => {
  const lane = LANES[0];

  it("free submit: intent stands, the customer still gets /success, and recovery starts the run once its grace has passed", async () => {
    await setUp(lane);
    world.crashStarts = 1;
    const res = await submitReturnHandler(ctx(), { payout: "refund", shownTerms: SOME_SHOWN_TERMS, commandId: crypto.randomUUID() });
    expect(res).toEqual({ ok: true, value: { navigate: `/success?submission=${(await submissions())[0].id}` } });

    const [sub] = await submissions();
    expect(sub.state).toBe("processing");
    expect(sub.workflow_run_id).toBeNull();
    await expectIntent(sub.id, lane);
    expect(await ownRuns()).toEqual([]);

    // Inside the grace, recovery leaves it alone (the submit may still be starting it).
    expect((await recoverLifecycles(mint, { deadline: Date.now() + 30_000 })).started).toEqual([]);
    await q(`UPDATE return_submissions SET processing_at = now() - interval '3 minutes' WHERE id = $1`, [sub.id]);
    expect(await lifecycleCandidates(10)).toHaveLength(1);
    expect((await recoverLifecycles(mint, { deadline: Date.now() + 30_000 })).started).toEqual([
      { submission: sub.id, generation: sub.lifecycle_generation },
    ]);
    await expectOneRunOwn(sub.id, lane);
    expect(await lifecycleCandidates(10)).toEqual([]);
  });

  it("Stripe webhook: the paid intent stands (200 to Stripe); its redelivery starts the run, once", async () => {
    const sub = await awaitingPayment(lane);
    world.crashStarts = 1;
    expect((await deliver()).status).toBe(200);
    const [after] = await submissions();
    expect(after.state).toBe("processing");
    expect(after.workflow_run_id).toBeNull();
    await expectIntent(sub.id, lane);
    expect(await ownRuns()).toEqual([]);

    expect((await deliver()).status).toBe(200);
    await expectOneRunOwn(sub.id, lane);
    expect(await intentOf(sub.id)).toMatchObject({ shipments: [{ method: lane.method }] });
  });

  it("Stripe webhook: with no redelivery, recovery starts it after the grace", async () => {
    const sub = await awaitingPayment(lane);
    world.crashStarts = 1;
    expect((await deliver()).status).toBe(200);
    await q(`UPDATE return_submissions SET processing_at = now() - interval '3 minutes' WHERE id = $1`, [sub.id]);
    expect((await recoverLifecycles(mint, { deadline: Date.now() + 30_000 })).started).toEqual([
      { submission: sub.id, generation: Number((await submissions())[0].lifecycle_generation) },
    ]);
    await expectOneRunOwn(sub.id, lane);
  });
});
