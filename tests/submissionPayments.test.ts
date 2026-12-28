import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedOrder, propose } from "./support/lifecycleFixture";
import { sys, vid, vsub } from "./support/verified";

// Change-method B1, R3-1 (plan rev 3): `submission_payments` is the
// authoritative record of every payment that funds a submission.
//   - drizzle/0023 backfills one `original` row per bound `payment_id`;
//   - EVERY binder writes it in the statement that binds (the paid acceptance,
//     the cutover's legacy binding);
//   - both shared-payment checks and both cancellation planners read it;
//   - cutover postcondition (k): no `payment_id` without its `original` row.
// A submission accepted AFTER the migration, topped up, then cancelled has
// BOTH payments refunded, once each. Until B2 exists the top-up is a test-only
// direct write of the `method_change` row (B2's payment application writes it).
// Real SQL in PGlite.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/lifecycle/run", () => ({ startEffectDispatch: async () => ({ runId: "r" }) }));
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
const ORDER = "700";
const CHANGE = "cccccccc-0000-4000-8000-000000000001";

beforeAll(() => env.ready);
beforeEach(() => env.reset());

/** A paid submission accepted by the REAL paid-acceptance statement, then accepted by Shopify and confirmed. */
async function acceptedPaid() {
  const { attachStripeSession, acceptPaidSubmission } = await import("@/lib/server/submissionScope");
  await seedOrder(async (t, p) => q(t, p), ORDER);
  const sub = await propose(ORDER, "AMPHORA", true);
  await attachStripeSession(sub, "cs_1", "https://pay");
  const [{ stripe_charge_cents }] = await q(`SELECT stripe_charge_cents FROM return_submissions WHERE id = $1`, [sub.id]);
  const out = await acceptPaidSubmission(sub, {
    sessionId: "cs_1",
    amountTotal: stripe_charge_cents,
    currency: "eur",
    paymentStatus: "paid",
    paymentIntent: "pi_original",
  } as any);
  expect(out.kind).toBe("accepted");
  // Shopify confirmed it: the submission is accepted, its line on return R.
  await q(`UPDATE return_submissions SET state = 'accepted', accepted_at = now(), shopify_return_id = 'gid://shopify/Return/9' WHERE id = $1`, [sub.id]);
  await q(`UPDATE submission_lines SET submission_state = 'accepted', return_line_item_id = 'gid://shopify/ReturnLineItem/9' WHERE submission_id = $1`, [sub.id]);
  await q(`UPDATE productsorder SET confirmed = true, return_id = 'gid://shopify/Return/9', return_line_item_id = 'gid://shopify/ReturnLineItem/9'
            WHERE id = (SELECT productsorder_id FROM submission_lines WHERE submission_id = $1)`, [sub.id]);
  await q(`UPDATE registration_links SET shopify_return_id = 'gid://shopify/Return/9' WHERE submission_id = $1`, [sub.id]);
  return sub;
}

/**
 * drizzle/0025: `method_change_id` is an FK. The relation tests below need a
 * change row to name, not the change machinery (tests/methodChange*.test.ts
 * cover that), so a minimal valid row: refused, no target.
 */
async function changeRow(submissionId: string) {
  await q(
    `INSERT INTO method_changes (id, submission_id, order_id, from_method, to_method, request, requested_by, requested_date, state, refusal)
     VALUES ($1, $2, $3, 'SELF', 'AMPHORA', '{}'::jsonb, 'test', current_date + 7, 'refused', 'not-self')
     ON CONFLICT (id) DO NOTHING`,
    [CHANGE, submissionId, ORDER]
  );
}

/** TEST-ONLY top-up: B2's payment application writes exactly this (order_payments + the method_change row). */
async function topUp(submissionId: string, intent = "pi_topup") {
  await changeRow(submissionId);
  const [{ id }] = await q(
    `INSERT INTO order_payments (order_id, stripe_payment_intent, provenance, evidence)
     VALUES ($1, $2, 'portal_checkout', '{"source":"test top-up"}'::jsonb) RETURNING id`,
    [ORDER, intent]
  );
  await q(`INSERT INTO submission_payments (submission_id, payment_id, order_id, role, method_change_id)
           VALUES ($1, $2, $3, 'method_change', $4)`, [submissionId, id, ORDER, CHANGE]);
  return String(id);
}

const original = async (submissionId: string) =>
  String((await q(`SELECT payment_id FROM return_submissions WHERE id = $1`, [submissionId]))[0].payment_id);

