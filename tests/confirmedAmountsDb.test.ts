// Rev 3 R6, rev 3.1 #2: a confirmed line shows what was PERSISTED for it,
// never a live revaluation. Joined by order, submission, productsorder id and
// the row's CURRENT Shopify return line item, so a row cancelled and
// confirmed again shows its current return's submission. Only a portal
// agreement shows amounts. "Settled by operator" needs evidence a person
// settled it: Santi's explicit approval of the line, or a reconciliation
// record. Settlement's automatic legacy calculation is neither: unavailable.
//
// PGlite with the real settlement migrations.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";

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

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;

async function row(id: number, returnLine: string | null, confirmed = true, orderId = "100") {
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
       quantity, changed, action, confirmed, return_id, return_line_item_id)
     VALUES ($1, $2, $3, '1', 't', 'M', '11', '50.00', 1, false, 'CAMBIO', $4, 'gid://shopify/Return/9', $5)`,
    [id, orderId, String(700 + id), confirmed, returnLine]
  );
}

/** A submission whose one line covers `productsorderId` on `returnLine`, at 5000 returned / `replacement`. */
async function submission(
  productsorderId: number,
  returnLine: string | null,
  opts: { state: string; provenance?: string; replacement?: number; orderId?: string }
) {
  const replacement = opts.replacement ?? 4000;
  const net = 5000 - replacement - 500;
  const [s] = await q(
    `INSERT INTO return_submissions (email_locale, email_locale_basis, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
       charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
       owed_cents, residual_cents, provenance, accepted_at)
     VALUES ('es', 'request', $1, $2, 'refund', 'CORREOS', 500, 0, 500, 5000, $3, $4, 0, 0, $4, 0, $5,
             CASE WHEN $2 = 'accepted' THEN now() END)
     RETURNING id`,
    [opts.orderId ?? "100", opts.state, replacement, net, opts.provenance ?? "agreed"]
  );
  await q(
    `INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
       new_variant_id, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, return_line_item_id, carried_cents)
     VALUES ($1, $7, $2, $3, 1, 'CAMBIO', 'gid://shopify/ProductVariant/42', 5000, $4, $5, 0, $6, 5000)`,
    [s.id, productsorderId, String(700 + productsorderId), replacement, net, returnLine, opts.state]
  );
  return s.id as string;
}

const RL = (n: number) => `gid://shopify/ReturnLineItem/${n}`;

beforeAll(async () => {
  await env.ready;
});

beforeEach(async () => {
  await env.reset();
});

async function read(orderId = "100") {
  const { readConfirmedAmounts } = await import("@/lib/server/confirmedAmounts");
  return readConfirmedAmounts(orderId);
}

