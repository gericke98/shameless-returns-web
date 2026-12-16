import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { buildAgreement } from "@/lib/agreement";
import type { ValuedLine } from "@/lib/basket";
import { LANE_METHODS, plannedEffects, type LaneMethod } from "@/lib/lifecycle/lanes";
import { lanePlanRows } from "@/lib/lifecycle/intent";
import { isPastPaymentFence, SUBMISSION_STATES } from "@/lib/submissionStates";
import type { VerifiedSubmission } from "@/lib/server/identity";
import { vid } from "./support/verified";
import { aCommand } from "./support/submitCommand";

// Intent (F4 plan rev 3 §A, B2, B8; F4-1 T6) against the REAL 0017 SQL on
// PGlite: accepting a submission — free or paid — is ONE statement that moves
// it to `processing`, inserts its one shipment, and inserts exactly the lane's
// `plannedEffects()` in seq order. A guard that does not hold inserts nothing.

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

const scope = () => import("@/lib/server/submissionScope");
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

const line = (id: number, action: "DEVOLUCIÓN" | "CAMBIO", cents: number, repl = 0): ValuedLine => ({
  id,
  action,
  quantity: 1,
  returnedCents: cents,
  replacementCents: repl,
  degraded: false,
});

/** Free: a pure return. Paid: an exchange that owes 25.00 EUR. */
async function propose(orderId: string, method: LaneMethod, paid = false): Promise<VerifiedSubmission> {
  const { proposeSubmission, resolveCommand } = await scope();
  const commandId = crypto.randomUUID();
  const resolved = await resolveCommand(vid(orderId), commandId);
  if (resolved.kind !== "new") throw new Error("replay");
  // Each order its own productsorder row (T9 R1-9): a row belongs to one order,
  // and drizzle/0017 lets only one submission hold it.
  const row = Number(orderId) * 10 + 1;
  const lines = paid ? [line(row, "CAMBIO", 4000, 6000)] : [line(row, "DEVOLUCIÓN", 5000)];
  const result = await proposeSubmission(vid(orderId), {
    command: aCommand({ id: commandId }),
    // The database half of a proposal (Stripe's half is tests/checkoutSettlement.test.ts).
    prior: resolved.prior ? { id: resolved.prior.submission.id, stripeSessionId: resolved.prior.stripeSessionId } : null,
    returnMethod: method,
    agreement: buildAgreement({
      lines,
      returnLegCents: 500,
      outboundLegCents: 0,
      feeCents: 500,
      selfBooked: method === "SELF",
      tender: "refund",
    }),
    lines: lines.map((l) => ({
      productsorderId: l.id,
      shopifyLineItemId: `li-${l.id}`,
      fulfillmentLineItemId: `gid://shopify/FulfillmentLineItem/${l.id}`,
      newVariantId: l.action === "CAMBIO" ? "gid://shopify/ProductVariant/9" : null,
      newVariantTitle: l.action === "CAMBIO" ? "M" : null,
      reason: "size",
      notes: null,
    })),
  });
  if (!result.ok) throw new Error("conflict");
  return result.submission;
}

const submissionRow = async (sub: VerifiedSubmission) =>
  (await q(`SELECT * FROM return_submissions WHERE id = $1`, [sub.id]))[0];
const shipments = async (sub: VerifiedSubmission) =>
  q(`SELECT * FROM return_shipments WHERE submission_id = $1`, [sub.id]);
/** The plan as the run reads it (lib/lifecycle/steps.ts loadPlan): seq NOT NULL, ORDER BY seq. */
const plan = async (sub: VerifiedSubmission) =>
  q(
    `SELECT e.kind, e.command_key, e.seq, e.state, e.generation, e.claim_token
       FROM shipment_effects e JOIN return_shipments sh ON sh.id = e.shipment_id
      WHERE sh.submission_id = $1 AND e.seq IS NOT NULL ORDER BY e.seq`,
    [sub.id]
  );
const allEffects = async () => q(`SELECT 1 FROM shipment_effects`);

const PAID = { sessionId: "cs_1", amountTotal: 2500, currency: "eur", paymentStatus: "paid", paymentIntent: "pi_1" };

async function paidSubmission(orderId: string, method: LaneMethod = "AMPHORA") {
  const { attachStripeSession } = await scope();
  const sub = await propose(orderId, method, true);
  expect(await attachStripeSession(sub, "cs_1", null)).toEqual({ attached: true });
  return sub;
}

const savedEnv = process.env.AMPHORA_DOMESTIC_PREREGISTER;

