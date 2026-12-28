import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { vid, vsub } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { aCommand } from "./support/submitCommand";

// Checkout saves the agreement, then binds the Stripe session to it. These run
// the REAL createStripeUrl → proposal → db/submissions chain against the REAL
// migration, mocking only Shopify, Stripe and the basket.

// FX §#1: Amphora covers every replacement here; refusals are tested in tests/submissionStockRefusal.test.ts.
vi.mock("@/lib/settlement/stockGate", () => ({ acceptCoverage: async () => ({ kind: "covered" }) }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});

const env = settlementDatabase();
const pg = env.pg;
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

const order = {
  id: "13221047697734",
  orderNumber: "#311174",
  email: "customer@example.com",
  shippingCountry: "Spain",
  shippingZip: "28013",
  locale: "es",
  products: [{ id: 1, lineItemId: "11", new_variant_id: "gid://shopify/ProductVariant/9", reason: "size", notes: null }],
};
// An upgrade: returned 40.00, replacement 60.00, so the customer owes 20.00 + fee.
const FEE_BANDS = [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }];

const sessions: any[] = [];
const byKey = new Map<string, { args: any; session: { id: string; url: string } }>();
const expired: string[] = [];
const stripeHook: { duringCreate: () => Promise<void> } = { duringCreate: async () => {} };
const shopify = { shipped: true };

vi.mock("@/lib/orderAccess", () => ({ hasOrderAccess: async () => true }));
vi.mock("@/db/queries", () => ({
  getOrderTotal: async () => ({ id: order.id, fulfillments: [] }),
  getOrderById: async () => order,
}));
vi.mock("@/lib/fulfillmentLines", () => ({
  resolveFulfillmentLineItems: async (lines: Array<{ productsorderId: number }>) =>
    new Map(
      shopify.shipped
        ? lines.map((l) => [l.productsorderId, `gid://shopify/FulfillmentLineItem/${l.productsorderId}`])
        : []
    ),
}));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        // Stripe's idempotency (24 h): the same key with the same parameters
        // returns the session the first request created; different
        // parameters under a used key are refused.
        create: async (args: any, options?: { idempotencyKey?: string }) => {
          const key = options?.idempotencyKey;
          const earlier = key ? byKey.get(key) : undefined;
          if (earlier) {
            if (JSON.stringify(earlier.args) !== JSON.stringify(args)) throw new Error("idempotency_error");
            return earlier.session;
          }
          const n = sessions.push(args);
          const session = { id: `cs_${n}`, url: `https://stripe.test/${n}` };
          if (key) byKey.set(key, { args, session });
          await stripeHook.duringCreate();
          return session;
        },
        expire: async (id: string) => {
          expired.push(id);
          return { id, status: "expired" };
        },
      },
    },
  }),
}));

/** The submit's one valuation of the order (V4), and the terms the customer was shown for it. */
async function checkout() {
  const { createStripeUrl } = await import("@/lib/server/payments");
  const { sameZone } = await import("@/lib/fees");
  const { pricedBasket, shownFor, valued } = await import("./support/proposal");
  const loaded = pricedBasket([valued(1, 4000, 6000)], { legs: sameZone(FEE_BANDS), order });
  return createStripeUrl(vid(order.id), loaded, false, "CORREOS", shownFor(loaded, false, "CORREOS"), aCommand());
}

beforeAll(() => env.ready);

beforeEach(async () => {
  await env.reset();
  sessions.length = 0;
  byKey.clear();
  expired.length = 0;
  stripeHook.duringCreate = async () => {};
  shopify.shipped = true;
  process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
});

