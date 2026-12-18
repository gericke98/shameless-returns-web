// V1 / R1: the exact-variant reader. Shopify is faked with a GraphQL-aware
// fake that answers ONLY the fields the query selects (tests/support/
// shopifyFake.ts), so a reader that forgets a field sees it missing, as in
// production.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeShopifyNodes } from "./support/shopifyFake";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({ default: {}, transact: async () => [], readQuery: async () => ({ rows: [] }) })
);

const V = (n: number | string) => `gid://shopify/ProductVariant/${n}`;
const P = (n: number | string) => `gid://shopify/Product/${n}`;

/** A ProductVariant as Shopify holds it, with more fields than any query selects. */
function variant(
  n: number,
  product: number,
  opts: { status?: string; price?: string | null; compareAt?: unknown; omitCompareAt?: boolean; weight?: { value: number; unit: string } | null } = {}
) {
  return {
    id: V(n),
    title: `size ${n}`,
    sku: `SKU-${n}`,
    price: opts.price === undefined ? "55.00" : opts.price,
    ...(opts.omitCompareAt ? {} : { compareAtPrice: opts.compareAt === undefined ? null : opts.compareAt }),
    inventoryQuantity: 3,
    product: { id: P(product), status: opts.status ?? "ACTIVE", title: `Product ${product}`, vendor: "Shameless" },
    inventoryItem: {
      measurement: { weight: opts.weight === undefined ? { value: 400, unit: "GRAMS" } : opts.weight },
    },
  };
}