describe("drizzle/0023: the backfill", () => {
  const before = settlementDatabase({ through: "0022" });
  beforeAll(() => before.ready);

  it("writes one original row per bound payment_id, none for a free submission, and is idempotent", async () => {
    const b = async (t: string, p: any[] = []) => (await before.pg.query<any>(t, p)).rows;
    await b(`INSERT INTO orders (id, order_number) VALUES ('1', '#1')`);
    const [{ id: pay }] = await b(`INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ('1', 'pi_1', 'portal_checkout') RETURNING id`);
    // Paid: the replacement outweighs the garments by 1000, charged; free: 1000 owed back.
    const ins = (id: string, paid: boolean) =>
      b(`INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
           charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
           owed_cents, residual_cents, accepted_at, payment_id, payment_provenance)
         VALUES ($1, '1', 'accepted', 'refund', 'AMPHORA', 0, 0, 0, $2, $3, $4, $5, 0, $6, 0, now(), $7, $8)`,
        paid ? [id, 0, 1000, -1000, 1000, 0, pay, "paid"] : [id, 1000, 0, 1000, 0, 1000, null, "free"]);
    await ins("11111111-1111-4111-8111-111111111111", true);
    await ins("22222222-2222-4222-8222-222222222222", false);
    const migration = readFileSync("drizzle/0023_submission_payments.sql", "utf8");
    await before.pg.exec(migration);
    await before.pg.exec(migration);
    expect(await b(`SELECT submission_id, payment_id, role, method_change_id FROM submission_payments`)).toEqual([
      { submission_id: "11111111-1111-4111-8111-111111111111", payment_id: pay, role: "original", method_change_id: null },
    ]);
  });

  it("refuses a second original, a method-change payment without its change, and another order's payment", async () => {
    const sub = await acceptedPaid();
    const pay = await original(sub.id);
    const [{ id: other }] = await q(`INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ($1, 'pi_x', 'portal_checkout') RETURNING id`, [ORDER]);
    await expect(q(`INSERT INTO submission_payments (submission_id, payment_id, order_id, role) VALUES ($1, $2, $3, 'original')`, [sub.id, other, ORDER])).rejects.toThrow(/submission_payments_one_original/);
    await expect(q(`INSERT INTO submission_payments (submission_id, payment_id, order_id, role) VALUES ($1, $2, $3, 'method_change')`, [sub.id, other, ORDER])).rejects.toThrow(/submission_payments_change_check/);
    await changeRow(sub.id);
    await q(`INSERT INTO orders (id, order_number) VALUES ('999', '#999')`);
    const [{ id: foreign }] = await q(`INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ('999', 'pi_f', 'portal_checkout') RETURNING id`);
    await expect(q(`INSERT INTO submission_payments (submission_id, payment_id, order_id, role, method_change_id) VALUES ($1, $2, $3, 'method_change', $4)`, [sub.id, foreign, ORDER, CHANGE])).rejects.toThrow(/submission_payments_payment_fk/);
    expect(pay).toBeTruthy();
  });
});

describe("every binder writes the relation in the statement that binds", () => {
  it("the paid acceptance: its payment is the submission's original row", async () => {
    const sub = await acceptedPaid();
    expect(await q(`SELECT payment_id, role FROM submission_payments WHERE submission_id = $1`, [sub.id])).toEqual([
      { payment_id: await original(sub.id), role: "original" },
    ]);
  });

  it("the cutover's legacy binding: the bound payment is the original row; free writes none", async () => {
    const { bindLegacyPayment } = await import("@/lib/parcels/cutover");
    const sub = await acceptedPaid();
    // A legacy submission of the same order, linked to the parcel, unbound.
    const [{ id: legacy }] = await q(
      `INSERT INTO return_submissions (email_locale, email_locale_basis, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, accepted_at, provenance)
       VALUES ('es', 'request', $1, 'accepted', 'refund', 'AMPHORA', 0, 0, 0, 1000, 0, 1000, 0, 0, 1000, 0, now(), 'legacy') RETURNING id`, [ORDER]);
    const [{ registration_id }] = await q(`SELECT registration_id FROM registration_links WHERE submission_id = $1`, [sub.id]);
    const [{ id: decision }] = await q(`INSERT INTO parcel_decisions (order_id, payload, decided_by, evidence) VALUES ($1, '{}', 'ops', '{}') RETURNING id`, [ORDER]);
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
             VALUES ($1, $2, $3, 'gid://shopify/Return/8', 'ops', $4)`, [registration_id, legacy, ORDER, decision]);
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ($1, 'stripe_payment', 'pi_legacy', '{"status":"succeeded"}')`, [ORDER]);
    expect(await bindLegacyPayment(sys, { orderId: ORDER, submissionId: legacy, payment: "pi_legacy", by: "santi", evidence: {} })).toEqual({ ok: true, text: "paid pi_legacy" });
    expect(await q(`SELECT sp.role, p.stripe_payment_intent FROM submission_payments sp JOIN order_payments p ON p.id = sp.payment_id
                     WHERE sp.submission_id = $1`, [legacy])).toEqual([{ role: "original", stripe_payment_intent: "pi_legacy" }]);
    // A re-run is a no-op (no second row).
    expect(await bindLegacyPayment(sys, { orderId: ORDER, submissionId: legacy, payment: "pi_legacy", by: "santi", evidence: {} })).toEqual({ ok: true, text: "paid pi_legacy" });
    expect(await q(`SELECT count(*)::int AS n FROM submission_payments WHERE submission_id = $1`, [legacy])).toEqual([{ n: 1 }]);
  });

  it("cutover postcondition (k): a payment_id without its original row is listed", async () => {
    const { checkPostconditions } = await import("@/lib/parcels/cutover");
    const sub = await acceptedPaid();
    expect((await checkPostconditions("payments")).k).toEqual([]);
    await q(`DELETE FROM submission_payments WHERE submission_id = $1`, [sub.id]);
    expect((await checkPostconditions("payments")).k).toEqual([expect.objectContaining({ id: sub.id })]);
  });
});

