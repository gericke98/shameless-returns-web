import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";
import { vid } from "./support/verified";

// Change-method B2 — the pay link and its ONE payment application (R2-3,
// R3-1, R3-2, R3-6, R3-8 items 4/5). Real SQL in PGlite; Stripe faked with
// its idempotency semantics; the refund sender faked at the ledger's seam.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const started = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/lifecycle/run", () => ({ startEffectDispatch: async (_job: string, id: string) => (started.push(id), { runId: "r" }) }));
const stripe = vi.hoisted(() => ({
  created: [] as Array<{ args: any; key?: string }>,
  sessions: new Map<string, any>(),
}));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        create: async (args: any, options?: { idempotencyKey?: string }) => {
          stripe.created.push({ args, key: options?.idempotencyKey });
          const id = `cs_${options?.idempotencyKey}`;
          const session = stripe.sessions.get(id) ?? { id, url: `https://pay/${id}`, expires_at: args.expires_at, status: "open", amount_total: args.line_items[0].price_data.unit_amount, currency: "eur", payment_status: "unpaid", metadata: args.metadata };
          stripe.sessions.set(id, session);
          return session;
        },
        retrieve: async (id: string) => stripe.sessions.get(id),
      },
    },
  }),
}));
const refunds = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/server/refundPayment", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  sendPaymentRefund: async (payment: any) => (refunds.push(payment.paymentId ?? payment.id), { kind: "confirmed", externalId: "re_1", evidence: {} }),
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
const ORDER = "600";
const CHANGE = "eeeeeeee-0000-4000-8000-000000000001";

beforeAll(async () => {
  process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  started.length = 0;
  stripe.created.length = 0;
  stripe.sessions.clear();
  refunds.length = 0;
});

/** The request for a 500 pay link on `submissionId`. */
async function requestPayLink(submissionId: string) {
  const { requestMethodChange } = await import("@/lib/methodChange/request");
  return requestMethodChange(
    vid,
    {
      changeId: CHANGE,
      submissionId,
      requestedBy: "gateway:a1",
      request: {
        method: "AMPHORA",
        pickupDate: PICKUP,
        reason: "no drop-off point",
        expectedState: { method: "SELF", state: "accepted" },
        expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "pay-link", amountCents: 500 },
      },
    },
    { readAmphora: async () => [pendingRecord(ORDER)] }
  );
}
const PICKUP = weekdayIn(6);

/** A paid exchange asks for a collection: a 500 pay link, attached. */
async function payLinkChange() {
  const ids = await changeableSelf(q, ORDER, { paid: true });
  const out: any = await requestPayLink(ids.submissionId);
  return { ...ids, out };
}

const paid = (over: Record<string, unknown> = {}) => {
  const session = stripe.sessions.get(`cs_method-change:${CHANGE}`);
  return { ...session, status: "complete", payment_status: "paid", payment_intent: "pi_topup", ...over };
};

async function apply(session: any) {
  const { applyMethodChangePayment } = await import("@/lib/methodChange/payment");
  return applyMethodChangePayment(vid(ORDER), CHANGE, session);
}

describe("the pay link (R2-3, R3-8 items 4/5)", () => {
  it("is created under method-change:<id>, names the change (never a submission), attached by CAS, and its email started", async () => {
    const { out } = await payLinkChange();
    expect(out.change).toMatchObject({ state: "awaiting_payment", payUrl: `https://pay/cs_method-change:${CHANGE}` });
    expect(out.change.payExpiresAt).not.toBeNull();
    expect(stripe.created).toHaveLength(1);
    expect(stripe.created[0].key).toBe(`method-change:${CHANGE}`);
    expect(stripe.created[0].args.metadata).toEqual({ id: ORDER, method_change_id: CHANGE });
    expect(stripe.created[0].args.line_items[0].price_data.unit_amount).toBe(500);
    const [email] = await q(`SELECT id FROM shipment_effects WHERE method_change_id = $1 AND command_key = $2`, [CHANGE, `pay-link:${CHANGE}`]);
    expect(started).toEqual([email.id]);
  });

  it("a replay re-attaches nothing and creates no second session", async () => {
    const { submissionId } = await payLinkChange();
    const again: any = await requestPayLink(submissionId);
    expect(again).toMatchObject({ kind: "answered", replayed: true, change: { state: "awaiting_payment" } });
    expect(stripe.created).toHaveLength(1);
    expect(await q(`SELECT count(*)::int AS n FROM method_changes`)).toEqual([{ n: 1 }]);
  });
});

