import { describe, expect, it } from "vitest";
import { variantGid } from "@/lib/shopifyIds";

// `productsorder` stores the two variant columns in DIFFERENT shapes:
//
//   variant_id      55904239812934                                  (bare)
//   new_variant_id  gid://shopify/ProductVariant/55904239845702      (GID)
//
// Nothing enforces that, and every builder that wrapped `new_variant_id` in a
// GID prefix produced a double-prefixed id that Shopify rejects outright:
//
//   Invalid global id 'gid://shopify/ProductVariant/gid://shopify/ProductVariant/55904239845702'
//
// That is why not one of the 259 exchange lines in the table has ever had a
// stock hold placed against it. This helper is the single place that decides
// what a variant id looks like, and it is idempotent so it cannot matter which
// shape a column happens to hold.

describe("variantGid", () => {
  it("wraps a bare numeric id", () => {
    expect(variantGid("55904239812934")).toBe(
      "gid://shopify/ProductVariant/55904239812934"
    );
  });

  it("leaves an id that is already a GID alone", () => {
    expect(variantGid("gid://shopify/ProductVariant/55904239845702")).toBe(
      "gid://shopify/ProductVariant/55904239845702"
    );
  });

  it("is idempotent", () => {
    const once = variantGid("55904239845702");
    expect(variantGid(once)).toBe(once);
    expect(variantGid(variantGid(once))).toBe(once);
  });

  it("repairs an already double-prefixed id", () => {
    // Exactly the string that went to Shopify for order #310741.
    expect(
      variantGid(
        "gid://shopify/ProductVariant/gid://shopify/ProductVariant/55904239845702"
      )
    ).toBe("gid://shopify/ProductVariant/55904239845702");
  });

  it("accepts a number", () => {
    expect(variantGid(55904239812934)).toBe(
      "gid://shopify/ProductVariant/55904239812934"
    );
  });

  it("returns null for anything it cannot resolve", () => {
    // Null rather than a malformed id: one bad line must never be able to fail
    // the mutation for every OTHER line in the same submission.
    for (const bad of [null, undefined, "", "   ", "not-an-id", "gid://shopify/Product/123", "gid://shopify/ProductVariant/"]) {
      expect(variantGid(bad as any)).toBeNull();
    }
  });

  it("trims surrounding whitespace", () => {
    expect(variantGid("  55904239812934 ")).toBe(
      "gid://shopify/ProductVariant/55904239812934"
    );
  });
});

describe("productGid", () => {
  it("builds the same GID from a bare id, a GID, or a double-prefixed GID", async () => {
    const { productGid } = await import("@/lib/shopifyIds");
    const gid = "gid://shopify/Product/15296978026822";
    expect(productGid("15296978026822")).toBe(gid);
    expect(productGid(15296978026822)).toBe(gid);
    expect(productGid(gid)).toBe(gid);
    expect(productGid(`gid://shopify/Product/${gid}`)).toBe(gid);
  });

  it("refuses what is not a product id", async () => {
    const { productGid } = await import("@/lib/shopifyIds");
    for (const bad of [null, undefined, "", "0x1", "gid://shopify/ProductVariant/1"]) expect(productGid(bad)).toBeNull();
  });
});

describe("orderIdOfGid", () => {
  it("reads the bare order id our rows store out of exactly gid://shopify/Order/<digits>", async () => {
    const { orderIdOfGid } = await import("@/lib/shopifyIds");
    expect(orderIdOfGid("gid://shopify/Order/6123456789")).toBe("6123456789");
  });

  it("refuses everything else: a bare id, an order name, another resource, a double prefix, junk", async () => {
    const { orderIdOfGid } = await import("@/lib/shopifyIds");
    for (const bad of [null, undefined, "", "6123456789", "#310741", "gid://shopify/Product/1", "gid://shopify/Order/", "gid://shopify/Order/12a", " gid://shopify/Order/1", "gid://shopify/Order/gid://shopify/Order/1"]) {
      expect(orderIdOfGid(bad)).toBeNull();
    }
  });
});