beforeEach(() => {
  vi.stubEnv("SHOPIFY_SHOP_URL", "https://shop.invalid");
  vi.stubEnv("SHOPIFY_ADMIN_TOKEN", "placeholder");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function reader() {
  return (await import("@/db/queries")).readVariantFacts;
}

describe("readVariantFacts", () => {
  it("resolves DRAFT and ARCHIVED variants, with price, product, status and grams", async () => {
    const shop = fakeShopifyNodes({
      [V(1)]: variant(1, 10, { status: "DRAFT", weight: { value: 0.9, unit: "KILOGRAMS" } }),
      [V(2)]: variant(2, 20, { status: "ARCHIVED", price: "72.00" }),
    });
    vi.stubGlobal("fetch", shop.fetch);
    const facts = await (await reader())(["1", V(2)]);
    expect(facts.get(V(1))!).toEqual({
      kind: "found",
      variantGid: V(1),
      productGid: P(10),
      status: "DRAFT",
      priceCents: 5500,
      compareAt: { kind: "none" },
      grams: 900,
      productTitle: "Product 10",
    });
    expect(facts.get(V(2))!).toMatchObject({ kind: "found", status: "ARCHIVED", priceCents: 7200, grams: 400 });
  });

  it("bare ids and GIDs collapse to one canonical id, asked once", async () => {
    const shop = fakeShopifyNodes({ [V(7)]: variant(7, 70) });
    vi.stubGlobal("fetch", shop.fetch);
    const facts = await (await reader())(["7", V(7), `gid://shopify/ProductVariant/${V(7)}`]);
    expect([...facts.keys()]).toEqual([V(7)]);
    expect(shop.calls).toEqual([[V(7)]]);
  });

  it("an id that is not a variant id is `invalid`, never sent and never dropped", async () => {
    const shop = fakeShopifyNodes({ [V(1)]: variant(1, 10) });
    vi.stubGlobal("fetch", shop.fetch);
    const facts = await (await reader())(["1", "gid://shopify/Product/5", "abc"]);
    expect(facts.get("gid://shopify/Product/5")!).toEqual({ kind: "invalid", id: "gid://shopify/Product/5" });
    expect(facts.get("abc")!).toEqual({ kind: "invalid", id: "abc" });
    expect(shop.calls).toEqual([[V(1)]]);
  });

  it("blank, whitespace and reserved-name ids stay explicit `invalid` entries; null is no id at all", async () => {
    const shop = fakeShopifyNodes({});
    vi.stubGlobal("fetch", shop.fetch);
    const facts = await (await reader())(["", "   ", null, undefined, "__proto__", "toString", "constructor"]);
    expect([...facts.keys()]).toEqual(["", "   ", "__proto__", "toString", "constructor"]);
    for (const id of ["", "   ", "__proto__", "toString", "constructor"]) {
      expect(facts.get(id)).toEqual({ kind: "invalid", id });
    }
    // Nothing was sent to Shopify: none of these is a variant id.
    expect(shop.calls).toEqual([]);
  });

  it("a null node is `absent`", async () => {
    vi.stubGlobal("fetch", fakeShopifyNodes({}).fetch);
    expect((await (await reader())(["404"])).get(V(404))).toEqual({ kind: "absent", variantGid: V(404) });
  });

  it("matches by the returned GID, not by position (reordered nodes)", async () => {
    vi.stubGlobal("fetch", async (_u: unknown, init?: { body?: string }) => {
      const { variables } = JSON.parse(String(init?.body));
      const nodes = [...variables.ids].reverse().map((id: string) =>
        id === V(1) ? { id: V(1), price: "10.00", product: { id: P(1), status: "ACTIVE", title: "a" }, inventoryItem: null }
                    : { id: V(2), price: "20.00", product: { id: P(2), status: "ACTIVE", title: "b" }, inventoryItem: null }
      );
      return new Response(JSON.stringify({ data: { nodes } }));
    });
    const facts = await (await reader())(["1", "2"]);
    expect(facts.get(V(1))!).toMatchObject({ priceCents: 1000, productGid: P(1), grams: null });
    expect(facts.get(V(2))!).toMatchObject({ priceCents: 2000, productGid: P(2) });
  });

  it("compareAtPrice is read through the one money parser, tri-state (rev 4.1 #4, rev 4.3 #1)", async () => {
    const shop = fakeShopifyNodes({
      [V(1)]: variant(1, 10, { compareAt: null }),
      [V(2)]: variant(2, 20, { compareAt: "72.00" }),
      [V(3)]: variant(3, 30, { compareAt: "72.5" }),
      [V(4)]: variant(4, 40, { compareAt: "-1.00" }),
      [V(5)]: variant(5, 50, { compareAt: "72.005" }),
      [V(6)]: variant(6, 60, { compareAt: "abc" }),
      [V(7)]: variant(7, 70, { omitCompareAt: true }),
    });
    vi.stubGlobal("fetch", shop.fetch);
    const facts = await (await reader())(["1", "2", "3", "4", "5", "6", "7"]);
    const compareAt = (n: number) => (facts.get(V(n)) as any).compareAt;
    expect(compareAt(1)).toEqual({ kind: "none" });
    expect(compareAt(2)).toEqual({ kind: "cents", cents: 7200 });
    expect(compareAt(3)).toEqual({ kind: "cents", cents: 7250 });
    // Negative, more than 2 decimals, malformed, or the field omitted: unreadable — never a number guessed.
    for (const n of [4, 5, 6, 7]) expect(compareAt(n)).toEqual({ kind: "unreadable" });
  });

  it("price goes through the same parser: a malformed, negative or 3-decimal price is no price", async () => {
    const shop = fakeShopifyNodes({
      [V(1)]: variant(1, 10, { price: "55.005" }),
      [V(2)]: variant(2, 20, { price: "-5.00" }),
      [V(3)]: variant(3, 30, { price: "55.5" }),
    });
    vi.stubGlobal("fetch", shop.fetch);
    const facts = await (await reader())(["1", "2", "3"]);
    expect(facts.get(V(1))!).toMatchObject({ priceCents: null });
    expect(facts.get(V(2))!).toMatchObject({ priceCents: null });
    expect(facts.get(V(3))!).toMatchObject({ priceCents: 5550 });
  });

  it("price and weight are each nullable on their own", async () => {
    vi.stubGlobal(
      "fetch",
      fakeShopifyNodes({
        [V(1)]: variant(1, 10, { price: null }),
        [V(2)]: variant(2, 20, { weight: null }),
        [V(3)]: variant(3, 30, { weight: { value: 1, unit: "STONES" } }),
      }).fetch
    );
    const facts = await (await reader())(["1", "2", "3"]);
    expect(facts.get(V(1))!).toMatchObject({ priceCents: null, grams: 400 });
    expect(facts.get(V(2))!).toMatchObject({ priceCents: 5500, grams: null });
    expect(facts.get(V(3))!).toMatchObject({ grams: null });
  });

  it("converts every unit Shopify can report", async () => {
    vi.stubGlobal(
      "fetch",
      fakeShopifyNodes({
        [V(1)]: variant(1, 1, { weight: { value: 900, unit: "GRAMS" } }),
        [V(2)]: variant(2, 1, { weight: { value: 1, unit: "POUNDS" } }),
        [V(3)]: variant(3, 1, { weight: { value: 1, unit: "OUNCES" } }),
      }).fetch
    );
    const facts: any = await (await reader())(["1", "2", "3"]);
    expect(facts.get(V(1))!.grams).toBe(900);
    expect(facts.get(V(2))!.grams).toBeCloseTo(453.59237);
    expect(facts.get(V(3))!.grams).toBeCloseTo(28.349523125);
  });

  it("batches within the cost limit and resolves ids beyond any catalogue page", async () => {
    const byGid: Record<string, unknown> = {};
    const ids: string[] = [];
    for (let n = 1; n <= 260; n++) {
      byGid[V(n)] = variant(n, 1000 + n);
      ids.push(String(n));
    }
    const shop = fakeShopifyNodes(byGid);
    vi.stubGlobal("fetch", shop.fetch);
    const facts = await (await reader())(ids);
    expect(shop.calls.map((c) => c.length)).toEqual([100, 100, 60]);
    expect(facts.get(V(260))!).toMatchObject({ kind: "found", productGid: P(1260) });
  });

  it("a failure in a second batch throws; no partial map", async () => {
    const byGid: Record<string, unknown> = {};
    const ids = Array.from({ length: 150 }, (_, i) => {
      byGid[V(i + 1)] = variant(i + 1, 1);
      return String(i + 1);
    });
    const shop = fakeShopifyNodes(byGid);
    let call = 0;
    vi.stubGlobal("fetch", async (u: unknown, init?: { body?: string }) =>
      ++call === 2 ? new Response("boom", { status: 502 }) : shop.fetch(u, init)
    );
    const { VariantFactsUnreadable } = await import("@/lib/variantFacts");
    await expect((await reader())(ids)).rejects.toBeInstanceOf(VariantFactsUnreadable);
  });

  it("a GraphQL error throws", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ errors: [{ message: "Access denied" }] })));
    await expect((await reader())(["1"])).rejects.toThrow(/unreadable/);
  });

  it.each<[string, (ids: string[]) => unknown[]]>([
    ["a node never requested", (ids) => [...ids.slice(1).map((): unknown => null), variant(99, 1)]],
    ["a duplicate GID", (ids) => ids.map(() => variant(1, 1))],
    ["a malformed node", (ids) => ids.map(() => ({ id: V(1), price: "1.00" }))],
    ["an incomplete list", (ids) => ids.slice(1).map(() => null)],
  ])("%s makes the whole read unreadable", async (_name, nodesFor) => {
    vi.stubGlobal("fetch", async (_u: unknown, init?: { body?: string }) => {
      const { variables } = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ data: { nodes: nodesFor(variables.ids) } }));
    });
    await expect((await reader())(["1", "2"])).rejects.toThrow(/unreadable/);
  });
});
