import { beforeEach, describe, expect, it, vi } from "vitest";
import { adminCtx } from "./support/verified";
import { acceptedSubmission, refundableFrom } from "./submissionFixture";

// The return fee is collected in TWO places, and self-booking has to be
// subtracted from both.
//
//   1. `createStripeUrl` — the pre-payment point. Already correct.
//   2. the Shopify return declares `returnShippingFee` (the lifecycle's
//      shopify_return effect), and settlement deducts the leg from the refund
//      or the gift card.
//
// With only (1) fixed, a self-booked pure return is advertised as free, charged
// nothing up front, and shown an undocked refund figure — and then settlement
// quietly deducts the return leg anyway. The customer pays their own postage
// AND is docked for shipping we never did, receiving less than the number they
// were shown.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
vi.mock("next/cache", () => ({
  revalidatePath: () => {},
  revalidateTag: () => {},
  unstable_cache: (fn: unknown) => fn,
}));

// ── The order row settlement reads the lane from ────────────────────────────
const ORDER: Record<string, any> = {};

// ── validateReturn scaffolding ──────────────────────────────────────────────
const session = { value: { user: { role: "admin" } } as unknown };
vi.mock("next-auth", () => ({ getServerSession: async () => session.value }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const giftCards: number[] = [];
const refunds: number[] = [];

// ── confirmSubmission scaffolding ───────────────────────────────────────────
const FULFILLMENT_GID = "gid://shopify/Fulfillment/1";
const TOTAL_ORDER = {
  id: "13192219558214",
  fulfillments: [
    { admin_graphql_api_id: FULFILLMENT_GID, line_items: [{ id: 11, variant_id: 1 }] },
  ],
};
const FULFILLMENT_LINE_ITEMS = {
  data: {
    fulfillmentLineItems: {
      edges: [
        {
          node: {
            id: "gid://shopify/FulfillmentLineItem/1",
            lineItem: {
              id: "gid://shopify/LineItem/11",
              variant: { id: "gid://shopify/ProductVariant/1" },
            },
          },
        },
      ],
    },
  },
};
const LINE_ROWS = [
  { id: 1, lineItemId: "11", variant_id: "1", confirmed: false, return_id: null, action: "DEVOLUCIÓN", quantity: 1 },
];

// What was agreed at checkout. The return leg declared to Shopify is read from
// HERE — the lane and the leg the customer was charged for — never re-derived
// from the order row afterwards.
const agreed = { returnMethod: "CORREOS", returnLegCents: 650 };
vi.mock("@/lib/fulfillmentLines", () => ({
  refundableQuantities: (ids: string[]) => refundableFrom(FULFILLMENT_LINE_ITEMS)(ids),
}));

vi.mock("@/lib/server/submissionScope", () => ({
  loadSubmission: async () => acceptedSubmission(ORDER.id, LINE_ROWS, { ...agreed, fulfillment: FULFILLMENT_LINE_ITEMS }),
  recordConfirmation: async () => [],
}));
const returnInputs: any[] = [];

// `getOrderById` is request-scoped React `cache()`d, and on the FREE path
// `decideMethod` primes it BEFORE `persistReturnMethod` writes the lane — so the
// cached snapshot still says `returnMethod: null` while the row says "SELF".
// Flipping this makes the two readers disagree exactly the way production does,
// which is the only way a test can tell which one `confirmSubmission` actually
// calls. Default false, so every other test in this file is unaffected.
const cachedIsStale = { value: false };

vi.mock("@/db/queries", () => ({
  getOrderById: async () =>
    cachedIsStale.value ? { ...ORDER, returnMethod: null } : ORDER,
  getOrderByIdFresh: async () => ORDER,
  getProducts: async () => [],
  getOrderTotal: async () => ({ ...TOTAL_ORDER, customer: { id: "c1" } }),
  getOrderProductsById: async () => LINE_ROWS,
  getFulfillmentLineItems: async () => FULFILLMENT_LINE_ITEMS,
  createReturn: async (input: any) => {
    returnInputs.push(input);
    return {
      success: true as const,
      data: { id: "gid://shopify/Return/1", returnLineItems: [], transactionId: "t" },
    };
  },
  processGiftCardReturn: async (_c: string, value: number) => {
    giftCards.push(value);
    return { success: true };
  },
  createRefund: async (_r: string, _l: string, _t: string, amount: number) => {
    refunds.push(amount);
    return { success: true };
  },
  // The credit lane records the return on Shopify without moving money. It is
  // not what this file is about — see creditLaneSettlement.test.ts — but the
  // gift-card cases below go through it.
  createStoreCreditRefund: async () => ({ success: true }),
  noteStoreCreditOnOrder: async () => ({ success: true }),
  createOrder: async () => ({ success: true }),
  closeReturn: async () => ({ success: true }),
}));

// Return leg 6.50 for every weight, so the deduction is a single known number.
const BANDS = [{ maxGrams: 2147483647, returnFeeCents: 650, exchangeFeeCents: 1100 }];
vi.mock("@/db/fees", () => ({ getFeeTable: async () => ({ "*": BANDS }) }));
vi.mock("@/lib/loadBasket", () => ({
  loadBasket: async () => ({
    order: ORDER,
    catalogue: [],
    basket: { hasItems: true, netAmount: 50, grams: 500 },
  }),
}));
vi.mock("@/lib/orderAccess", () => ({ hasOrderAccess: async () => true }));

const dbLine = { value: null as null | Record<string, unknown> };
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => {
  const chain: any = {
    update: () => chain,
    set: () => chain,
    where: () => Promise.resolve(),
    select: () => chain,
    from: () => Promise.resolve([]),
    query: {
      productsOrder: {
        findFirst: async () => dbLine.value,
        findMany: async () => LINE_ROWS,
      },
    },
  };
  return { default: chain };
})()));

