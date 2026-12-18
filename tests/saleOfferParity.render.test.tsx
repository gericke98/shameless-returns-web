// @vitest-environment jsdom

// A sale on a DIFFERENT product, through the real offer projection (plan
// 2026-12-15 rev 4.5 F4), and one offer authority per variant (rev 4.5 F3).
//
// The catalogue is read by `getProducts()` itself, over the GraphQL-aware fake
// Shopify (tests/support/shopifyFake.ts), which answers ONLY the fields the
// query selects. So if `compareAtPrice` leaves db/queries.ts PRODUCT_FIELDS,
// the sale's compare-at comes back missing, is `unreadable`, and every surface
// refuses the line instead of showing these numbers.
//
// The customer paid 40.00 for a garment whose full price is 80.00 (depth ½,
// read directly: its product is DRAFT, outside the offer list). The
// replacement product is on sale today:
//   M: price 45.00, compare-at 100.00 → min(45.00, 100.00 × ½) = 45.00 (the sale wins)
//   L: price 70.00, compare-at 120.00 → min(70.00, 120.00 × ½) = 60.00 (the carried discount wins)
// Measured against the selling price instead of the compare-at, L would be 35.00.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { en } from "@/lib/i18n/en";
import { wizardWrapper } from "./support/wizard";
import { fakeShopifyFetch } from "./support/shopifyFake";
import { fact, factsOf } from "./support/facts";
import type { FeeTable } from "@/lib/fees";
import type { OrderAddressFields } from "@/lib/deliveryAddress";
import type { Product } from "@/types";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: {}, transact: async () => [], readQuery: async () => ({ rows: [] }) }))()));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {} }) }));
vi.mock("@/lib/i18n/context", () => ({ useT: () => en, useLocale: () => "en" }));
vi.mock("@/actions/lines", () => ({ setLineSelection: vi.fn(), clearLineSelection: vi.fn() }));

const vgid = (n: string) => `gid://shopify/ProductVariant/${n}`;
const R = "15296978026822";
const [M, L, S] = ["701", "702", "703"];
const weight = { inventoryItem: { measurement: { weight: { value: 400, unit: "GRAMS" } } } };

/** Shopify's product as the offer list reads it today: on sale. Every field it has; the query decides what comes back. */
const SHOPIFY = {
  products: {
    edges: [
      {
        node: {
          id: `gid://shopify/Product/${R}`,
          title: "Wide jeans",
          status: "ACTIVE",
          handle: "wide-jeans",
          description: "",
          vendor: "Shameless",
          images: { edges: [{ node: { url: "https://cdn.example/p.jpg" } }] },
          variants: {
            edges: [
              { node: { id: vgid(M), price: "45.00", compareAtPrice: "100.00", title: "M", inventoryQuantity: 4, ...weight } },
              { node: { id: vgid(L), price: "70.00", compareAtPrice: "120.00", title: "L", inventoryQuantity: 4, ...weight } },
              { node: { id: vgid(S), price: "50.00", compareAtPrice: null, title: "S", inventoryQuantity: 4, ...weight } },
            ],
          },
        },
      },
    ],
  },
};

const row = (over: Record<string, unknown>) =>
  ({
    lineItemId: "gid://shopify/LineItem/1",
    orderId: "13217168851270",
    quantity: 1,
    changed: true,
    reason: null,
    notes: null,
    new_variant_title: null,
    new_variant_id: null,
    confirmed: false,
    return_id: null,
    refunded: null,
    credit: null,
    return_line_item_id: null,
    transaction_id: null,
    transaction_amount: null,
    ...over,
  }) as never;

// Line A: exchanged into the sale product, its M saved.
const lineA = row({
  id: 1, productId: "999999999999999", title: "Original (DRAFT)", variant_title: "S", variant_id: "888888888888888",
  price: "40.00", action: "CAMBIO", new_variant_id: vgid(M), new_variant_title: "M",
});

/** What app/[id]/page.tsx reads directly: the original only (the sizes go through the offer projection). */
const DIRECT = factsOf(fact("888888888888888", "999999999999999", { price: "80.00", status: "DRAFT", title: "Original" }));

