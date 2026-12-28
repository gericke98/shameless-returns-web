// The submit, end to end over ONE valuation (V1–V4, rev 3 R4/R5, rev 3.1).
//
// Rewritten from exchangeFallbackAlert.test.ts: that file asserted that an
// exchange priced on a fallback (a median ratio, a list price, the paid price
// for an unknown replacement) still CHARGED the customer and alerted ops after
// the fact. That contract is gone with the fallbacks. A line whose facts are
// missing is now refused BEFORE anything is saved or charged, with one durable
// alert per line naming the missing fact.
//
// What is real here: the handler, loadBasket, the exact-variant reader
// (db/queries readVariantFacts) over a GraphQL-aware fake Shopify that answers
// only the fields the query selects, the valuation, the proposal, the
// agreement, the submission rows (PGlite with the real migrations) and the
// Stripe line items. Mocked: the order/delivery reads, Amphora coverage,
// fulfillment lines, Stripe's API, the lifecycle start and the outbox.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { customerCtx } from "./support/verified";
import { fakeShopifyNodes } from "./support/shopifyFake";
import { CASE_313055, pgid, vgid } from "./support/facts";
import { SOME_SHOWN_TERMS } from "./support/proposal";
import type { ShownTerms } from "@/lib/shownTerms";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});

// Every migration that ships, with production's own transaction wrapper: the
// proposal, its lines and (free path) the acceptance are the real statements.
const env = settlementDatabase();
const { pg } = env;
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    default: env.db,
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

const C = CASE_313055;

/** A ProductVariant as Shopify holds it, with more fields than any query selects. */
function shopifyVariant(
  variant: number,
  product: number,
  opts: { price: string | null; compareAt?: string | null; grams: number | null; status?: string; title: string }
) {
  return {
    id: vgid(variant),
    title: `size of ${variant}`,
    sku: `SKU-${variant}`,
    price: opts.price,
    // Shameless sets compare-at = price outside a sale (Garnet 55/55, hoodie 72/72).
    compareAtPrice: opts.compareAt === undefined ? opts.price : opts.compareAt,
    inventoryQuantity: 4,
    product: { id: pgid(product), status: opts.status ?? "ACTIVE", title: opts.title, vendor: "Shameless" },
    inventoryItem: { measurement: { weight: opts.grams === null ? null : { value: opts.grams, unit: "GRAMS" } } },
  };
}

/** Orange Crewneck L: the second tab's pick, same price as the M. */
const ORANGE_L = 93003;

function shopState() {
  return {
    [vgid(C.garnet.variant)]: shopifyVariant(C.garnet.variant, C.garnet.product, {
      price: C.garnet.list, grams: C.garnet.grams, status: "DRAFT", title: "Garnet Crewneck",
    }),
    [vgid(C.hoodie.variant)]: shopifyVariant(C.hoodie.variant, C.hoodie.product, {
      price: C.hoodie.list, grams: C.hoodie.grams, title: "Block Grey Zipper Hoodie",
    }),
    [vgid(C.orange.variant)]: shopifyVariant(C.orange.variant, C.orange.product, {
      price: C.orange.list, grams: C.orange.grams, title: "Orange Crewneck",
    }),
    [vgid(ORANGE_L)]: shopifyVariant(ORANGE_L, C.orange.product, {
      price: C.orange.list, grams: C.orange.grams, title: "Orange Crewneck",
    }),
  } as Record<string, unknown>;
}

let shop: Record<string, unknown> = shopState();
let shopifyDown = false;

const garnetRow = () => ({
  id: 1, orderId: C.orderId, lineItemId: "li-garnet", productId: String(C.garnet.product), title: "Garnet Crewneck",
  variant_title: "L", variant_id: String(C.garnet.variant), price: C.garnet.paid, quantity: 1,
  action: "CAMBIO", reason: "TOO_BIG", notes: null, changed: true,
  new_variant_id: vgid(C.orange.variant), new_variant_title: "M", confirmed: false,
});
const hoodieRow = () => ({
  id: 2, orderId: C.orderId, lineItemId: "li-hoodie", productId: String(C.hoodie.product), title: "Block Grey Zipper Hoodie",
  variant_title: "L", variant_id: String(C.hoodie.variant), price: C.hoodie.paid, quantity: 1,
  action: null as string | null, reason: null, notes: null, changed: false,
  new_variant_id: null as string | null, new_variant_title: null as string | null, confirmed: false,
});

const order: Record<string, any> = {
  id: C.orderId,
  orderNumber: "#313055",
  email: "customer@example.com",
  shippingCountry: "Spain",
  shippingZip: "28013",
  locale: "es",
  products: [],
};

// The fixture tariff for a sub-kilo Spanish parcel: return leg 5.00, both legs 8.50.
const FEE_TABLE = { "*": [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }] };