describe("accepted after the migration, topped up, then cancelled: both payments refunded once", () => {
  it("the customer's claim freezes BOTH payments under its lock", async () => {
    const sub = await acceptedPaid();
    const extra = await topUp(sub.id);
    const { claimSubmissionForCancellation } = await import("@/lib/submissionCancellation");
    const claim = await claimSubmissionForCancellation(vsub(ORDER, sub.id));
    expect(claim.ok).toBe(true);
    const payments = (claim as any).member.payments.map((p: any) => [p.id, p.paymentIntent]).sort();
    expect(payments).toEqual([[await original(sub.id), "pi_original"], [extra, "pi_topup"]].sort());
  });

  it("the registration cancel refunds each payment once, keyed by payment id, through the ledger (R3-2)", async () => {
    const sub = await acceptedPaid();
    const extra = await topUp(sub.id);
    const [{ registration_id }] = await q(`SELECT registration_id FROM return_shipments WHERE submission_id = $1`, [sub.id]);
    const refunds: string[] = [];
    const providers = {
      amphoraCancel: async () => ({ kind: "confirmed" }) as const,
      shopifyCancel: async () => ({ ok: true }),
      refundSender: async (payment: { id: string; paymentIntent: string }, key: string) => {
        refunds.push(`${key}|${payment.paymentIntent}`);
        return { kind: "confirmed", externalId: `re_${refunds.length}`, evidence: {} } as const;
      },
      finish: async (orderId: string, ids: string[], commandId: string) =>
        (await import("@/lib/parcels/providers")).registrationCancelFinisher((id) => vid(id))(orderId, ids, commandId),
    };
    const { cancelRegistration } = await import("@/lib/parcels/ops");
    expect(await cancelRegistration(sys as any, { registrationId: registration_id, by: "santi" }, providers, { write: true })).toMatch(/^cancelled parcel/);
    const first = await original(sub.id);
    expect(refunds.sort()).toEqual([`payment-refund:${first}|pi_original`, `payment-refund:${extra}|pi_topup`].sort());
    expect(await q(`SELECT payment_id, state FROM payment_refunds ORDER BY payment_id`)).toEqual(
      [{ payment_id: first, state: "confirmed" }, { payment_id: extra, state: "confirmed" }].sort((x, y) => (x.payment_id < y.payment_id ? -1 : 1))
    );
    // A second planner reaching the same payments (the customer's cancel, a re-run): no second Stripe call.
    const { requestRefunds, dispatchPaymentRefunds } = await import("@/lib/payments/refundLedger");
    await requestRefunds(sys, { orderId: ORDER, paymentIds: [first, extra], reason: `cancellation:${sub.id}`, requestedBy: "customer" });
    await dispatchPaymentRefunds(sys, [first, extra], providers.refundSender);
    expect(refunds).toHaveLength(2);
  });

  it("a payment another LIVE submission holds only through the relation is shared: needs-support, nothing taken", async () => {
    const a = await acceptedPaid();
    const extra = await topUp(a.id);
    // B (same order) is funded by A's top-up payment — a relation row only, no payment_id pointer.
    const [{ id: b }] = await q(
      `INSERT INTO return_submissions (email_locale, email_locale_basis, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, accepted_at, payment_provenance)
       VALUES ('es', 'request', $1, 'accepted', 'refund', 'AMPHORA', 0, 0, 0, 1000, 0, 1000, 0, 0, 1000, 0, now(), 'free') RETURNING id`, [ORDER]);
    await q(`INSERT INTO productsorder (id, line_item, order_id, product_id, title, variant_title, variant_id, price, quantity, changed)
             VALUES (7009, 'L9', $1, 'P9', 'X', 'S', '9', '10', 1, false)`, [ORDER]);
    await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
               returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
             VALUES ($1, 'accepted', 7009, 'L9', 1, 'DEVOLUCIÓN', 1000, 0, 1000, 0, 1000)`, [b]);
    await q(`INSERT INTO submission_payments (submission_id, payment_id, order_id, role, method_change_id)
             VALUES ($1, $2, $3, 'method_change', $4)`, [b, extra, ORDER, CHANGE]);
    const { claimSubmissionForCancellation } = await import("@/lib/submissionCancellation");
    expect(await claimSubmissionForCancellation(vsub(ORDER, a.id))).toMatchObject({ ok: false, reason: "needs-support", detail: expect.stringMatching(/shares its payment/) });
    expect(await q(`SELECT holder FROM return_submissions WHERE id = $1`, [a.id])).toEqual([{ holder: null }]);
  });
});
