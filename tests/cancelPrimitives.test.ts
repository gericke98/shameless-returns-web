import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { vid, vsub } from "./support/verified";
import { confirmClaimedCancel, heldByConfirmedCancel } from "./support/cancelCommand";

// The cancellation primitives, moved out of the "use server" db/queries.ts into
// lib/submissionCancellation.ts (S2 plan L2). The reset now runs as SQL inside
// the cancellation's final transaction, so it is tested against the real
// migrations in PGlite rather than against a mocked query builder.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});

const env = settlementDatabase();
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: env.db, transact: env.transact, readQuery: env.readQuery }))()));

let shopifyBody = "";
const shopifyResponse = { value: { data: { returnCancel: { return: { id: "gid://x" }, userErrors: [] } } } };

global.fetch = (async (_url: string, init: any) => {
  shopifyBody = String(init.body);
  return { json: async () => shopifyResponse.value };
}) as any;

beforeAll(() => env.ready);

beforeEach(async () => {
  await env.reset();
  shopifyBody = "";
  shopifyResponse.value = { data: { returnCancel: { return: { id: "gid://x" }, userErrors: [] } } };
  process.env.SHOPIFY_ADMIN_TOKEN = "token";
  process.env.SHOPIFY_SHOP_URL = "https://shop.myshopify.com";
});

describe("cancelShopifyReturn", () => {
  it("sends returnCancel for that return id", async () => {
    const { cancelShopifyReturn } = await import("@/lib/submissionCancellation");

    const result = await cancelShopifyReturn("gid://shopify/Return/1");

    expect(shopifyBody).toContain("returnCancel");
    expect(shopifyBody).toContain("gid://shopify/Return/1");
    expect(result.success).toBe(true);
  });

  it("sends the id as a GraphQL variable, never interpolated into the document", async () => {
    // Passing the raw id anywhere near the mutation string is the exact
    // injection pattern `createReturn`'s comment warns against — a document
    // that cancels a return being built from unescaped customer-reachable
    // input. `variables.id` is the only place it's allowed to appear.
    const { cancelShopifyReturn } = await import("@/lib/submissionCancellation");

    await cancelShopifyReturn("gid://shopify/Return/1");

    const parsed = JSON.parse(shopifyBody);
    expect(parsed.variables.id).toBe("gid://shopify/Return/1");
    expect(parsed.query).not.toContain("gid://shopify/Return/1");
  });

  it("reports failure on userErrors rather than throwing", async () => {
    // The caller has already cancelled Amphora and cannot undo it, so it needs
    // a value it can act on, not an exception mid-chain.
    shopifyResponse.value = {
      data: { returnCancel: { return: null, userErrors: [{ field: "id", message: "nope" }] } },
    } as any;
    const { cancelShopifyReturn } = await import("@/lib/submissionCancellation");

    const result = await cancelShopifyReturn("gid://shopify/Return/1");

    expect(result.success).toBe(false);
  });

  it("reports failure instead of throwing when the Shopify env vars are missing", async () => {
    // createSession() throws synchronously when these are unset. By the time
    // this function runs, the caller has already cancelled the Amphora return
    // and cannot undo that — an escaping throw here strands the customer with
    // no return and no refund, instead of a failure a caller can act on.
    delete process.env.SHOPIFY_ADMIN_TOKEN;
    delete process.env.SHOPIFY_SHOP_URL;
    const { cancelShopifyReturn } = await import("@/lib/submissionCancellation");

    await expect(cancelShopifyReturn("gid://shopify/Return/1")).resolves.toMatchObject({
      success: false,
    });
  });
});

const row = async (id: number) => (await env.pg.query<any>("SELECT * FROM productsorder WHERE id = $1", [id])).rows[0];

