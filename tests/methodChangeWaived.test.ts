import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";
import { planFor } from "./support/settlementSeed";
import { RETURN, returnFacts } from "./support/planFixtures";
import { sys, vid } from "./support/verified";

// Change-method W-10 (B2 divergence 10): settlement ∈ deduct | pay-link | waived,
// decided from the two agreements on the REAL migrations (PGlite).
//   top-up = new.stripeChargeCents − old.stripeChargeCents
//   ≥ STRIPE_MINIMUM_CENTS (50)  → pay-link for exactly that
//   0 < top-up < 50              → waived: the agreement keeps the old Stripe
//                                  charge, adds the top-up to waived_cents; no Stripe
//   new waiver > old waiver      → waived, by the increase
//   otherwise                    → deduct

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/lifecycle/run", () => ({ startEffectDispatch: async () => ({ runId: "r" }), wakeLifecycleForChange: async () => {} }));
const stripe = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => {
    stripe.calls += 1;
    throw new Error("no Stripe call is expected");
  },
}));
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

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const readAmphora = async () => [pendingRecord(ORDER)];

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  stripe.calls = 0;
});

async function preview(submissionId: string) {
  const { previewMethodChange } = await import("@/lib/methodChange/request");
  return previewMethodChange(submissionId, { method: "AMPHORA", pickupDate: weekdayIn(6) }, { readAmphora }) as Promise<any>;
}

/** The POST as the gateway sends it: `expected` = what the preview showed. */
async function request(submissionId: string, p: any) {
  const { requestMethodChange } = await import("@/lib/methodChange/request");
  const { afterDecision } = await import("@/lib/methodChange/afterCommit");
  return requestMethodChange(
    vid,
    {
      changeId: CHANGE,
      submissionId,
      requestedBy: `gateway:${CHANGE}`,
      request: {
        method: "AMPHORA",
        pickupDate: weekdayIn(6),
        reason: "r",
        expectedState: { method: "SELF", state: "accepted" },
        expected: { agreementVersion: p.agreementVersion, oldChargedFeeCents: p.oldChargedFeeCents, newChargedFeeCents: p.newChargedFeeCents, settlement: p.settlement, amountCents: p.amountCents },
      },
    },
    // Production's after-commit work: a pay link would call Stripe here.
    { readAmphora, after: afterDecision }
  ) as Promise<any>;
}

/** A paid exchange (Stripe charged 3000 for a 3000 shortfall) whose return leg is `leg`. */
async function paidExchange(leg: number) {
  const ids = await changeableSelf(q, ORDER, { paid: true });
  await q(`UPDATE return_submissions SET return_leg_cents = $2 WHERE id = $1`, [ids.submissionId, leg]);
  return ids;
}

