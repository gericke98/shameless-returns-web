// Rev 3 R7, rev 3.1 #5, Codex code review #2: the D4 census shares admission's
// OWN population, grouping and eligibility contract
// (lib/settlement/legacyCensus.ts). A return admission would hold is listed
// with that hold — never split by tender and priced — and a basket V2 holds
// lists every failing line. Read-only.
//
// PGlite with the real settlement migrations; Shopify's return read is mocked
// at its module boundary, the variant facts and offer list come in as deps.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { fact, factsOf, pgid, vgid } from "./support/facts";
import type { VariantFacts } from "@/lib/variantFacts";
import type { Product } from "@/types";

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
vi.mock("@/db/queries", () => ({ readVariantFacts: async () => new Map() }));
vi.mock("@/db/fees", () => ({ getFeeTable: async () => FEES, readFeeTable: async () => FEES }));

const R = (n: number) => `gid://shopify/Return/${n}`;
const RL = (n: number) => `gid://shopify/ReturnLineItem/${n}`;
const FEES = { "*": [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }] };

/** Which order each return belongs to in Shopify (Return.order.id). */
const returnOwner = new Map<string, string>();
vi.mock("@/lib/settlement/facts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settlement/facts")>()),
  readReturnFacts: async (returnId: string) => ({
    ok: true,
    value: {
      orderGid: returnOwner.get(returnId) ?? "gid://shopify/Order/100",
      fulfillmentByReturnLine: new Map(
        Array.from({ length: 9 }, (_, i) => [RL(i + 1), `gid://shopify/FulfillmentLineItem/${i + 1}`] as [string, string])
      ),
    },
  }),
}));

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;

type Seed = {
  id: number;
  orderId?: string;
  variant?: number;
  returnId?: string | null;
  returnLine?: string | null;
  action?: string | null;
  credit?: boolean;
  price?: string;
};
async function seed(s: Seed) {
  const orderId = s.orderId ?? "100";
  await q(
    `INSERT INTO orders (id, order_number, shipping_country, shipping_zip) VALUES ($1, $2, 'Spain', '28013')
     ON CONFLICT DO NOTHING`,
    [orderId, `#${orderId}`]
  );
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
       quantity, changed, action, confirmed, return_id, return_line_item_id, refunded, credit)
     VALUES ($1, $2, $3, '1', 't', 'M', $4, $5, 1, false, $6, true, $7, $8, false, $9)`,
    [
      s.id, orderId, String(700 + s.id), String(s.variant ?? 11), s.price ?? "50.00",
      s.action === undefined ? "DEVOLUCIÓN" : s.action,
      s.returnId === undefined ? R(9) : s.returnId,
      s.returnLine === undefined ? RL(s.id) : s.returnLine,
      s.credit ?? false,
    ]
  );
}

/** A standing submission covering `productsorderId` on its current return line. */
async function submission(productsorderId: number, state: "accepted" | "reconciled" | "processing" | "failed") {
  const [s] = await q(
    `INSERT INTO return_submissions (email_locale, email_locale_basis, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
       charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
       owed_cents, residual_cents, provenance, accepted_at, processing_at, failed_at, failed_reason)
     VALUES ('es', 'order-record', '100', $1, 'refund', 'CORREOS', 0, 0, 0, 5000, 0, 5000, 0, 0, 5000, 0, 'legacy', now(), now(), now(), 'test')
     RETURNING id`,
    [state]
  );
  if (state !== "reconciled") {
    await q(
      `INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
         returned_cents, replacement_cents, pay_cents, stripe_funded_cents, return_line_item_id, carried_cents)
       VALUES ($1, $5, $2, $3, 1, 'DEVOLUCIÓN', 5000, 0, 5000, 0, $4, 5000)`,
      // A processing / failed submission carries no Shopify return line item yet.
      [s.id, productsorderId, String(700 + productsorderId), state === "accepted" ? RL(productsorderId) : null, state]
    );
  } else {
    await q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
       VALUES (gen_random_uuid(), $1, 'process_refund', $2, ARRAY[$3::int], '{}'::jsonb, 'done')`,
      [s.id, `money:${s.id}:${productsorderId}`, productsorderId]
    );
  }
}

const offered = (product: number, variant: number, price: string, grams: number): Product =>
  ({
    id: pgid(product), title: `P${product}`, status: "ACTIVE", handle: "", description: "",
    images: { edges: [] }, image: { src: "" },
    variants: { edges: [{ node: { id: vgid(variant), title: "M", price, inventoryQuantity: 1, grams } }] },
  }) as unknown as Product;

let facts: VariantFacts;
const reads: string[][] = [];
const deps = () => ({
  feeTable: async () => FEES,
  variantFacts: async (ids: string[]) => {
    reads.push(ids);
    return facts;
  },
  catalogue: async () => [offered(1, 11, "60.00", 400), offered(1, 12, "60.00", 400)],
});

async function census(orderId?: string) {
  const { legacyCensus } = await import("@/lib/settlement/legacyCensus");
  return legacyCensus(deps(), { orderId });
}

beforeAll(async () => {
  await env.ready;
});