// R3 / §5: the cancellation's final transaction frees ONLY the cancelled
// submission's lines (those its submission_lines reference) and never writes
// the order row, which is frozen at cutover.
describe("finishCancellation frees the cancelled submission's lines", () => {
  async function twoOnOneOrder() {
    const { seedSubmission } = await import("./support/settlementSeed");
    const { line } = await import("./support/planFixtures");
    const a = await seedSubmission(env.pg, { lines: [line(1), line(2)], parcel: { received: "none" } });
    const b = await seedSubmission(env.pg, { lines: [line(3)], parcel: { received: "none" } });
    await env.pg.exec(`
      UPDATE productsorder SET changed = true, reason = 'size', notes = 'n', new_variant_title = 'L',
                               new_variant_id = 'gid://shopify/ProductVariant/9' WHERE id = 1;
      UPDATE productsorder SET refunded = true WHERE id = 2;
      UPDATE orders SET locator = 'PK1', carrier = 'UPS', return_method = 'SELF', stripe_payment_intent = 'pi_1' WHERE id = '100';`);
    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    expect(await claimForCancellation(vsub("100", a.id))).toBe("claimed");
    return { a, b };
  }
  const finish = async (id: string) =>
    (await import("@/lib/server/submissionScope")).finishCancellation(vid("100"), [vsub("100", id)], await confirmClaimedCancel(env.pg as any, id));

  it("clears its lines' confirmation, Shopify return ids, selections and exchange flag; keeps `refunded`", async () => {
    const { a } = await twoOnOneOrder();
    await finish(a.id);
    for (const id of [1, 2]) {
      expect(await row(id)).toMatchObject({
        confirmed: false, return_id: null, return_line_item_id: null, changed: false,
        action: null, reason: null, notes: null, new_variant_id: null, new_variant_title: null,
      });
    }
    // The permanent record that a garment was settled.
    expect((await row(2)).refunded).toBe(true);
  });

  it("leaves another live submission's lines on the same order untouched", async () => {
    const { a } = await twoOnOneOrder();
    await finish(a.id);
    expect(await row(3)).toMatchObject({ confirmed: true, return_id: "gid://shopify/Return/1" });
  });

  it("R3: a confirmed row no submission references (not this cancel's) is untouched", async () => {
    const { a } = await twoOnOneOrder();
    await env.pg.exec(`
      INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity,
        changed, action, confirmed, return_id, return_line_item_id)
      VALUES (9, '100', 'li-9', 'p', 't', 'M', 'v', '10.00', 1, false, 'DEVOLUCIÓN', true,
              'gid://shopify/Return/9', 'gid://shopify/ReturnLineItem/9')`);
    await finish(a.id);
    expect(await row(9)).toMatchObject({ confirmed: true, return_id: "gid://shopify/Return/9", action: "DEVOLUCIÓN" });
  });

  it("never writes the order row", async () => {
    const { a } = await twoOnOneOrder();
    await finish(a.id);
    expect((await env.pg.query<any>("SELECT locator, carrier, return_method, stripe_payment_intent FROM orders WHERE id = '100'")).rows[0]).toEqual({
      locator: "PK1", carrier: "UPS", return_method: "SELF", stripe_payment_intent: "pi_1",
    });
  });
});

describe("finishCancellation — the parcel goes with the submission (Codex F5)", () => {
  it("a sole-parcel cancel cancels the shipment and the registration atomically, freeing the rows for a later return", async () => {
    const { seedSubmission } = await import("./support/settlementSeed");
    const { line } = await import("./support/planFixtures");
    const { vsub } = await import("./support/verified");
    const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
    const s = await seedSubmission(env.pg as any, { lines: [line(1)] });
    const command = await heldByConfirmedCancel(env.pg as any, s.id);
    await (await import("@/lib/server/submissionScope")).finishCancellation(vid("100"), [vsub("100", s.id)], command);
    expect(await q(`SELECT state FROM return_submissions WHERE id = $1`, [s.id])).toEqual([{ state: "cancelled" }]);
    expect((await q(`SELECT cancelled_at FROM return_shipments WHERE submission_id = $1`, [s.id]))[0].cancelled_at).not.toBeNull();
    expect(await q(`SELECT state FROM parcel_registrations WHERE id = $1`, [s.registrationId])).toEqual([{ state: "cancelled" }]);
    expect(await q(`SELECT registration_state FROM parcel_lines WHERE productsorder_id = 1`)).toEqual([{ registration_state: "cancelled" }]);
    // A later return of the same row gets its own live parcel.
    await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin) VALUES ('es', 'order-record', '77777777-7777-4777-8777-777777777777', '100', 'lifecycle')`);
    await q(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
               shopify_return_line_item_id, sku, quantity, source)
             VALUES ('77777777-7777-4777-8777-777777777777', 'live', '100', 1, NULL, 'rli-new', 'SKU-1', 1, 'checked_request')`);
  });
});
