import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { configureShopify } from "./support/serviceEnv";

// Review F5: the armed auto-approve run admits the FIRST lines of an order
// that fit the cap, in the order getOrdersWithUnsettledReturns returns them.
// That order is productsorder id ascending, decided by the query — never by
// the order Postgres happens to return the join in. Real SQL in PGlite.

configureShopify();
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  })
);

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;

beforeAll(() => env.ready);
beforeEach(() => env.reset());

describe("getOrdersWithUnsettledReturns — line order (review F5)", () => {
  it("returns each order's confirmed lines by productsorder id ascending, whatever order they were written in", async () => {
    await q(`INSERT INTO orders (id, order_number) VALUES ('500', '#500')`);
    for (const id of [30, 10, 20]) {
      await q(
        `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity,
           changed, action, confirmed, refunded)
         VALUES ($1, '500', 'li', 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, false)`,
        [id]
      );
    }
    // Rewrite the first-written row so its physical position moves too.
    await q(`UPDATE productsorder SET title = 'u' WHERE id = 10`);

    const { getOrdersWithUnsettledReturns } = await import("@/db/queries");
    const orders = await getOrdersWithUnsettledReturns();

    expect(orders.map((o) => [o.id, o.products.map((p) => p.id)])).toEqual([["500", [10, 20, 30]]]);
  });
});
