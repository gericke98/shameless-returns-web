// Rev 3 R7: legacy admission values a confirmed row that has no submission
// from its exact variants' facts, and refuses one it cannot value with a typed
// `held: unpriceable:<reason>` — never a median, a 500 g parcel or a list
// price. The refusal is at `submissionForRow`, the one boundary settleRow,
// auto-approve and cancellation all go through, so each is checked here.
//
// PGlite with the real settlement migrations; Shopify's return read and the
// variant-facts reader are mocked at their module boundaries.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { adminCtx, vid } from "./support/verified";
import { fact, factsOf } from "./support/facts";
import { VariantFactsUnreadable, type VariantFacts } from "@/lib/variantFacts";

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
const shopify = {
  facts: new Map() as VariantFacts,
  down: false,
  reads: [] as string[][],
};
vi.mock("@/db/queries", () => ({
  readVariantFacts: async (ids: string[]) => {
    shopify.reads.push(ids);
    if (shopify.down) throw new VariantFactsUnreadable("transport: 502");
    return shopify.facts;
  },
}));
vi.mock("@/db/fees", () => {
  const table = async () => ({ "*": [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }] });
  return { getFeeTable: table, readFeeTable: table };
});
vi.mock("@/lib/settlement/facts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settlement/facts")>()),
  readReturnFacts: async () => ({
    ok: true,
    value: {
      orderGid: "gid://shopify/Order/100",
      fulfillmentByReturnLine: new Map([
        ["gid://shopify/ReturnLineItem/1", "gid://shopify/FulfillmentLineItem/1"],
        ["gid://shopify/ReturnLineItem/2", "gid://shopify/FulfillmentLineItem/2"],
      ]),
    },
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlerts: async () => ({ failed: 0 }), enqueueOpsAlert: async () => {} }));

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;

/** A confirmed pre-S1 row of order 100's return R9: variant 11 of product 1 (or `variant`). */
async function seedRow(id: number, variant = 11, product = 1) {
  await q(
    `INSERT INTO orders (id, order_number, shipping_country, shipping_zip) VALUES ('100', '#100', 'Spain', '28013')
     ON CONFLICT DO NOTHING`
  );
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
       quantity, changed, action, confirmed, return_id, return_line_item_id, refunded, credit)
     VALUES ($1, '100', $2, $3, 't', 'M', $4, '50.00', 1, false, 'DEVOLUCIÓN', true, $5, $6, false, false)`,
    [id, String(700 + id), String(product), String(variant), RETURN, `gid://shopify/ReturnLineItem/${id}`]
  );
}

const submissions = async () => q(`SELECT * FROM return_submissions`);

beforeAll(async () => {
  await env.ready;
});

beforeEach(async () => {
  await env.pg.exec(`DELETE FROM submission_lines; DELETE FROM return_submissions; DELETE FROM productsorder; DELETE FROM orders`);
  shopify.facts = factsOf(fact(11, 1, { price: "60.00", grams: 400 }), fact(12, 1, { price: "60.00", grams: 400 }));
  shopify.down = false;
  shopify.reads = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("submissionForRow: the admission boundary", () => {
  it("records a legacy submission from the rows' exact facts when every line can be valued", async () => {
    await seedRow(1);
    await seedRow(2, 12);
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    const found = await submissionForRow(vid("100"), 1);
    expect(found.ok).toBe(true);
    // Both originals read directly by id — never the ACTIVE catalogue.
    expect(shopify.reads).toEqual([["11", "12"]]);
    const [s] = await submissions();
    // 2 × 50.00 returned, 800 g, one 5.00 return leg.
    expect(s).toMatchObject({ provenance: "legacy", state: "accepted", net_cents: 9500, return_leg_cents: 500 });
  });

  it("an original Shopify no longer has → held unpriceable:original-absent, nothing recorded", async () => {
    await seedRow(1);
    await seedRow(2, 13); // variant 13: not in Shopify
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    expect(await submissionForRow(vid("100"), 1)).toEqual({ ok: false, held: "unpriceable:original-absent" });
    expect(await submissions()).toEqual([]);
  });

  it("an original with no weight → held unpriceable:weight-absent (was: 500 g), nothing recorded", async () => {
    await seedRow(1);
    shopify.facts = factsOf(fact(11, 1, { price: "60.00", grams: null }));
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    expect(await submissionForRow(vid("100"), 1)).toEqual({ ok: false, held: "unpriceable:weight-absent" });
    expect(await submissions()).toEqual([]);
  });

  it("an original now owned by another product → held unpriceable:ownership-mismatch", async () => {
    await seedRow(1);
    shopify.facts = factsOf(fact(11, 2, { price: "60.00", grams: 400 }));
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    expect(await submissionForRow(vid("100"), 1)).toEqual({ ok: false, held: "unpriceable:ownership-mismatch" });
  });

  it("Shopify cannot be read → held shopify-unreadable:variant-facts, nothing recorded", async () => {
    await seedRow(1);
    shopify.down = true;
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    expect(await submissionForRow(vid("100"), 1)).toEqual({ ok: false, held: "shopify-unreadable:variant-facts" });
    expect(await submissions()).toEqual([]);
  });
});

describe("every caller stops at the same refusal", () => {
  beforeEach(async () => {
    await seedRow(1);
    shopify.facts = factsOf(); // the original is gone
  });

  it("settleRow (an operator's button) refuses not-settleable and settles nothing", async () => {
    const { settleRowHandler } = await import("@/lib/server/handlers/admin/settleRow");
    expect(await settleRowHandler(adminCtx("ops@example.com"), { rowId: 1 })).toEqual({
      ok: false,
      reason: "not-settleable",
    });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("held:unpriceable:original-absent"));
    expect(await submissions()).toEqual([]);
  });

  it("cancellation refuses needs-support, naming the hold, and takes nothing", async () => {
    const { claimOrderForCancellation } = await import("@/lib/submissionCancellation");
    const rows = await q(`SELECT id, confirmed, refunded, return_line_item_id FROM productsorder`);
    expect(await claimOrderForCancellation(vid("100"), rows as any)).toEqual({
      ok: false,
      reason: "needs-support",
      detail: "row 1 belongs to no submission (unpriceable:original-absent)",
    });
    expect(await submissions()).toEqual([]);
  });

  it("auto-approve calls the same boundary and reports its hold (route: held:<reason>)", async () => {
    // The cron's own wiring around submissionForRow is pinned by
    // tests/autoApproveRoute.test.ts (it reports `held:${found.held}` and
    // alerts); here the boundary it calls, under the system target it uses.
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    const { systemTarget } = await import("@/lib/server/identity");
    expect(await submissionForRow(systemTarget("100", "auto-approve"), 1)).toEqual({
      ok: false,
      held: "unpriceable:original-absent",
    });
    expect(await submissions()).toEqual([]);
  });
});