describe("intent: accept = processing + one shipment + the lane's planned effects, one statement", () => {
  beforeAll(async () => {
    await env.ready;
  });
  beforeEach(async () => {
    await env.reset();
    delete process.env.AMPHORA_DOMESTIC_PREREGISTER;
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.AMPHORA_DOMESTIC_PREREGISTER;
    else process.env.AMPHORA_DOMESTIC_PREREGISTER = savedEnv;
  });

  for (const method of LANE_METHODS) {
    it(`${method}: one shipment, and exactly plannedEffects(${method}) in seq order, undispatched`, async () => {
      const { acceptFreeSubmission } = await scope();
      const sub = await propose("100", method);

      expect(await acceptFreeSubmission(sub)).toEqual({ generation: 0 });

      const row = await submissionRow(sub);
      expect(row.state).toBe("processing");
      expect(row.processing_at).not.toBeNull();
      expect(row.accepted_at).toBeNull();

      const ships = await shipments(sub);
      expect(ships).toHaveLength(1);
      expect(ships[0]).toMatchObject({ order_id: "100", method });

      const expected = plannedEffects(method, { domesticPreregister: true });
      const rows = await plan(sub);
      expect(rows.map((r) => ({ kind: r.kind, commandKey: r.command_key }))).toEqual(expected);
      expect(rows.map((r) => r.seq)).toEqual(expected.map((_, i) => i + 1));
      for (const r of rows) expect(r).toMatchObject({ state: "undispatched", generation: null, claim_token: null });
      // Nothing outside the plan: effects the run decides on later have seq NULL and are not written here.
      expect(await allEffects()).toHaveLength(expected.length);
    });
  }

  it("CORREOS pre-registers on Amphora unless AMPHORA_DOMESTIC_PREREGISTER is off: 5 effects on, 3 off", async () => {
    const { acceptFreeSubmission } = await scope();

    const on = await propose("100", "CORREOS");
    await acceptFreeSubmission(on);
    expect((await plan(on)).map((r) => r.kind)).toEqual([
      "shopify_return",
      "correos_label",
      "notify",
      "amphora_create",
      "amphora_approve",
    ]);

    process.env.AMPHORA_DOMESTIC_PREREGISTER = "OFF";
    const off = await propose("200", "CORREOS");
    await acceptFreeSubmission(off);
    expect((await plan(off)).map((r) => r.kind)).toEqual(["shopify_return", "correos_label", "notify"]);
  });

  it("the flag is frozen at intent: changing it later does not change a recorded plan", async () => {
    const { acceptFreeSubmission } = await scope();
    const sub = await propose("100", "CORREOS");
    await acceptFreeSubmission(sub);
    process.env.AMPHORA_DOMESTIC_PREREGISTER = "off";
    expect(await plan(sub)).toHaveLength(5);
  });

  it("a second accept is a no-op: no second shipment, no second plan", async () => {
    const { acceptFreeSubmission } = await scope();
    const sub = await propose("100", "AMPHORA");
    await acceptFreeSubmission(sub);

    expect(await acceptFreeSubmission(sub)).toBeNull();

    expect(await shipments(sub)).toHaveLength(1);
    expect(await allEffects()).toHaveLength(3);
    // F4-4a: the intent records the parcel the shipment travels in — one
    // lifecycle registration, linked by the lifecycle, of this order — once.
    expect(await q(`SELECT r.order_id, r.origin, r.state, k.submission_id, k.decided_by, k.shopify_return_id
                      FROM return_shipments sh
                      JOIN parcel_registrations r ON r.id = sh.registration_id
                      JOIN registration_links k ON k.registration_id = r.id AND k.submission_id = sh.submission_id`))
      .toEqual([{ order_id: "100", origin: "lifecycle", state: "live", submission_id: sub.id, decided_by: "lifecycle", shopify_return_id: null }]);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 1 }]);
  });

  it("a free accept never takes a submission that owes Stripe, and inserts nothing for it", async () => {
    const { acceptFreeSubmission } = await scope();
    const owing = await propose("100", "AMPHORA", true);

    expect(await acceptFreeSubmission(owing)).toBeNull();

    expect((await submissionRow(owing)).state).toBe("awaiting_payment");
    expect(await shipments(owing)).toHaveLength(0);
    expect(await allEffects()).toHaveLength(0);
  });

  it("the generation returned is the submission's own", async () => {
    const { acceptFreeSubmission } = await scope();
    const sub = await propose("100", "SELF");
    await q(`UPDATE return_submissions SET lifecycle_generation = 4 WHERE id = $1`, [sub.id]);

    expect(await acceptFreeSubmission(sub)).toEqual({ generation: 4 });
  });
});