beforeEach(async () => {
  await env.pg.exec(
    `DELETE FROM settlement_operations; DELETE FROM submission_lines; DELETE FROM return_submissions;
     DELETE FROM productsorder; DELETE FROM orders`
  );
  returnOwner.clear();
  reads.length = 0;
  facts = factsOf(fact(11, 1, { price: "60.00", grams: 400 }), fact(12, 1, { price: "60.00", grams: 400 }));
});

describe("legacyCensus — admission's own population, grouping and eligibility", () => {
  it("equal terms: one basket, both sides computed over the SAME rows, reported equal (still D4)", async () => {
    await seed({ id: 1 });
    await seed({ id: 2, variant: 12 });
    const c = await census();
    expect(c.exceptions).toEqual([]);
    expect(c.baskets).toHaveLength(1);
    expect(c.baskets[0]).toMatchObject({ orderId: "100", returnId: R(9), productsorderIds: [1, 2], tender: "refund" });
    expect(c.baskets[0].comparison.differs).toBe(false);
    expect(c.baskets[0].comparison.current).toMatchObject({ ok: true, terms: { grams: 800, netCents: 9500 } });
  });

  it("a return with one refund and one credit is ONE exception, legacy-mixed-tender — never two priced baskets", async () => {
    await seed({ id: 1 });
    await seed({ id: 2, variant: 12, credit: true });
    const c = await census();
    expect(c.baskets).toEqual([]);
    expect(c.exceptions).toEqual([{ orderId: "100", returnId: R(9), productsorderIds: [1, 2], held: "legacy-mixed-tender" }]);
    expect(reads).toEqual([]); // never valued
  });

  it("confirmed rows with no return line or no action stay visible, with admission's own holds", async () => {
    await seed({ id: 1, returnLine: null });
    await seed({ id: 2, returnId: null, returnLine: null });
    await seed({ id: 3, action: null });
    const c = await census();
    expect(c.baskets).toEqual([]);
    expect(c.exceptions).toEqual([
      { orderId: "100", returnId: R(9), productsorderIds: [1], held: "not-confirmed" },
      { orderId: "100", returnId: null, productsorderIds: [2], held: "not-confirmed" },
      { orderId: "100", returnId: R(9), productsorderIds: [3], held: "not-in-basket" },
    ]);
  });

  it("a return Shopify says belongs to another order is held as admission holds it", async () => {
    returnOwner.set(R(9), "gid://shopify/Order/555");
    await seed({ id: 1 });
    const c = await census();
    expect(c.baskets).toEqual([]);
    expect(c.exceptions).toEqual([
      { orderId: "100", returnId: R(9), productsorderIds: [1], held: "return-of-other-order:gid://shopify/Order/555" },
    ]);
  });

  it("rows an accepted submission or a standing reconciliation record covers are not in the census", async () => {
    await seed({ id: 1 });
    await seed({ id: 2, variant: 12 });
    await seed({ id: 3, returnId: R(10) });
    await submission(1, "accepted");
    await submission(3, "reconciled");
    const c = await census();
    expect(c.exceptions).toEqual([]);
    // Row 1's submission removes it from row 2's basket, exactly as admission does.
    expect(c.baskets.map((b) => b.productsorderIds)).toEqual([[2]]);
  });

  it("Rev 7.1 change 7: a row a processing or failed submission OWNS (by row id) is not in the census either", async () => {
    await seed({ id: 1 });
    await seed({ id: 2, variant: 12 });
    await seed({ id: 3, returnId: R(10) });
    await submission(1, "processing");
    await submission(3, "failed");
    const c = await census();
    expect(c.baskets.map((b) => b.productsorderIds)).toEqual([[2]]);
  });

  it("a basket V2 cannot value lists its hold and EVERY failing line, with stable ids", async () => {
    await seed({ id: 1, variant: 13 }); // not in Shopify
    await seed({ id: 2, variant: 12 });
    facts = factsOf(fact(12, 1, { price: "60.00", grams: null }));
    const c = await census();
    expect(c.exceptions).toEqual([]);
    expect(c.baskets[0].comparison.current).toEqual({
      ok: false,
      held: "unpriceable:original-absent",
      failures: [`1:original:original-absent:${vgid(13)}`, `2:original:weight-absent:${vgid(12)}`],
    });
    expect(c.baskets[0].comparison.differs).toBe(true);
  });

  it("baskets are per order and per Shopify return; --order narrows to one order", async () => {
    await seed({ id: 1 });
    await seed({ id: 2, returnId: R(10) });
    await seed({ id: 3, orderId: "200", returnId: R(11) });
    await seed({ id: 4, orderId: "200", returnId: R(9) }); // names order 100's return
    returnOwner.set(R(11), "gid://shopify/Order/200");
    const all = await census();
    expect(all.baskets.map((b) => [b.orderId, b.returnId, b.productsorderIds])).toEqual([
      ["100", R(9), [1]],
      ["100", R(10), [2]],
      ["200", R(11), [3]],
    ]);
    expect(all.exceptions).toEqual([
      { orderId: "200", returnId: R(9), productsorderIds: [4], held: "return-of-other-order:gid://shopify/Order/100" },
    ]);
    const narrowed = await census("200");
    expect(narrowed.baskets.map((b) => b.productsorderIds)).toEqual([[3]]);
    expect(narrowed.exceptions.map((e) => e.productsorderIds)).toEqual([[4]]);
  });

  it("writes nothing", async () => {
    await seed({ id: 1 });
    await census();
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 0 }]);
  });
});