const EMPTY_TABLE: FeeTable = {};
const ORDER = {
  shippingName: "Ana Ruiz", shippingAddress1: "Calle Mayor 1", shippingAddress2: null, shippingZip: "28013",
  shippingCity: "Madrid", shippingProvince: "Madrid", shippingCountry: "ES", deliveryName: null, deliveryAddress1: null,
  deliveryAddress2: null, deliveryZip: null, deliveryCity: null, deliveryProvince: null, deliveryCountry: null,
} satisfies OrderAddressFields;

beforeEach(() => {
  vi.stubEnv("SHOPIFY_SHOP_URL", "https://shop.invalid");
  vi.stubEnv("SHOPIFY_ADMIN_TOKEN", "placeholder");
  vi.stubGlobal("fetch", fakeShopifyFetch(SHOPIFY));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function catalogue(): Promise<Product[]> {
  const { getProducts } = await import("@/db/queries");
  return getProducts();
}

async function renderPicker(items: unknown[], allProducts: Product[]) {
  const { FormProduct } = await import("@/app/[id]/components/dialogForm");
  return render(
    <FormProduct product={null} orderProduct={lineA} changed={false} setChanged={() => {}} onSuccess={() => {}} allProducts={allProducts} />,
    { wrapper: wizardWrapper({ items: items as never, allProducts, facts: DIRECT }) }
  );
}

const pick = (variantId: string) => {
  const size = document.querySelector('[name="newSize"]') as HTMLSelectElement;
  fireEvent.change(size, { target: { value: variantId } });
};

describe("a sale on a different product, through getProducts' real projection (rev 4.5 F4)", () => {
  it("summary, saved card and picker preview all show M at 45.00; the picker shows L at 60.00, measured against its compare-at", async () => {
    const allProducts = await catalogue();
    const replacement = allProducts[0];
    const { SummaryComponent } = await import("@/app/[id]/components/summary/summary");
    const { ProductLineClient } = await import("@/app/[id]/components/productLineClient");
    const { FeesProvider } = await import("@/app/[id]/feesContext");
    const wrapper = wizardWrapper({ items: [lineA], allProducts, facts: DIRECT });

    const summary = render(
      <FeesProvider table={EMPTY_TABLE} order={ORDER}>
        <SummaryComponent items={[lineA]} shipping={false} final={true} allProducts={allProducts} />
      </FeesProvider>,
      { wrapper }
    );
    await userEvent.setup().click(screen.getByText(en.summary.newProducts));
    const summaryText = summary.container.textContent ?? "";
    cleanup();

    const card = render(<ProductLineClient orderProduct={lineA} product={replacement} allProducts={allProducts} />, { wrapper });
    const cardText = card.container.textContent ?? "";
    cleanup();

    await renderPicker([lineA], allProducts);
    const previewText = document.body.textContent ?? "";

    for (const text of [summaryText, cardText, previewText]) {
      expect(text).toContain("€45.00");
      expect(text).not.toContain(en.valuation.lineUnpriceable);
      expect(text).not.toContain("€22.50"); // compare-at ignored: 45.00 × ½
    }

    pick(vgid(L));
    expect(document.body.textContent).toContain("€60.00");
    expect(document.body.textContent).not.toContain("€35.00"); // depth against the selling price
  });
});

describe("one offer authority per variant: the product the picker shows (rev 4.5 F3)", () => {
  it("a second read of the same product (another line's `newp`) never overrides the catalogue's sale for an unsaved size", async () => {
    const allProducts = await catalogue();
    // Line B returns a garment of the SAME product; the page read that product
    // for it separately, before the sale (no compare-at, L at 70.00).
    const staleRead = structuredClone(allProducts[0]);
    for (const edge of staleRead.variants.edges) edge.node.compareAtPrice = null;
    const lineB = row({
      id: 2, lineItemId: "gid://shopify/LineItem/2", productId: R, title: "Wide jeans", variant_title: "S",
      variant_id: S, price: "50.00", action: "DEVOLUCIÓN", changed: false, newp: staleRead,
    });

    await renderPicker([lineA, lineB], allProducts);
    pick(vgid(L));

    // The picker shows the catalogue's product: L at min(70.00, 120.00 × ½).
    expect(document.body.textContent).toContain("€60.00");
    expect(document.body.textContent).not.toContain("€35.00");
  });
});