describe("readConfirmedAmounts", () => {
  it("a portal-accepted agreement shows its persisted amounts", async () => {
    await row(1, RL(1));
    await submission(1, RL(1), { state: "accepted", replacement: 2660 });
    expect(await read()).toEqual({ 1: { kind: "agreed", returnedCents: 5000, replacementCents: 2660 } });
  });

  it("an automatic legacy admission is no operator's decision and no quote: unavailable", async () => {
    await row(1, RL(1));
    await submission(1, RL(1), { state: "accepted", provenance: "legacy" });
    expect(await read()).toEqual({ 1: { kind: "unavailable" } });
  });

  it("a legacy submission whose line Santi explicitly approved is settled by an operator", async () => {
    await row(1, RL(1));
    const id = await submission(1, RL(1), { state: "accepted", provenance: "legacy" });
    await q(
      `INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
       VALUES (1, $1, 'unpaid', 500, 500, 'santi')`,
      [id]
    );
    expect(await read()).toEqual({ 1: { kind: "operator-settled" } });
  });

  it("an approval of ANOTHER line in the same submission does not make this one operator-settled", async () => {
    await row(1, RL(1));
    await row(2, RL(2));
    const id = await submission(1, RL(1), { state: "accepted", provenance: "legacy" });
    await q(
      `INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
         new_variant_id, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, return_line_item_id, carried_cents)
       VALUES ($1, 'accepted', 2, '702', 1, 'CAMBIO', 'gid://shopify/ProductVariant/42', 5000, 4000, 500, 0, $2, 5000)`,
      [id, RL(2)]
    );
    await q(
      `INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
       VALUES (2, $1, 'unpaid', 500, 500, 'santi')`,
      [id]
    );
    expect(await read()).toEqual({ 1: { kind: "unavailable" }, 2: { kind: "operator-settled" } });
  });

  it("a reconciliation record is settled by an operator too", async () => {
    await row(1, RL(1));
    await submission(1, RL(1), { state: "reconciled", provenance: "legacy" });
    expect(await read()).toEqual({ 1: { kind: "operator-settled" } });
  });

  it("a confirmed legacy row with no submission has no entry: the card says the amount is unavailable", async () => {
    await row(1, RL(1));
    const amounts = await read();
    expect(amounts).toEqual({});
    const { confirmedAmountOf } = await import("@/lib/confirmedAmounts");
    expect(confirmedAmountOf(amounts, 1)).toEqual({ kind: "unavailable" });
  });

  it("a row reused after a cancellation shows its CURRENT return's agreement, never the cancelled one's", async () => {
    await row(1, RL(2)); // confirmed again, on a new Shopify return line
    await submission(1, RL(1), { state: "cancelled", replacement: 1000 });
    await submission(1, RL(2), { state: "accepted", replacement: 3000 });
    expect(await read()).toEqual({ 1: { kind: "agreed", returnedCents: 5000, replacementCents: 3000 } });
  });

  it("a cancelled agreement whose row was confirmed again with no new submission shows nothing stale", async () => {
    await row(1, RL(2));
    await submission(1, RL(1), { state: "accepted", replacement: 1000 }); // still names the OLD return line
    expect(await read()).toEqual({});
  });

  it("only submissions that stand: awaiting, superseded and abandoned ones are not amounts on record", async () => {
    await row(1, RL(1));
    await submission(1, RL(1), { state: "superseded" });
    await submission(1, RL(1), { state: "abandoned" });
    expect(await read()).toEqual({});
  });

  it("an unconfirmed row, or another order's submission, is never read", async () => {
    await row(1, RL(1), false);
    await submission(1, RL(1), { state: "accepted" });
    await row(2, RL(2), true, "200");
    await submission(2, RL(2), { state: "accepted", orderId: "999" });
    expect(await read()).toEqual({});
    expect(await read("200")).toEqual({});
  });

  it("two agreed owners of one row cannot be stored (one holder, drizzle/0017); were they read, no amount is chosen", async () => {
    await row(1, RL(1));
    await submission(1, RL(1), { state: "accepted", replacement: 1000 });
    await expect(submission(1, RL(1), { state: "accepted", replacement: 3000 })).rejects.toThrow(/submission_lines_one_holder/);
    const { confirmedAmountsOf } = await import("@/lib/confirmedAmounts");
    const owner = (submissionId: string, replacementCents: number) => ({
      productsorderId: 1, submissionId, state: "accepted", provenance: "agreed", returnedCents: 5000, replacementCents,
      approved: false, termsApproved: false, settled: false,
    });
    expect(confirmedAmountsOf([owner("a", 1000), owner("b", 3000)])).toEqual({ 1: { kind: "ambiguous" } });
  });

  it("a portal agreement and a reconciliation record disagree: ambiguous, never ranked", async () => {
    await row(1, RL(1));
    await submission(1, RL(1), { state: "accepted", replacement: 2660 });
    await submission(1, RL(1), { state: "reconciled", provenance: "legacy" });
    expect(await read()).toEqual({ 1: { kind: "ambiguous" } });
  });

  it("an approved owner and a reconciliation record agree (the swap over a done exchange): operator-settled", async () => {
    await row(1, RL(1));
    const id = await submission(1, RL(1), { state: "accepted", provenance: "legacy" });
    await q(
      `INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
       VALUES (1, $1, 'swap', 500, 500, 'santi')`,
      [id]
    );
    await submission(1, RL(1), { state: "reconciled", provenance: "legacy" });
    expect(await read()).toEqual({ 1: { kind: "operator-settled" } });
  });
});