const queued: { dedupeKey: string; subject: string; body: string }[] = [];
const alerts: { subject: string; body: string }[] = [];
const sessions: any[] = [];
const localeWrites: string[] = [];
/** Every read the submit makes of the order, its deliveries, Shopify and the fee table, in order. */
const reads: string[] = [];
let windowClosed = false;
/** The lifecycle runs started: nothing is booked before one (F4-2). */
const starts: string[] = [];

vi.mock("@/db/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/queries")>()),
  getOrderById: async () => {
    reads.push("order");
    return order;
  },
  getOrderDeliveries: async () => {
    reads.push("deliveries");
    const deliveredAt = windowClosed ? new Date(Date.now() - 400 * 86_400_000) : new Date();
    return { orderedAt: deliveredAt, fulfillments: [{ status: "SUCCESS", deliveredAt: deliveredAt.toISOString() }] };
  },
  getOrderTotal: async () => ({ id: order.id, fulfillments: [] }),
}));
vi.mock("@/db/fees", () => ({
  getFeeTable: async () => {
    reads.push("fees");
    return FEE_TABLE;
  },
}));
vi.mock("@/lib/settlement/stockGate", () => ({ acceptCoverage: async () => ({ kind: "covered" }) }));
vi.mock("@/lib/fulfillmentLines", () => ({
  resolveFulfillmentLineItems: async (lines: Array<{ productsorderId: number }>) =>
    new Map(lines.map((l) => [l.productsorderId, `gid://shopify/FulfillmentLineItem/${l.productsorderId}`])),
}));
vi.mock("@/lib/orderAccess", () => ({ currentOrderId: async () => order.id, hasOrderAccess: async () => true }));
vi.mock("@/lib/server/returnSubmission", () => ({
  persistOrderLocale: async (id: string) => {
    localeWrites.push(id);
  },
  agreementEmailLocale: async () => "es",
}));
vi.mock("@/lib/lifecycle/run", () => ({
  startLifecycle: async (_orderId: string, submissionId: string) => {
    starts.push(submissionId);
    return { runId: "r", recorded: true };
  },
}));
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async (alert: { dedupeKey: string; subject: string; body: string }) => {
    queued.push(alert);
  },
}));
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async (subject: string, body: string) => {
    alerts.push({ subject, body });
  },
}));
vi.mock("next/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/cache")>()),
  unstable_cache: (fn: unknown) => fn,
  revalidatePath: () => {},
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: () => ({ get: () => undefined }),
}));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        create: async (args: any) => {
          sessions.push(args);
          return { id: `cs_${sessions.length}`, url: `https://stripe.test/${sessions.length}` };
        },
      },
    },
  }),
}));

beforeAll(async () => {
  await env.ready;
  // Loaded here, so no test's own time pays for the module graph.
  await import("@/lib/server/handlers/customer/submitReturn");
  await import("@/lib/server/replacementOrder");
  await import("@/actions/return");
}, 60_000);