describe("W-10: a top-up under Stripe's minimum is waived", () => {
  it("a 30-cent rise on a paid exchange: waived 30, committed with no pay link and no Stripe call; the Stripe charge stays 3000", async () => {
    const { submissionId } = await paidExchange(30);
    const p = await preview(submissionId);
    expect(p).toMatchObject({ eligible: true, settlement: "waived", amountCents: 30, oldChargedFeeCents: 0, newChargedFeeCents: 30 });

    const out = await request(submissionId, p);
    expect(out.change).toMatchObject({ state: "committed", settlement: "waived", amountCents: 30, payUrl: null });
    expect(stripe.calls).toBe(0);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE method_change_id = $1 AND command_key LIKE 'pay-link:%'`, [CHANGE])).toEqual([{ n: 0 }]);
    expect(await q(`SELECT stripe_charge_cents, waived_cents, charged_fee_cents, owed_cents, admission_seq FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([
      { stripe_charge_cents: 3000, waived_cents: 30, charged_fee_cents: 30, owed_cents: 0, admission_seq: 1 },
    ]);
    // The replacement stays funded by what the customer actually paid.
    expect(await q(`SELECT sum(stripe_funded_cents)::int AS funded, sum(pay_cents)::int AS pay FROM submission_lines WHERE submission_id = $1`, [submissionId])).toEqual([
      { funded: 3000, pay: 0 },
    ]);
    const { readCommand } = await import("@/lib/methodChange/command");
    expect(await readCommand(CHANGE)).toMatchObject({ settlement: "waived", amountCents: 30 });
  });

  it("admission after the change plans from the NEW agreement: the sequence moved, the lines carry the rewritten money", async () => {
    const { submissionId } = await paidExchange(30);
    // The Shopify return the warehouse receipt admits against (registered at submit in production).
    await q(`UPDATE submission_lines SET return_line_item_id = 'gid://shopify/ReturnLineItem/1', fulfillment_line_item_id = 'gid://shopify/FulfillmentLineItem/1' WHERE submission_id = $1`, [submissionId]);
    const { loadSubmission } = await import("@/lib/settlement/ledger");
    const before = (await loadSubmission(submissionId))!;
    await request(submissionId, await preview(submissionId));

    // A worker that loaded before the change holds a stale sequence: insertAdmission's CAS refuses it.
    const fresh = (await loadSubmission(submissionId))!;
    expect(fresh.submission.admissionSeq).toBe(before.submission.admissionSeq + 1);
    expect(fresh.lines.map((l) => [l.payCents, l.stripeFundedCents])).toEqual([[0, 3000]]);

    const plan = planFor(
      { id: submissionId, orderId: ORDER, lines: fresh.lines, tender: fresh.submission.tender as any, residualCents: fresh.submission.residualCents },
      { returns: new Map([[RETURN, returnFacts(fresh.lines, { orderGid: `gid://shopify/Order/${ORDER}` })]]) }
    );
    // pay_cents 0: nothing refunded; the replacement is funded by the 3000 the customer paid, not 3030.
    expect(plan.ops.map((o) => o.kind)).toEqual(["process_goods", "exchange_order"]);
    const exchange = plan.ops.find((o) => o.kind === "exchange_order")!.request as any;
    expect(exchange.check.lines.map((l: any) => l.stripeFundedCents)).toEqual([3000]);
  });

  it("a refund owed 480 with a 500 return leg: the 20-cent shortfall is waived (waived 20), owed nothing", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    await q(`UPDATE submission_lines SET returned_cents = 240, carried_cents = 240 WHERE submission_id = $1`, [submissionId]);
    const p = await preview(submissionId);
    expect(p).toMatchObject({ eligible: true, settlement: "waived", amountCents: 20, newChargedFeeCents: 500 });
    const out = await request(submissionId, p);
    expect(out.change).toMatchObject({ state: "committed", settlement: "waived", amountCents: 20 });
    expect(stripe.calls).toBe(0);
    expect(await q(`SELECT stripe_charge_cents, waived_cents, owed_cents, net_cents FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([
      { stripe_charge_cents: 0, waived_cents: 20, owed_cents: 0, net_cents: -20 },
    ]);
    expect(await q(`SELECT sum(pay_cents)::int AS pay FROM submission_lines WHERE submission_id = $1`, [submissionId])).toEqual([{ pay: 0 }]);
  });
});

describe("W-10: at or above the minimum it is a pay link; nothing waived is a deduction", () => {
  it("a 50-cent rise (exactly the minimum) is a pay link for 50", async () => {
    const { submissionId } = await paidExchange(50);
    expect(await preview(submissionId)).toMatchObject({ settlement: "pay-link", amountCents: 50 });
  });

  it("a 49-cent rise is waived 49", async () => {
    const { submissionId } = await paidExchange(49);
    expect(await preview(submissionId)).toMatchObject({ settlement: "waived", amountCents: 49 });
  });

  it("a 500 rise is a pay link for 500; a refund owing more than the leg is a deduction", async () => {
    const paid = await paidExchange(500);
    expect(await preview(paid.submissionId)).toMatchObject({ settlement: "pay-link", amountCents: 500 });
    await env.reset();
    const free = await changeableSelf(q, ORDER);
    expect(await preview(free.submissionId)).toMatchObject({ settlement: "deduct", amountCents: 0 });
  });

  it("the 0025 CHECK: a deduction takes nothing; a waiver and a pay link name their amount", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const insert = (settlement: string, amount: number) =>
      env.pg
        .query(
          `INSERT INTO method_changes (id, submission_id, order_id, from_method, to_method, request, requested_by, requested_date, state, refusal, settlement, amount_cents)
           VALUES (gen_random_uuid(), $1, $2, 'SELF', 'AMPHORA', '{}'::jsonb, 'x', current_date, 'refused', 'pickup-weekend', $3, $4)`,
          [submissionId, ORDER, settlement, amount]
        )
        .then(() => "ok", (e: any) => e.constraint ?? e.message);
    expect(await insert("waived", 0)).toBe("method_changes_money_check");
    expect(await insert("deduct", 5)).toBe("method_changes_money_check");
    expect(await insert("waived", 20)).toBe("ok");
    expect(await insert("other", 20)).toMatch(/settlement_check/);
  });
});
