// D4 = A (Santi, 15 Dec 2026; plan 2026-12-15 rev 4 W1 + rev 4.1 #1): a
// confirmed legacy row that no accepted submission owns is held
// `legacy-unapproved` at `submissionForRow` — the one boundary settleRow,
// auto-approve and cancellation all go through — whether or not today's facts
// could value it. Admission never computes its terms: no Shopify read, no fee
// table read, no write. Only approved terms (recordApprovedLegacySubmission)
// or the reconciliation's evidence give a legacy row a submission.
//
// PGlite with the real settlement migrations; every outside read is mocked at
// its module boundary and COUNTED, so "zero reads" is measured, not assumed.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { adminCtx, sys, vid } from "./support/verified";
import { fact, factsOf } from "./support/facts";
import type { VariantFacts } from "@/lib/variantFacts";
import { sql } from "drizzle-orm";
import { legacySubmissionCtes, type RecordedLegacyTerms, type ValuedLegacyTerms } from "@/lib/settlement/legacyTerms";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()
  )
);

const RETURN = "gid://shopify/Return/9";
const reads = vi.hoisted(() => ({ facts: 0, fees: 0, returns: 0, factsValue: null as unknown }));
vi.mock("@/db/queries", () => ({
  readVariantFacts: async () => {
    reads.facts += 1;
    return reads.factsValue;
  },
}));
vi.mock("@/db/fees", () => {
  const table = async () => {
    reads.fees += 1;
    return { "*": [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }] };
  };
  return { getFeeTable: table, readFeeTable: table };
});
vi.mock("@/lib/settlement/facts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settlement/facts")>()),
  readReturnFacts: async () => {
    reads.returns += 1;
    return {
      ok: true,
      value: {
        orderGid: "gid://shopify/Order/100",
        fulfillmentByReturnLine: new Map([
          ["gid://shopify/ReturnLineItem/1", "gid://shopify/FulfillmentLineItem/1"],
          ["gid://shopify/ReturnLineItem/2", "gid://shopify/FulfillmentLineItem/2"],
        ]),
      },
    };
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlerts: async () => ({ failed: 0 }), enqueueOpsAlert: async () => {} }));

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;

/** A confirmed pre-S1 row of order 100's return R9: variant 11 of product 1 (or `variant`). */
async function seedRow(id: number, variant = 11, product = 1, over: { action?: string | null; refunded?: boolean } = {}) {
  await q(
    `INSERT INTO orders (id, order_number, shipping_country, shipping_zip) VALUES ('100', '#100', 'Spain', '28013')
     ON CONFLICT DO NOTHING`
  );
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
       quantity, changed, action, confirmed, return_id, return_line_item_id, refunded, credit, transaction_id)
     VALUES ($1, '100', $2, $3, 't', 'M', $4, '50.00', 1, false, $5, true, $6, $7, $8, false, 'gid://shopify/OrderTransaction/7')`,
    [
      id,
      String(700 + id),
      String(product),
      String(variant),
      over.action === undefined ? "DEVOLUCIÓN" : over.action,
      RETURN,
      `gid://shopify/ReturnLineItem/${id}`,
      over.refunded ?? false,
    ]
  );
}

/** A standing reconciliation record (done) over `po`. */
async function reconciled(po: number) {
  const [{ id }] = await q(
    `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents,
       outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
       stripe_charge_cents, waived_cents, owed_cents, residual_cents)
     VALUES ('100', 'reconciled', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) RETURNING id`
  );
  await q(
    `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
     VALUES (gen_random_uuid(), $1, 'process_refund', $2, $3, '{"kind":"reconciliation"}'::jsonb, 'done')`,
    [id, `money:${id}:${po}`, `{${po}}`]
  );
}

/** Every table admission could write, counted. */
const written = async () => ({
  submissions: Number((await q(`SELECT count(*)::int AS n FROM return_submissions`))[0].n),
  lines: Number((await q(`SELECT count(*)::int AS n FROM submission_lines`))[0].n),
  ops: Number((await q(`SELECT count(*)::int AS n FROM settlement_operations`))[0].n),
  approvals: Number((await q(`SELECT count(*)::int AS n FROM settlement_approvals`))[0].n),
});
const outsideReads = () => ({ facts: reads.facts, fees: reads.fees, returns: reads.returns });
const NONE = { facts: 0, fees: 0, returns: 0 };

beforeAll(async () => {
  await env.ready;
});