beforeEach(async () => {
  await env.reset();
  await pg.query(`INSERT INTO orders (id, order_number, locale, shipping_country) VALUES ($1, $2, 'es', 'Spain')`, [order.id, order.orderNumber]);
  shop = shopState();
  shopifyDown = false;
  order.products = [garnetRow(), hoodieRow()];
  queued.length = 0;
  alerts.length = 0;
  sessions.length = 0;
  localeWrites.length = 0;
  reads.length = 0;
  windowClosed = false;
  starts.length = 0;
  vi.stubEnv("SHOPIFY_SHOP_URL", "https://shop.invalid");
  vi.stubEnv("SHOPIFY_ADMIN_TOKEN", "placeholder");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://returns.test");
  vi.stubEnv("AMPHORA_INTL_RETURNS_ENABLED", "true");
  // The fixture is read per request, so a test can change Shopify mid-flight.
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) =>
    (reads.push("shopify"), shopifyDown) ? new Response("upstream", { status: 502 }) : fakeShopifyNodes({ ...shop }).fetch(url, init)
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The ACTIVE offer list `getProducts()` would read: the DRAFT Garnet is not in it. */
function offerList() {
  const product = (gid: number, title: string, variants: number[], price: string, grams: number) => ({
    id: pgid(gid), title, status: "ACTIVE", handle: title, description: "",
    images: { edges: [] }, image: { src: "" },
    variants: { edges: variants.map((v) => ({ node: { id: vgid(v), title: String(v), price, compareAtPrice: price, inventoryQuantity: 4, grams } })) },
  });
  return [
    product(C.hoodie.product, "Block Grey Zipper Hoodie", [C.hoodie.variant], C.hoodie.list, C.hoodie.grams),
    product(C.orange.product, "Orange Crewneck", [C.orange.variant, ORANGE_L], C.orange.list, C.orange.grams),
  ] as any[];
}

/**
 * The terms the portal shows, built the way the page and wizard build them
 * (app/[id]/page.tsx, wizardContext.tsx): the offer list's facts, the direct
 * reads of every original and saved replacement on top, then the same
 * valuation, selectionTerms and shownTermsOf the server uses.
 */
async function portalTerms(isCredit: boolean | null, method: "CORREOS" | "AMPHORA" = "CORREOS") {
  const { readVariantFacts } = await import("@/db/queries");
  const { factIdsFor, valueBasket } = await import("@/lib/basket");
  const { offerFacts, withDirectFacts } = await import("@/lib/variantFacts");
  const { selectionTerms, tenderFromIsCredit, termsOrNull } = await import("@/lib/selectionTerms");
  const { shownTermsOf } = await import("@/lib/shownTerms");
  const { feeLegsForOrder } = await import("@/lib/feeLegs");
  const facts = withDirectFacts(offerFacts(offerList()), await readVariantFacts(factIdsFor(order.products)));
  const valuation = valueBasket(order.products, facts);
  if (valuation.kind !== "complete") return { valuation, shown: null };
  const terms = termsOrNull(selectionTerms(valuation, feeLegsForOrder(FEE_TABLE as any, order as any), tenderFromIsCredit(isCredit)));
  if (!terms) throw new Error("terms refused");
  const rows = new Map<number, string | null>(order.products.map((r: any) => [Number(r.id), r.new_variant_id]));
  return { valuation, shown: terms.agreement && shownTermsOf(terms.agreement, method, (id) => rows.get(id)) };
}

/** `method` undefined: the current portal, which claims no lane. */
/** The terms always parse as the wire schema requires (shown terms are mandatory; SELF is a schema-valid lane). */
type WireShownTerms = Omit<ShownTerms, "method"> & { method: "CORREOS" | "AMPHORA" | "SELF" };
async function submit(shown: WireShownTerms, payout: "refund" | "credit" | null = null, method?: "CORREOS" | "SELF") {
  const { submitReturnHandler, submitReturnInput } = await import("@/lib/server/handlers/customer/submitReturn");
  // A fresh submit command each call (F4-2 R5; replays are tests/submitCommand.test.ts).
  const commandId = crypto.randomUUID();
  const input = method === undefined ? { payout, shownTerms: shown, commandId } : { payout, method, shownTerms: shown, commandId };
  // The handler is called directly, so prove the input is one the public action would let through.
  submitReturnInput.parse({ expectedOrderId: order.id, ...input });
  return submitReturnHandler(await customerCtx(order.id), input);
}

const submissions = async () => (await pg.query<any>("SELECT * FROM return_submissions")).rows;
const submissionLines = async () =>
  (await pg.query<any>("SELECT * FROM submission_lines ORDER BY productsorder_id")).rows;

describe("#313055 end to end: a DRAFT original exchanged for an ACTIVE product", () => {
  it("prices the Orange at the Garnet's own depth: 2660 cents, merchandise net 0", async () => {
    const { loadBasket } = await import("@/lib/loadBasket");
    const loaded = await loadBasket(order.id);
    expect(loaded?.valuation).toMatchObject({
      kind: "complete",
      netCents: 0,
      grams: C.garnet.grams,
      lines: [{ id: 1, action: "CAMBIO", quantity: 1, returnedCents: 2660, replacementCents: 2660 }],
    });
  });

  it("the portal shows the same terms the server agrees, and Stripe charges only the two legs", async () => {
    const { shown } = await portalTerms(null);
    expect(shown).toMatchObject({ netCents: -850, returnLegCents: 500, outboundLegCents: 350, feeCents: 850 });
    expect(shown?.lines).toEqual([
      {
        productsorderId: 1, action: "CAMBIO", quantity: 1,
        replacementVariantGid: vgid(C.orange.variant), returnedCents: 2660, replacementCents: 2660,
      },
    ]);

    const result = await submit(shown!);
    expect(result).toEqual({ ok: true, value: { navigate: "https://stripe.test/1" } });

    // Stripe: the return leg and the outbound leg, no merchandise line.
    const { es } = await import("@/lib/i18n/es");
    expect(sessions).toHaveLength(1);
    expect(
      sessions[0].line_items.map((li: any) => [li.price_data.product_data.name, li.price_data.unit_amount])
    ).toEqual([
      [es.summary.returnShipping, 500],
      [es.summary.deliveryShipping, 350],
    ]);

    // The agreement as persisted: net -850, charged 850, the Orange funded 850.
    const [row] = await submissions();
    expect(row).toMatchObject({ net_cents: -850, stripe_charge_cents: 850, waived_cents: 0 });
    const lines = await submissionLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      productsorder_id: 1, action: "CAMBIO", new_variant_id: vgid(C.orange.variant),
      returned_cents: 2660, replacement_cents: 2660, stripe_funded_cents: 850,
    });

    // A later return of the Orange is valued at what it cost: 26.60 + 8.50
    // (rev 4.5 F5) — through the real funding lookup, never hand-added. The
    // exchange order is recorded as settlement records it (lib/settlement/
    // ledger.ts recordDone): its operation done, and one replacement line
    // carrying the persisted line's Stripe funding.
    const opId = "6f1e2d3c-0000-4000-8000-000000000001";
    // Paid (the webhook's acceptance), then its lifecycle created the Shopify return.
    const { acceptPaidSubmission, submissionOf } = await import("@/lib/server/submissionScope");
    const { vid } = await import("./support/verified");
    const submission = (await submissionOf(vid(order.id), String(row.id)))!;
    expect(await acceptPaidSubmission(submission, {
      sessionId: "cs_1", paymentIntent: "pi_1", amountTotal: 850, currency: "eur", paymentStatus: "paid",
    } as any)).toMatchObject({ kind: "accepted" });
    await pg.query("UPDATE return_submissions SET state = 'accepted', accepted_at = now()");
    await pg.query(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state, effect_ref)
       VALUES ($1, $2, 'exchange_order', $3, '{1}', '{"kind":"exchange_order"}'::jsonb, 'done', 'gid://shopify/Order/555')`,
      [opId, row.id, `exchange:${row.id}`]
    );
    await pg.query(
      `INSERT INTO replacement_lines (exchange_operation_id, source_submission_id, source_productsorder_id, order_id,
         line_item_id, variant_id, quantity, stripe_funded_cents)
       SELECT $1, submission_id, productsorder_id, '555', 'gid://shopify/LineItem/900', new_variant_id, quantity, stripe_funded_cents
         FROM submission_lines WHERE productsorder_id = 1`,
      [opId]
    );
    const { planReplacementOrder } = await import("@/lib/server/replacementOrder");
    const plan = await planReplacementOrder({
      id: "555", name: "#R555", source_identifier: opId, line_items: [{ id: 900, quantity: 1 }],
    } as any);
    expect(plan).toEqual({ kind: "replacement", exchangeOf: C.orderId, priceByLineItem: { "900": "35.1" } });

    // The replacement order's row, as the portal stores it, valued for its own return.
    const { valueBasket } = await import("@/lib/basket");
    const { readVariantFacts } = await import("@/db/queries");
    const laterReturn = {
      id: 50, orderId: "555", lineItemId: "gid://shopify/LineItem/900", productId: String(C.orange.product),
      variant_id: String(C.orange.variant), price: plan.kind === "replacement" ? plan.priceByLineItem["900"] : null,
      quantity: 1, action: "DEVOLUCIÓN", confirmed: false, new_variant_id: null,
    };
    const facts = await readVariantFacts([String(C.orange.variant)]);
    expect(valueBasket([laterReturn as any], facts)).toMatchObject({
      kind: "complete",
      lines: [{ id: 50, returnedCents: 2660 + 850 }],
    });
  });

  it("a saved agreement is frozen: Shopify changing afterwards touches none of it", async () => {
    const { shown } = await portalTerms(null);
    await submit(shown!);
    const before = { submissions: await submissions(), lines: await submissionLines() };

    // The Garnet disappears and the Orange is repriced in Shopify.
    delete shop[vgid(C.garnet.variant)];
    shop[vgid(C.orange.variant)] = shopifyVariant(C.orange.variant, C.orange.product, {
      price: "99.00", grams: C.orange.grams, title: "Orange Crewneck",
    });
    const { loadBasket } = await import("@/lib/loadBasket");
    expect((await loadBasket(order.id))?.valuation.kind).toBe("incomplete");

    expect({ submissions: await submissions(), lines: await submissionLines() }).toEqual(before);
  });

  it("the offer list alone cannot value the Garnet: it is DRAFT, so the line is unpriceable, never a median", async () => {
    // Revert-to-prove (a), kept as a regression: the old ACTIVE-catalogue wiring.
    const { valueBasket } = await import("@/lib/basket");
    const { offerFacts } = await import("@/lib/variantFacts");
    const valuation = valueBasket(order.products, offerFacts(offerList()));
    expect(valuation).toMatchObject({
      kind: "incomplete",
      failures: [{ id: 1, failure: { reason: "original-absent", role: "original", variantId: vgid(C.garnet.variant) } }],
    });
  });

  describe("sibling independence: the Garnet's value never depends on the hoodie", () => {
    const garnetValue = async () => {
      const { valueLine, factIdsFor, selectedLines } = await import("@/lib/basket");
      const { readVariantFacts } = await import("@/db/queries");
      const facts = await readVariantFacts(factIdsFor(selectedLines(order.products as any[])));
      return valueLine(order.products.find((r: any) => r.id === 1), facts);
    };

    it.each<[string, () => void]>([
      ["removed", () => { order.products = [garnetRow()]; }],
      ["reordered", () => { order.products = [hoodieRow(), garnetRow()]; }],
      ["repriced in Shopify", () => {
        shop[vgid(C.hoodie.variant)] = shopifyVariant(C.hoodie.variant, C.hoodie.product, {
          price: "10.00", grams: 900, title: "Block Grey Zipper Hoodie",
        });
      }],
      ["returned too", () => { order.products = [garnetRow(), { ...hoodieRow(), action: "DEVOLUCIÓN" }]; }],
      ["confirmed", () => { order.products = [garnetRow(), { ...hoodieRow(), action: "DEVOLUCIÓN", confirmed: true }]; }],
    ])("hoodie %s", async (_name, change) => {
      const before = await garnetValue();
      change();
      expect(await garnetValue()).toEqual(before);
      expect(before).toMatchObject({ ok: true, line: { replacementCents: 2660 } });
    });
  });
});

describe("a line that cannot be valued is refused before anything is saved or charged", () => {
  it("an original Shopify no longer has: typed refusal, one alert for that line, no submission, no Stripe", async () => {
    delete shop[vgid(C.garnet.variant)];
    order.products = [garnetRow(), { ...hoodieRow(), action: "DEVOLUCIÓN" }];

    expect(await submit(SOME_SHOWN_TERMS, "refund")).toEqual({ ok: false, reason: "unpriceable" });

    expect(queued).toHaveLength(1);
    expect(queued[0].dedupeKey).toBe(
      `unpriceable:${C.orderId}:1:${vgid(C.garnet.variant)}:original:original-absent`
    );
    expect(queued[0].body).toContain("original-absent");
    // It replaces the generic "submit refused" alert: nothing drifted.
    expect(queued.some((a) => a.dedupeKey.startsWith("submit-refused"))).toBe(false);
    expect(sessions).toHaveLength(0);
    expect(await submissions()).toEqual([]);
  });

  it("the other selected line is still valued from its own facts", async () => {
    delete shop[vgid(C.garnet.variant)];
    order.products = [garnetRow(), { ...hoodieRow(), action: "DEVOLUCIÓN" }];
    const { loadBasket } = await import("@/lib/loadBasket");
    const loaded = await loadBasket(order.id);
    expect(loaded?.valuation.kind).toBe("incomplete");
    expect(loaded?.valuation.results).toEqual([
      { ok: false, id: 1, failure: { reason: "original-absent", role: "original", variantId: vgid(C.garnet.variant) } },
      {
        ok: true, id: 2, grams: C.hoodie.grams,
        line: { id: 2, action: "DEVOLUCIÓN", quantity: 1, returnedCents: 4845, replacementCents: 0 },
      },
    ]);
    // No aggregate money exists for an incomplete basket.
    expect(loaded?.valuation).not.toHaveProperty("netCents");
  });

  it("two unpriceable lines: one alert each; a retry repeats the same keys (the outbox dedupes)", async () => {
    delete shop[vgid(C.garnet.variant)];
    shop[vgid(C.hoodie.variant)] = shopifyVariant(C.hoodie.variant, C.hoodie.product, {
      price: C.hoodie.list, grams: null, title: "Block Grey Zipper Hoodie",
    });
    order.products = [garnetRow(), { ...hoodieRow(), action: "DEVOLUCIÓN" }];

    await submit(SOME_SHOWN_TERMS, "refund");
    await submit(SOME_SHOWN_TERMS, "refund");

    expect(queued.map((a) => a.dedupeKey)).toEqual([
      `unpriceable:${C.orderId}:1:${vgid(C.garnet.variant)}:original:original-absent`,
      `unpriceable:${C.orderId}:2:${vgid(C.hoodie.variant)}:original:weight-absent`,
      `unpriceable:${C.orderId}:1:${vgid(C.garnet.variant)}:original:original-absent`,
      `unpriceable:${C.orderId}:2:${vgid(C.hoodie.variant)}:original:weight-absent`,
    ]);
  });

  it("a missing weight: no tariff, no agreement, no checkout — even on a pure refund", async () => {
    shop[vgid(C.hoodie.variant)] = shopifyVariant(C.hoodie.variant, C.hoodie.product, {
      price: C.hoodie.list, grams: null, title: "Block Grey Zipper Hoodie",
    });
    order.products = [{ ...hoodieRow(), action: "DEVOLUCIÓN" }];

    expect(await submit(SOME_SHOWN_TERMS, "refund")).toEqual({ ok: false, reason: "unpriceable" });
    expect(queued.map((a) => a.dedupeKey)).toEqual([
      `unpriceable:${C.orderId}:2:${vgid(C.hoodie.variant)}:original:weight-absent`,
    ]);
    expect(sessions).toHaveLength(0);
    expect(await submissions()).toEqual([]);
  });

  it("a missing price with a valid weight: the refund and the same-product swap stay available", async () => {
    shop[vgid(C.hoodie.variant)] = shopifyVariant(C.hoodie.variant, C.hoodie.product, {
      price: null, grams: C.hoodie.grams, title: "Block Grey Zipper Hoodie",
    });
    shop[vgid(92002)] = shopifyVariant(92002, C.hoodie.product, {
      price: null, grams: C.hoodie.grams, title: "Block Grey Zipper Hoodie",
    });
    const { valueBasket } = await import("@/lib/basket");
    const { readVariantFacts } = await import("@/db/queries");
    const refund = { ...hoodieRow(), action: "DEVOLUCIÓN" };
    const swap = { ...hoodieRow(), id: 3, action: "CAMBIO", new_variant_id: vgid(92002) };
    const facts = await readVariantFacts([String(C.hoodie.variant), vgid(92002)]);
    expect(valueBasket([refund] as any, facts)).toMatchObject({ kind: "complete", netCents: 4845 });
    expect(valueBasket([swap] as any, facts)).toMatchObject({ kind: "complete", netCents: 0 });
  });

  it("a saved replacement that turned DRAFT must be chosen again", async () => {
    shop[vgid(C.orange.variant)] = shopifyVariant(C.orange.variant, C.orange.product, {
      price: C.orange.list, grams: C.orange.grams, status: "DRAFT", title: "Orange Crewneck",
    });

    expect(await submit(SOME_SHOWN_TERMS)).toEqual({ ok: false, reason: "unpriceable" });
    expect(queued.map((a) => a.dedupeKey)).toEqual([
      `unpriceable:${C.orderId}:1:${vgid(C.orange.variant)}:replacement:replacement-not-offerable`,
    ]);
    // The customer is asked to choose again, not to write in.
    const { unpriceableNote } = await import("@/lib/valuationDisplay");
    const { es } = await import("@/lib/i18n/es");
    expect(unpriceableNote(es, "replacement-not-offerable")).toBe(es.valuation.lineReselect);
    expect(sessions).toHaveLength(0);
  });

  it("a replacement that is gone is refused, never priced at the paid price", async () => {
    delete shop[vgid(C.orange.variant)];
    expect(await submit(SOME_SHOWN_TERMS)).toEqual({ ok: false, reason: "unpriceable" });
    expect(queued[0].dedupeKey).toBe(
      `unpriceable:${C.orderId}:1:${vgid(C.orange.variant)}:replacement:replacement-absent`
    );
    expect(sessions).toHaveLength(0);
  });

  it("a saved replacement beyond the offer list's page limits is valued from its direct read", async () => {
    // The offer list holds neither Orange; the direct read is the authority.
    const { valueBasket, factIdsFor } = await import("@/lib/basket");
    const { readVariantFacts } = await import("@/db/queries");
    const { offerFacts, withDirectFacts } = await import("@/lib/variantFacts");
    const offerWithoutOrange = offerList().slice(0, 1);
    const facts = withDirectFacts(offerFacts(offerWithoutOrange), await readVariantFacts(factIdsFor(order.products)));
    expect(valueBasket(order.products, facts)).toMatchObject({ kind: "complete", lines: [{ replacementCents: 2660 }] });
  });
});

describe("amounts that do not fit an integer column are refused before any insert (rev 4.5 F2)", () => {
  it("two valid €12m refund lines: the basket total is invalid-input, no submission row, no Stripe", async () => {
    order.products = [
      { ...garnetRow(), action: "DEVOLUCIÓN", new_variant_id: null, price: "12000000.00" },
      { ...hoodieRow(), action: "DEVOLUCIÓN", price: "12000000.00" },
    ];
    expect(await submit(SOME_SHOWN_TERMS, "refund")).toEqual({ ok: false, reason: "unpriceable" });
    expect(queued.map((a) => a.dedupeKey)).toEqual([
      `unpriceable:${C.orderId}:1:-:basket:invalid-input`,
      `unpriceable:${C.orderId}:2:-:basket:invalid-input`,
    ]);
    expect(sessions).toHaveLength(0);
    expect(await submissions()).toEqual([]);
    expect(await submissionLines()).toEqual([]);
  });

  it("one €19m refund: it fits in cash, its 115 % credit does not, so the selection has no terms (invalid-input)", async () => {
    order.products = [{ ...hoodieRow(), action: "DEVOLUCIÓN", price: "19000000.00" }];
    // The wire schema requires terms on screen; these are any well-formed ones
    // (the selection is refused before they are compared).
    for (const payout of ["credit", "refund"] as const) {
      expect(await submit(SOME_SHOWN_TERMS, payout)).toEqual({ ok: false, reason: "invalid-input" });
    }
    expect(sessions).toHaveLength(0);
    expect(await submissions()).toEqual([]);
  });
});

describe("Shopify cannot be read", () => {
  it("a temporary failure: facts-unreadable, no per-line alert, no fallback, nothing saved", async () => {
    shopifyDown = true;
    expect(await submit(SOME_SHOWN_TERMS)).toEqual({ ok: false, reason: "facts-unreadable" });
    expect(queued).toEqual([]);
    expect(sessions).toHaveLength(0);
    expect(await submissions()).toEqual([]);
  });
});

describe("terms the customer has not seen are never accepted (R5, rev 3.1 #3)", () => {
  it("paid path: a second tab switched Orange M to Orange L at the same price → terms-changed, nothing saved or charged", async () => {
    const { shown } = await portalTerms(null); // this tab shows Orange M
    order.products = [{ ...garnetRow(), new_variant_id: vgid(ORANGE_L), new_variant_title: "L" }];

    const result = await submit(shown!);

    expect(result).toMatchObject({ ok: false, reason: "terms-changed" });
    const terms = (result as any).detail.terms;
    expect(terms.lines[0]).toMatchObject({ replacementVariantGid: vgid(ORANGE_L), replacementCents: 2660 });
    // Every amount is the same: only the selection differs.
    expect({ ...terms, lines: [] }).toEqual({ ...shown, lines: [] });
    expect(sessions).toHaveLength(0);
    expect(await submissions()).toEqual([]);
    // Not drift: no generic alert, no unpriceable alert.
    expect(queued).toEqual([]);
  });

  it("free path: a stale payout on screen → terms-changed, nothing accepted or booked", async () => {
    order.products = [{ ...hoodieRow(), action: "DEVOLUCIÓN" }];
    const { shown } = await portalTerms(false);
    expect(shown?.payoutCents).toBe(4345); // 48.45 − 5.00 return leg
    const stale = { ...shown!, payoutCents: 4845, netCents: 4845, feeCents: 0, returnLegCents: 0 };

    const result = await submit(stale, "refund");

    expect(result).toMatchObject({ ok: false, reason: "terms-changed", detail: { terms: shown } });
    expect(await submissions()).toEqual([]);
    expect(starts).toEqual([]);
  });

  it("free path: the same terms go through: accepted with their lane, and one lifecycle run started to book them", async () => {
    order.products = [{ ...hoodieRow(), action: "DEVOLUCIÓN" }];
    const { shown } = await portalTerms(false);
    const result = await submit(shown!, "refund");
    const [row] = await submissions();
    expect(result).toEqual({ ok: true, value: { navigate: `/success?submission=${row.id}` } });
    expect(starts).toEqual([row.id]);
    expect(row).toMatchObject({ state: "processing", return_method: "CORREOS", net_cents: 4345, stripe_charge_cents: 0 });
  });

  const orangeAt = (price: string, compareAt: string) => {
    shop[vgid(C.orange.variant)] = shopifyVariant(C.orange.variant, C.orange.product, {
      price, compareAt, grams: C.orange.grams, title: "Orange Crewneck",
    });
  };

  it("paid path: the replacement goes on sale between show and submit → terms-changed at today's price, nothing charged", async () => {
    orangeAt("69.00", "69.00");
    const { shown } = await portalTerms(null);
    // 69 × 26.60/55 = 33.37: they pay the difference.
    expect(shown).toMatchObject({ lines: [{ replacementCents: 3337 }] });
    expect(shown!.netCents).toBeLessThan(0);
    orangeAt("30.00", "69.00");

    const result = await submit(shown!);

    expect(result).toMatchObject({ ok: false, reason: "terms-changed" });
    expect((result as any).detail.terms.lines[0]).toMatchObject({ replacementCents: 3000 });
    expect(sessions).toHaveLength(0);
    expect(await submissions()).toEqual([]);
  });

  it("a sale that turns a paid basket into money owed back → payout-required, nothing charged or saved", async () => {
    const { shown } = await portalTerms(null);
    expect(shown).toMatchObject({ lines: [{ replacementCents: 2660 }] });
    orangeAt("20.00", C.orange.list);

    expect(await submit(shown!)).toMatchObject({ ok: false, reason: "payout-required" });
    expect(sessions).toHaveLength(0);
    expect(await submissions()).toEqual([]);
  });

  it("free path: a sale that deepens between show and submit → terms-changed, nothing accepted or booked", async () => {
    shop[vgid(C.orange.variant)] = shopifyVariant(C.orange.variant, C.orange.product, {
      price: "20.00", compareAt: C.orange.list, grams: C.orange.grams, title: "Orange Crewneck",
    });
    order.products = [garnetRow()];
    const { shown } = await portalTerms(false);
    expect(shown).toMatchObject({ netCents: 160, payoutCents: 160, lines: [{ replacementCents: 2000 }] });
    shop[vgid(C.orange.variant)] = shopifyVariant(C.orange.variant, C.orange.product, {
      price: "15.00", compareAt: C.orange.list, grams: C.orange.grams, title: "Orange Crewneck",
    });

    const result = await submit(shown!, "refund");

    expect(result).toMatchObject({ ok: false, reason: "terms-changed" });
    expect((result as any).detail.terms.lines[0]).toMatchObject({ replacementCents: 1500 });
    expect(await submissions()).toEqual([]);
    expect(starts).toEqual([]);
  });

  it("the action boundary carries the server's terms back to the browser", async () => {
    const { shown } = await portalTerms(null);
    order.products = [{ ...garnetRow(), new_variant_id: vgid(ORANGE_L), new_variant_title: "L" }];
    const { submitReturn } = await import("@/actions/return");
    const result = await submitReturn({ expectedOrderId: order.id, payout: null, method: "CORREOS", shownTerms: shown!, commandId: crypto.randomUUID() });
    expect(result).toMatchObject({
      ok: false,
      reason: "terms-changed",
      detail: { terms: { lines: [{ replacementVariantGid: vgid(ORANGE_L) }] } },
    });
  });
});

describe("SELF is withdrawn for new returns (17 Dec 2026); the lane is bound", () => {
  // SELF can be named in two places: the legacy `method` claim and the shown
  // terms' method. Both are one claim, judged first (`admitLaneClaims`): no
  // read of the window, the order, Shopify or the fee table, no locale or lane
  // write, no submission, checkout or booking. The only write is the refusal
  // alert. And the refusal wins over every later refusal those reads could give.
  const claims = {
    "claimed only": (shown: ShownTerms) => [shown, "SELF"] as const,
    "shown only": (shown: ShownTerms) => [{ ...shown, method: "SELF" as const, feeCents: 350, netCents: -350 }, undefined] as const,
    "claimed and shown": (shown: ShownTerms) => [{ ...shown, method: "SELF" as const }, "SELF"] as const,
  };
  for (const [where, build] of Object.entries(claims)) {
    it(`SELF ${where}: refused before any read or write, with exactly the refusal alert`, async () => {
      const { shown } = await portalTerms(null);
      reads.length = 0; // portalTerms itself read Shopify; the submit starts here
      const [terms, method] = build(shown!);
      expect(await submit(terms, null, method)).toEqual({ ok: false, reason: "self-booking-withdrawn" });
      expect(reads).toEqual([]);
      expect(localeWrites).toEqual([]);
      expect(starts).toEqual([]);
      expect(sessions).toHaveLength(0);
      expect(await submissions()).toEqual([]);
      expect(queued.map((a) => a.dedupeKey)).toHaveLength(1);
      expect(queued[0].body).toContain("self-booking-withdrawn");
    });

    it(`SELF ${where}: the same refusal when the window is closed or Shopify is down`, async () => {
      const { shown } = await portalTerms(null);
      const [terms, method] = build(shown!);
      windowClosed = true;
      expect(await submit(terms, null, method)).toEqual({ ok: false, reason: "self-booking-withdrawn" });
      windowClosed = false;
      shopifyDown = true;
      expect(await submit(terms, null, method)).toEqual({ ok: false, reason: "self-booking-withdrawn" });
      expect(localeWrites).toEqual([]);
    });
  }

  it("the whole method is bound: terms shown for CORREOS on an order the server books with AMPHORA are refused", async () => {
    const country = order.shippingCountry;
    order.shippingCountry = "France"; // international, and Amphora is enabled: the server's lane is AMPHORA
    try {
      const { shown } = await portalTerms(null, "CORREOS"); // a page that did not carry the server's lane
      const result = await submit(shown!);
      expect(result).toMatchObject({ ok: false, reason: "terms-changed", detail: { terms: { method: "AMPHORA" } } });
      // Every amount agrees: only the method differs.
      const terms = (result as any).detail.terms;
      expect({ ...terms, method: "CORREOS" }).toEqual(shown);
      expect(sessions).toHaveLength(0);
      expect(await submissions()).toEqual([]);
      // The page's own lane (app/[id]/page.tsx) is the server's: those terms go through.
      const { shown: amphora } = await portalTerms(null, "AMPHORA");
      expect(await submit(amphora!)).toMatchObject({ ok: true });
    } finally {
      order.shippingCountry = country;
    }
  });
});