describe("createStripeUrl binds the session to the agreement it saved", () => {
  it("charges the agreed amount, names the submission, and records the session on it", async () => {
    const result = await checkout();

    const [row] = (await pg.query<any>("SELECT * FROM return_submissions")).rows;
    expect(result).toMatchObject({ ok: true, submission: { id: row.id } });
    expect(sessions[0].client_reference_id).toBe(row.id);
    expect(sessions[0].metadata.submission_id).toBe(row.id);
    expect(row.stripe_session_id).toBe("cs_1");
    expect(row.stripe_charge_cents).toBe(2850);
    const charged = sessions[0].line_items.reduce(
      (sum: number, li: any) => sum + li.price_data.unit_amount * li.quantity,
      0
    );
    expect(charged).toBe(row.stripe_charge_cents);
    const [line] = (await pg.query<any>("SELECT * FROM submission_lines")).rows;
    expect(line.fulfillment_line_item_id).toBe("gid://shopify/FulfillmentLineItem/1");
  });

  it("refuses to hand out a checkout whose submission was replaced while it was being created", async () => {
    // A second tab submits while Stripe is creating this tab's session. This
    // session's submission is now superseded: paying it could only ever raise
    // "PAID, NOT CONFIRMED", so the customer must not be sent to it.
    stripeHook.duringCreate = async () => {
      stripeHook.duringCreate = async () => {};
      await checkout();
    };

    // A value now (F1): the customer is told a submission is in progress.
    expect(await checkout()).toEqual({ ok: false, reason: "submission-in-progress" });

    const rows = (await pg.query<any>(
      "SELECT state, stripe_session_id FROM return_submissions ORDER BY created_at"
    )).rows;
    expect(rows.map((r: any) => r.state).sort()).toEqual(["awaiting_payment", "superseded"]);
    // Only the surviving submission carries a session.
    expect(rows.find((r: any) => r.state === "superseded").stripe_session_id).toBeNull();
    // T9.2 (d): the session that failed to attach is expired, so it can never
    // be paid — its URL was never handed out. The surviving one is untouched.
    expect(expired).toEqual(["cs_1"]);
  });

  it("agrees nothing and charges nothing for a line Shopify never shipped", async () => {
    // No fulfillment line item means no Shopify return can name it. Agreeing
    // terms for it would take money for a return that cannot be made.
    shopify.shipped = false;

    await expect(checkout()).rejects.toThrow(/no fulfillment line item/);

    expect(sessions).toHaveLength(0);
    expect((await pg.query<any>("SELECT count(*)::int AS n FROM return_submissions")).rows[0].n).toBe(0);
  });
});

describe("F4-2 R5/Q2: one Checkout session per submission, built from what was stored", () => {
  const submission = async () => (await pg.query<any>("SELECT * FROM return_submissions")).rows[0];

  it("creates with idempotencyKey checkout:<id>, the stored expiry and /success?submission=<id>; stores the URL", async () => {
    const result = await checkout();
    const row = await submission();
    expect(result).toMatchObject({ ok: true, url: "https://stripe.test/1" });
    expect([...byKey.keys()]).toEqual([`checkout:${row.id}`]);
    const expires = new Date(row.stripe_session_expires_at).getTime();
    expect(expires - new Date(row.created_at).getTime()).toBe(23 * 3600_000);
    expect(sessions[0].expires_at).toBe(Math.floor(expires / 1000));
    expect(sessions[0].success_url).toBe(`https://returns.test/success?submission=${row.id}`);
    expect(row).toMatchObject({ stripe_session_id: "cs_1", stripe_session_url: "https://stripe.test/1" });
  });

  it("a create that died before it attached is resumed under the same key: the same session, attached once", async () => {
    stripeHook.duringCreate = async () => {
      throw new Error("process died after Stripe answered");
    };
    await expect(checkout()).rejects.toThrow(/process died/);
    stripeHook.duringCreate = async () => {};
    const row = await submission();
    expect(row.stripe_session_id).toBeNull();

    const { checkoutFor } = await import("@/lib/server/payments");
    expect(await checkoutFor(vid(order.id), vsub(order.id, row.id))).toMatchObject({ ok: true, url: "https://stripe.test/1" });
    // ...and again: the attached session is the one Stripe returns (idempotent attach).
    expect(await checkoutFor(vid(order.id), vsub(order.id, row.id))).toMatchObject({ ok: true, url: "https://stripe.test/1" });
    expect(sessions).toHaveLength(1);
    expect(expired).toEqual([]);
    expect(await submission()).toMatchObject({ stripe_session_id: "cs_1" });
  });

  it("another session already attached: only the session THIS call received is expired, never the attached one", async () => {
    stripeHook.duringCreate = async () => {
      // A session we do not know of got attached while this one was created.
      await pg.query(`UPDATE return_submissions SET stripe_session_id = 'cs_other', stripe_session_url = 'u'`);
    };
    expect(await checkout()).toEqual({ ok: false, reason: "submission-in-progress" });
    expect(expired).toEqual(["cs_1"]);
    expect(await submission()).toMatchObject({ stripe_session_id: "cs_other", state: "awaiting_payment" });
  });

  it("the attached session comes back for a submission no longer awaiting: nothing is expired", async () => {
    await checkout();
    const row = await submission();
    await pg.query(`UPDATE return_submissions SET state = 'abandoned' WHERE id = $1`, [row.id]);
    const { checkoutFor } = await import("@/lib/server/payments");
    expect(await checkoutFor(vid(order.id), vsub(order.id, row.id))).toEqual({ ok: false, reason: "submission-in-progress" });
    // Stripe returned the session already attached (same key): it is never expired by this call.
    expect(sessions).toHaveLength(1);
    expect(expired).toEqual([]);
  });
});