async function settleLine(product: Record<string, any>) {
  // The admin settle (F1 `settleRow`), called with the context `adminAction` builds.
  const { settleRowHandler } = await import("@/lib/server/handlers/admin/settleRow");
  await settleRowHandler(adminCtx("ops@example.com"), { rowId: Number(product.id) });
}

beforeEach(() => {
  agreed.returnMethod = "CORREOS";
  agreed.returnLegCents = 650;
  giftCards.length = 0;
  refunds.length = 0;
  returnInputs.length = 0;
  session.value = { user: { role: "admin" } };
  for (const key of Object.keys(ORDER)) delete ORDER[key];
  Object.assign(ORDER, {
    id: "13192219558214",
    orderNumber: "#311174",
    shippingCountry: "Italy",
    shippingZip: "20121",
    returnMethod: null,
    products: [],
  });
  cachedIsStale.value = false;
  dbLine.value = {
    id: 7,
    orderId: "13192219558214",
    variant_id: "1",
    price: "50.00",
    credit: false,
    action: "DEVOLUCIÓN",
    refunded: false,
    return_id: "r1",
    // The STORED row is what settlement refunds against — the caller's copy is
    // untrusted for every money-deciding field. A real refund line always
    // carries this; without it the settlement now correctly refuses, so
    // omitting it here tested a row that cannot exist in production.
    transaction_id: "t1",
  };
});

// Under S2 settlement EXECUTES the agreement: what is paid is the line's
// `pay_cents`, fixed when the customer accepted, so the self-booked lane is
// decided once, by `buildAgreement`, and settlement cannot re-dock it. These
// replace the pre-S2 tests that drove `validateReturn` into the old
// `- 5` / `- centsToEuros(returnLeg)` deduction (removed behaviour).
async function paidFor(selfBooked: boolean, tender: "refund" | "credit") {
  const { buildAgreement } = await import("@/lib/agreement");
  const { planAdmission } = await import("@/lib/settlement/plan");
  const { line, planInput, submission } = await import("./support/planFixtures");
  const agreement = buildAgreement({
    lines: [{ id: 1, action: "DEVOLUCIÓN", quantity: 1, returnedCents: 5000, replacementCents: 0, degraded: false }],
    returnLegCents: 650,
    outboundLegCents: 0,
    feeCents: 650,
    selfBooked,
    tender,
  });
  const plan = planAdmission(
    planInput([line(1, { payCents: agreement.lines[0].payCents })], {
      submission: submission({ tender, residualCents: agreement.residualCents }),
    })
  );
  if (!plan.ok) throw new Error(plan.held);
  return plan.ops.filter((o) => o.amount_cents > 0).map((o) => [o.kind, o.amount_cents]);
}

describe("settling a self-booked return", () => {
  it("refunds the full price — the return leg was never charged", async () => {
    expect(await paidFor(true, "refund")).toEqual([["process_refund", 5000]]);
  });

  it("still deducts the leg from a return we shipped ourselves", async () => {
    // The control half: same price, only the lane differs.
    expect(await paidFor(false, "refund")).toEqual([["process_refund", 4350]]);
  });

  it("mints a gift card on the undocked price", async () => {
    expect(await paidFor(true, "credit")).toEqual([["gift_card", 5750]]);
  });

  it("still docks the gift card of a return we shipped ourselves", async () => {
    const { creditTotal } = await import("@/lib/agreement");
    expect(await paidFor(false, "credit")).toEqual([["gift_card", creditTotal(4350)]]);
  });

  // The Shopify-side half (a SELF return declares a 0.00 returnShippingFee,
  // taken from the submission, not the order row) is the lifecycle's
  // shopify_return effect: tests/lifecycleProviders.test.ts, "prepare: a SELF
  // return declares no fee".
});