describe("intent on the paid path (the Stripe webhook)", () => {
  beforeAll(async () => {
    await env.ready;
  });
  beforeEach(async () => {
    await env.reset();
    delete process.env.AMPHORA_DOMESTIC_PREREGISTER;
  });

  it("the payment asked for: processing, the payment intent stored, one shipment, the plan", async () => {
    const { acceptPaidSubmission } = await scope();
    const sub = await paidSubmission("100", "SELF");
    // A self-booked exchange owes only the outbound leg: pay exactly what it asked.
    const owed = Number((await submissionRow(sub)).stripe_charge_cents);

    expect(await acceptPaidSubmission(sub, { ...PAID, amountTotal: owed })).toEqual({ kind: "accepted", generation: 0 });

    const row = await submissionRow(sub);
    expect(row).toMatchObject({ state: "processing", stripe_payment_intent: "pi_1" });
    expect(row.processing_at).not.toBeNull();
    expect(await shipments(sub)).toHaveLength(1);
    expect((await plan(sub)).map((r) => ({ kind: r.kind, commandKey: r.command_key }))).toEqual(
      plannedEffects("SELF", { domesticPreregister: true })
    );
  });

  for (const [what, evidence] of [
    ["wrong amount", { ...PAID, amountTotal: 2400 }],
    ["no amount", { ...PAID, amountTotal: null }],
    ["wrong session", { ...PAID, sessionId: "cs_other" }],
    ["wrong currency", { ...PAID, currency: "usd" }],
    ["not paid", { ...PAID, paymentStatus: "unpaid" }],
  ] as const) {
    it(`${what}: mismatch, and nothing changes or is inserted`, async () => {
      const { acceptPaidSubmission } = await scope();
      const sub = await paidSubmission("100");

      expect(await acceptPaidSubmission(sub, evidence)).toMatchObject({ kind: "mismatch" });

      expect(await submissionRow(sub)).toMatchObject({ state: "awaiting_payment", stripe_payment_intent: null });
      expect(await shipments(sub)).toHaveLength(0);
      expect(await allEffects()).toHaveLength(0);
    });
  }

  it("a payment for a superseded submission is refused and inserts nothing", async () => {
    const { acceptPaidSubmission } = await scope();
    const old = await paidSubmission("100");
    await propose("100", "AMPHORA", true);

    expect(await acceptPaidSubmission(old, PAID)).toEqual({ kind: "superseded", state: "superseded" });
    expect(await q(`SELECT 1 FROM return_shipments`)).toHaveLength(0);
  });

  it("a redelivery is a duplicate carrying where the submission is now and its generation", async () => {
    const { acceptPaidSubmission } = await scope();
    const sub = await paidSubmission("100");
    await acceptPaidSubmission(sub, PAID);

    expect(await acceptPaidSubmission(sub, PAID)).toEqual({ kind: "duplicate", state: "processing", generation: 0 });

    // Later: confirmed by the lifecycle, after a recovery generation.
    await q(`UPDATE return_submissions SET state = 'accepted', accepted_at = now(), lifecycle_generation = 2 WHERE id = $1`, [sub.id]);
    expect(await acceptPaidSubmission(sub, PAID)).toEqual({ kind: "duplicate", state: "accepted", generation: 2 });

    expect(await shipments(sub)).toHaveLength(1);
    expect(await allEffects()).toHaveLength(3);
    // F4-4a: the intent records the parcel the shipment travels in — one
    // lifecycle registration, linked by the lifecycle, of this order — once.
    expect(await q(`SELECT r.order_id, r.origin, r.state, k.submission_id, k.decided_by, k.shopify_return_id
                      FROM return_shipments sh
                      JOIN parcel_registrations r ON r.id = sh.registration_id
                      JOIN registration_links k ON k.registration_id = r.id AND k.submission_id = sh.submission_id`))
      .toEqual([{ order_id: "100", origin: "lifecycle", state: "live", submission_id: sub.id, decided_by: "lifecycle", shopify_return_id: null }]);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 1 }]);
  });

  it("a different session on a submission already taken is a mismatch, not a duplicate", async () => {
    const { acceptPaidSubmission } = await scope();
    const sub = await paidSubmission("100");
    await acceptPaidSubmission(sub, PAID);

    expect(await acceptPaidSubmission(sub, { ...PAID, sessionId: "cs_other" })).toMatchObject({ kind: "mismatch" });
  });
});

describe("the plan rows and the duplicate predicate", () => {
  it("lanePlanRows is plannedEffects for every lane, seq 1..n per lane", () => {
    for (const domesticPreregister of [true, false]) {
      const rows = lanePlanRows({ domesticPreregister });
      for (const method of LANE_METHODS) {
        const lane = rows.filter((r) => r.method === method);
        expect(lane.map((r) => ({ kind: r.kind, commandKey: r.commandKey }))).toEqual(
          plannedEffects(method, { domesticPreregister })
        );
        expect(lane.map((r) => r.seq)).toEqual(lane.map((_, i) => i + 1));
      }
    }
  });

  it("past the payment fence = every state except awaiting_payment and the discarded proposals", () => {
    expect(SUBMISSION_STATES.filter(isPastPaymentFence)).toEqual(
      SUBMISSION_STATES.filter((s) => !["awaiting_payment", "superseded", "abandoned"].includes(s))
    );
  });
});