beforeEach(async () => {
  await env.reset();
  reads.facts = 0;
  reads.fees = 0;
  reads.returns = 0;
  reads.factsValue = factsOf(fact(11, 1, { price: "60.00", grams: 400 }), fact(12, 1, { price: "60.00", grams: 400 }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("submissionForRow: D4 = A, the admission boundary refuses every legacy basket without approved terms", () => {
  it.each([
    ["a basket today's facts COULD value", () => factsOf(fact(11, 1, { price: "60.00", grams: 400 }), fact(12, 1, { price: "60.00", grams: 400 }))],
    ["a basket today's facts could NOT value (original gone)", () => factsOf() as VariantFacts],
  ])("%s → legacy-unapproved, nothing written, no Shopify or fee read", async (_label, facts) => {
    reads.factsValue = facts();
    await seedRow(1);
    await seedRow(2, 12);
    const before = await written();
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    expect(await submissionForRow(vid("100"), 1)).toEqual({ ok: false, held: "legacy-unapproved" });
    expect(await submissionForRow(vid("100"), 2)).toEqual({ ok: false, held: "legacy-unapproved" });
    expect(await written()).toEqual(before);
    expect(outsideReads()).toEqual(NONE);
  });

  it("admission's DB holds keep their order and their reasons (rev 4.1 #1)", async () => {
    await seedRow(1);
    await seedRow(2, 12, 1, { action: null });
    await seedRow(3, 11, 1, { refunded: true });
    await reconciled(3);
    await seedRow(4);
    await reconciled(4);
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    // A row of another order is not this order's, whatever it is.
    expect(await submissionForRow(vid("999"), 1)).toEqual({ ok: false, held: "no-such-line" });
    // already-refunded comes before reconciliation-*.
    expect(await submissionForRow(vid("100"), 3)).toEqual({ ok: false, held: "already-refunded" });
    expect(await submissionForRow(vid("100"), 4)).toEqual({ ok: false, held: "reconciliation-done" });
    // A row with no action is never in a basket.
    expect(await submissionForRow(vid("100"), 2)).toEqual({ ok: false, held: "not-in-basket" });
    await q(`UPDATE productsorder SET confirmed = false WHERE id = 1`);
    expect(await submissionForRow(vid("100"), 1)).toEqual({ ok: false, held: "not-confirmed" });
    expect(outsideReads()).toEqual(NONE);
  });

  it("an APPROVED legacy submission is still found: approved terms are the way in", async () => {
    await seedRow(1);
    const { recordApprovedLegacySubmission, submissionForRow } = await import("@/lib/settlement/legacy");
    const approved = await recordApprovedLegacySubmission(sys, [
      { productsorderId: 1, basis: "unpaid", amountCents: 4000, capCents: 5000, approvedBy: "santi" },
    ]);
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    reads.facts = 0;
    reads.fees = 0;
    reads.returns = 0;
    expect(await submissionForRow(vid("100"), 1)).toEqual({ ok: true, submissionId: approved.submissionId });
    expect(outsideReads()).toEqual(NONE);
  });

  it("type-level (rev 4.1 #1): no writer accepts computed terms, and each writer takes only its own basis", () => {
    const order = {} as Parameters<typeof legacySubmissionCtes>[0];
    const valued = {} as ValuedLegacyTerms;
    const recorded = {} as RecordedLegacyTerms;
    // Compiled, never run: `tsc --noEmit` fails if any of these type-checks.
    const neverRun = () => {
      // @ts-expect-error computed terms can never become an accepted submission
      legacySubmissionCtes(order, valued, "accepted", sql`true`);
      // @ts-expect-error nor a reconciled one
      legacySubmissionCtes(order, valued, "reconciled", sql`true`);
      // @ts-expect-error the reconciliation's evidence never writes an accepted (paying) submission
      legacySubmissionCtes(order, recorded, "accepted", sql`true`);
    };
    expect(typeof neverRun).toBe("function");
  });

  it("the legacy-recording path is gone: no cached reader set and no writer of computed terms is exported", async () => {
    const legacy = await import("@/lib/settlement/legacy");
    expect(legacy).not.toHaveProperty("appDeps");
    expect(legacy).not.toHaveProperty("insertAccepted");
    expect(legacy).not.toHaveProperty("recordLegacySubmissionFor");
  });
});

describe("every caller stops at the same refusal, writing nothing", () => {
  beforeEach(async () => {
    await seedRow(1);
  });

  it("settleRow (an operator's button) refuses not-settleable and settles nothing", async () => {
    const before = await written();
    const { settleRowHandler } = await import("@/lib/server/handlers/admin/settleRow");
    expect(await settleRowHandler(adminCtx("ops@example.com"), { rowId: 1 })).toEqual({
      ok: false,
      reason: "not-settleable",
    });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("held:legacy-unapproved"));
    expect(await written()).toEqual(before);
    expect(outsideReads()).toEqual(NONE);
  });

  it("cancellation refuses needs-support with the existing copy, naming the hold, and takes nothing", async () => {
    const before = await written();
    const { claimOrderForCancellation } = await import("@/lib/submissionCancellation");
    const rows = await q(`SELECT id, confirmed, refunded, return_line_item_id FROM productsorder`);
    expect(await claimOrderForCancellation(vid("100"), rows as any)).toEqual({
      ok: false,
      reason: "needs-support",
      detail: "row 1 belongs to no submission (legacy-unapproved)",
    });
    expect(await written()).toEqual(before);
    expect(outsideReads()).toEqual(NONE);
  });

  it("a mixed cancellation — one approved row, one unapproved — takes NO claim on the approved submission", async () => {
    await seedRow(2, 12);
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const approved = await recordApprovedLegacySubmission(sys, [
      { productsorderId: 1, basis: "unpaid", amountCents: 4000, capCents: 5000, approvedBy: "santi" },
    ]);
    expect(approved.ok).toBe(true);
    const { claimOrderForCancellation } = await import("@/lib/submissionCancellation");
    const rows = await q(`SELECT id, confirmed, refunded, return_line_item_id FROM productsorder ORDER BY id`);
    expect(await claimOrderForCancellation(vid("100"), rows as any)).toEqual({
      ok: false,
      reason: "needs-support",
      detail: "row 2 belongs to no submission (legacy-unapproved)",
    });
    expect(await q(`SELECT holder FROM return_submissions`)).toEqual([{ holder: null }]);
  });

  it("auto-approve calls the same boundary under its system target and gets the same hold", async () => {
    const before = await written();
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    const { systemTarget } = await import("@/lib/server/identity");
    expect(await submissionForRow(systemTarget("100", "auto-approve"), 1)).toEqual({ ok: false, held: "legacy-unapproved" });
    expect(await written()).toEqual(before);
    expect(outsideReads()).toEqual(NONE);
  });
});