describe("applyMethodChangePayment — the first application decides (R3-6)", () => {
  it("binds the payment (R3-1) and commits C4: the agreement takes the 500, the lane switches", async () => {
    const { submissionId, shipmentId } = await payLinkChange();
    expect(await apply(paid())).toMatchObject({ kind: "applied", disposition: "committed" });
    const [c] = await q(`SELECT state, payment_id, committed_at IS NOT NULL AS committed FROM method_changes WHERE id = $1`, [CHANGE]);
    expect(c).toMatchObject({ state: "committed", committed: true });
    expect(await q(`SELECT role, method_change_id FROM submission_payments WHERE payment_id = $1`, [c.payment_id])).toEqual([
      { role: "method_change", method_change_id: CHANGE },
    ]);
    expect(await q(`SELECT stripe_payment_intent, provenance FROM order_payments WHERE id = $1`, [c.payment_id])).toEqual([
      { stripe_payment_intent: "pi_topup", provenance: "portal_checkout" },
    ]);
    expect(await q(`SELECT return_method, holder, stripe_charge_cents, charged_fee_cents, admission_seq FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([
      { return_method: "AMPHORA", holder: "method_change", stripe_charge_cents: 3500, charged_fee_cents: 500, admission_seq: 1 },
    ]);
    expect(await q(`SELECT method FROM return_shipments WHERE id = $1`, [shipmentId])).toEqual([{ method: "AMPHORA" }]);
    expect(await q(`SELECT count(*)::int AS n FROM lifecycle_wakes WHERE method_change_id = $1`, [CHANGE])).toEqual([{ n: 1 }]);
    // B2 §5: a paid link's unsent email is moot — superseded by the commit.
    expect(await q(`SELECT state FROM shipment_effects WHERE command_key = $1`, [`pay-link:${CHANGE}`])).toEqual([{ state: "superseded" }]);
    const [approve] = await q(`SELECT id FROM shipment_effects WHERE method_change_id = $1 AND kind = 'amphora_approve'`, [CHANGE]);
    expect(started).toContain(approve.id);
  });

  it("a redelivery answers the stored disposition: no second payment, no re-check, no refund", async () => {
    await payLinkChange();
    await apply(paid());
    // Even with the return now ineligible, a second delivery decides nothing.
    await q(`UPDATE return_submissions SET holder = NULL, holder_method_change = NULL, holder_since = NULL`);
    expect(await apply(paid())).toEqual({ kind: "duplicate", changeId: CHANGE, state: "committed" });
    expect(await q(`SELECT count(*)::int AS n FROM order_payments WHERE stripe_payment_intent = 'pi_topup'`)).toEqual([{ n: 1 }]);
    expect(await q(`SELECT count(*)::int AS n FROM payment_refunds`)).toEqual([{ n: 0 }]);
  });

  it("paid, then the parcel got a collection request: refused_after_payment collection-already-requested, refunded; no second request (cm-plan N1 R2-2, at commit)", async () => {
    const { registrationId, shipmentId } = await payLinkChange();
    await q(
      `INSERT INTO collection_requests (id, registration_id, order_id, owner, amphora_return_id, amphora_order_id, members)
       VALUES (gen_random_uuid(), $1, $2, 'normal', 'RET 1', 'SHP 1', ARRAY[$3::uuid])`,
      [registrationId, ORDER, shipmentId]
    );
    expect(await apply(paid())).toMatchObject({ kind: "applied", disposition: "refused_after_payment" });
    expect(await q(`SELECT state, refusal FROM method_changes WHERE id = $1`, [CHANGE])).toEqual([
      { state: "refused_after_payment", refusal: "collection-already-requested" },
    ]);
    expect(await q(`SELECT owner FROM collection_requests`)).toEqual([{ owner: "normal" }]);
    expect(refunds).toHaveLength(1);
  });

  it("paid, then ineligible: the payment is bound AND its refund owed, one alert; nothing changed (R2-3, R3-2)", async () => {
    const { submissionId, shipmentId } = await payLinkChange();
    await q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state) VALUES ($1, 'NX1', 'NACEX', 'u', 'submitted')`, [shipmentId]);
    const out: any = await apply(paid());
    expect(out).toMatchObject({ kind: "applied", disposition: "refused_after_payment" });
    expect(await q(`SELECT state, refusal FROM method_changes WHERE id = $1`, [CHANGE])).toEqual([{ state: "refused_after_payment", refusal: "parcel-moving" }]);
    expect(await q(`SELECT role FROM submission_payments WHERE payment_id = $1`, [out.paymentId])).toEqual([{ role: "method_change" }]);
    expect(await q(`SELECT reason, state FROM payment_refunds WHERE payment_id = $1`, [out.paymentId])).toEqual([
      { reason: `method-change:${CHANGE}`, state: "confirmed" },
    ]);
    expect(refunds).toHaveLength(1);
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([{ dedupe_key: `method-change-refunded:${CHANGE}` }]);
    expect(await q(`SELECT return_method, holder, admission_seq FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([
      { return_method: "SELF", holder: null, admission_seq: 0 },
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM lifecycle_wakes`)).toEqual([{ n: 0 }]);
    // And a redelivery refunds nothing more.
    expect(await apply(paid())).toMatchObject({ kind: "duplicate", state: "refused_after_payment" });
    expect(refunds).toHaveLength(1);
  });

  it("a session that is not the change's, unpaid, or for another amount applies nothing", async () => {
    await payLinkChange();
    expect(await apply(paid({ id: "cs_other" }))).toMatchObject({ kind: "not-applicable" });
    expect(await apply(paid({ payment_status: "unpaid" }))).toMatchObject({ kind: "not-applicable" });
    expect(await apply(paid({ amount_total: 499 }))).toMatchObject({ kind: "not-applicable" });
    expect(await apply(paid({ currency: "usd" }))).toMatchObject({ kind: "not-applicable" });
    expect(await q(`SELECT state, payment_id FROM method_changes`)).toEqual([{ state: "awaiting_payment", payment_id: null }]);
    expect(await q(`SELECT count(*)::int AS n FROM order_payments WHERE stripe_payment_intent = 'pi_topup'`)).toEqual([{ n: 0 }]);
  });

  it("another order's credential applies nothing", async () => {
    await payLinkChange();
    const { applyMethodChangePayment } = await import("@/lib/methodChange/payment");
    expect(await applyMethodChangePayment(vid("999"), CHANGE, paid() as any)).toMatchObject({ kind: "not-applicable" });
  });
});

describe("the reconcile (amphora-sync) reads Stripe; age decides nothing", () => {
  const reconcile = async () => {
    const { reconcilePayLinks } = await import("@/lib/methodChange/payment");
    return reconcilePayLinks(vid, { deadline: Date.now() + 10_000 });
  };

  it("a paid session whose webhook never came is applied through the same function", async () => {
    await payLinkChange();
    stripe.sessions.set(`cs_method-change:${CHANGE}`, paid());
    expect(await reconcile()).toMatchObject({ applied: [CHANGE], failed: [] });
    expect(await q(`SELECT state FROM method_changes`)).toEqual([{ state: "committed" }]);
  });

  it("an open session is left alone", async () => {
    await payLinkChange();
    expect(await reconcile()).toMatchObject({ open: [CHANGE] });
    expect(await q(`SELECT state FROM method_changes`)).toEqual([{ state: "awaiting_payment" }]);
  });

  it("an expired session expires the change once: nothing changed, its unsent email superseded, one alert", async () => {
    const { submissionId } = await payLinkChange();
    stripe.sessions.set(`cs_method-change:${CHANGE}`, { ...paid(), status: "expired", payment_status: "unpaid" });
    expect(await reconcile()).toMatchObject({ expired: [CHANGE] });
    expect(await reconcile()).toMatchObject({ expired: [] });
    const [c] = await q(`SELECT state FROM method_changes`);
    expect(c.state).toBe("expired");
    expect(await q(`SELECT state FROM shipment_effects WHERE command_key = $1`, [`pay-link:${CHANGE}`])).toEqual([{ state: "superseded" }]);
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([{ dedupe_key: `method-change-expired:${CHANGE}` }]);
    expect(await q(`SELECT return_method FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ return_method: "SELF" }]);
  });

  it("a change whose session never attached is attached (same idempotency key)", async () => {
    await payLinkChange();
    await q(`UPDATE method_changes SET stripe_session_id = NULL, pay_url = NULL, session_expires_at = NULL`);
    expect(await reconcile()).toMatchObject({ attached: [CHANGE] });
    expect(await q(`SELECT stripe_session_id FROM method_changes`)).toEqual([{ stripe_session_id: `cs_method-change:${CHANGE}` }]);
  });
});

describe("the webhook's metadata", () => {
  it("names the change and no submission", async () => {
    const { parseCheckoutMetadata } = await import("@/lib/checkoutMetadata");
    expect(parseCheckoutMetadata({ id: ORDER, method_change_id: CHANGE })).toEqual({ id: ORDER, isCredit: false, submissionId: null, methodChangeId: CHANGE });
    expect(parseCheckoutMetadata({ id: ORDER, submission_id: "s" })?.methodChangeId).toBeNull();
  });
});
