import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// R2 OWN / B3 (F4-1 T2): a productsorder row is held — portal edits and the
// cancellation's reset refuse it — when a submission owns it. An accepted
// submission owns it by the Shopify return line item both carry (unchanged);
// a processing or failed one owns it by the row id, because it has no Shopify
// return line item yet. Superseded and abandoned proposals own nothing.
// Real SQL in PGlite, against the real migrations.

const env = settlementDatabase();
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

/** The portal's edit, fenced exactly as orderScope's `editableLine` fences it. */
async function edit(rowId: number): Promise<boolean> {
  const { rowNotHeldBySettlement } = await import("@/lib/server/submissionScope");
  await env.db.execute(
    sql`UPDATE productsorder SET reason = 'edited' WHERE id = ${rowId} AND ${rowNotHeldBySettlement(sql`productsorder`)}`
  );
  return (await q("SELECT reason FROM productsorder WHERE id = $1", [rowId]))[0].reason === "edited";
}

/**
 * A submission that has not reached Shopify: its line and its row carry no
 * return line item, and the row is not confirmed — what the customer's paid
 * or free submit leaves before the lifecycle creates the Shopify return.
 */
async function beforeShopify(state: "processing" | "failed" | "superseded" | "abandoned") {
  const seeded = await seedSubmission(env.pg, { lines: [line(1, { returnLineItemId: null, fulfillmentLineItemId: null })], parcel: false });
  await q(
    `UPDATE productsorder SET confirmed = false, return_id = NULL, return_line_item_id = NULL, reason = NULL WHERE id = 1`
  );
  await q(
    `UPDATE return_submissions
        SET state = $2, accepted_at = NULL,
            processing_at = CASE WHEN $2 = 'processing' THEN now() END,
            failed_at = CASE WHEN $2 = 'failed' THEN now() END,
            failed_reason = CASE WHEN $2 = 'failed' THEN 'shopify-refused' END
      WHERE id = $1`,
    [seeded.id, state]
  );
  return seeded;
}

beforeAll(() => env.ready);
beforeEach(() => env.reset());

describe("rowNotHeldBySettlement (R2 OWN, B3)", () => {
  it("a processing submission's line holds its row, by row id", async () => {
    await beforeShopify("processing");
    expect(await edit(1)).toBe(false);
  });

  it("a failed submission's line holds its row, by row id", async () => {
    await beforeShopify("failed");
    expect(await edit(1)).toBe(false);
  });

  it("a superseded proposal holds nothing", async () => {
    await beforeShopify("superseded");
    expect(await edit(1)).toBe(true);
  });

  it("an abandoned proposal holds nothing", async () => {
    await beforeShopify("abandoned");
    expect(await edit(1)).toBe(true);
  });

  it("a processing submission holds only its own lines' rows", async () => {
    await beforeShopify("processing");
    await q(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
         quantity, changed, confirmed) VALUES (2, '100', 'li-2', 'p', 't', 'M', 'v', '10.00', 1, false, false)`
    );
    expect(await edit(2)).toBe(true);
  });

  describe("accepted, by the Shopify return line item (unchanged)", () => {
    it("holds the row that carries its return line item", async () => {
      await seedSubmission(env.pg);
      expect(await edit(1)).toBe(false);
    });

    it("does not hold a row whose return line item is gone (reset by a cancellation)", async () => {
      await seedSubmission(env.pg);
      await q("UPDATE productsorder SET return_line_item_id = NULL WHERE id = 1");
      expect(await edit(1)).toBe(true);
    });

    it("does not hold a row while a cancellation holds the submission", async () => {
      const seeded = await seedSubmission(env.pg);
      await q("UPDATE return_submissions SET holder = 'cancellation', holder_since = now() WHERE id = $1", [seeded.id]);
      expect(await edit(1)).toBe(true);
    });
  });
});
