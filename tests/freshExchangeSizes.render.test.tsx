// @vitest-environment jsdom

// A fresh same-product exchange (Codex review of F1, finding 1). The dialog
// starts on the garment being returned, read by `getProduct`, and offers a
// size only when `isOfferedProduct` sees an ACTIVE product and Shopify shows stock (a display hint, FX decision 2). So
// the product reader must select `status`: the fake Shopify below answers
// ONLY the fields the real query selects, as GraphQL does, so a reader that
// forgets one hands the dialog the same broken shape it would in production.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/lib/i18n/en";
import { wizardWrapper } from "./support/wizard";
import { fakeShopifyFetch } from "./support/shopifyFake";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: {}, transact: async () => [], readQuery: async () => ({ rows: [] }) }))()));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {} }) }));
vi.mock("@/lib/i18n/context", () => ({ useT: () => en, useLocale: () => "en" }));
vi.mock("@/actions/lines", () => ({ setLineSelection: vi.fn(), clearLineSelection: vi.fn() }));

/** Shopify's product, with every field it has; the query decides what comes back. */
const SHOPIFY = {
  product: {
    id: "gid://shopify/Product/15296978026822",
    title: "Wide jeans",
    status: "ACTIVE",
    handle: "wide-jeans",
    description: "",
    vendor: "Shameless",
    images: { edges: [{ node: { url: "https://cdn.example/p.jpg" } }] },
    variants: {
      edges: [
        { node: { id: "gid://shopify/ProductVariant/1", price: "55.00", title: "S", inventoryQuantity: 4, inventoryItem: { measurement: { weight: { value: 400, unit: "GRAMS" } } } } },
        { node: { id: "gid://shopify/ProductVariant/2", price: "55.00", title: "M", inventoryQuantity: 0, inventoryItem: { measurement: { weight: { value: 400, unit: "GRAMS" } } } } },
        { node: { id: "gid://shopify/ProductVariant/3", price: "55.00", title: "L", inventoryQuantity: 2, inventoryItem: { measurement: { weight: { value: 400, unit: "GRAMS" } } } } },
      ],
    },
  },
};

const orderProduct = {
  id: 1,
  lineItemId: "gid://shopify/LineItem/1",
  orderId: "13217168851270",
  productId: "15296978026822",
  title: "Wide jeans",
  variant_title: "M",
  variant_id: "2",
  price: "55.00",
  quantity: 1,
  changed: false,
  action: "CAMBIO",
  reason: "TOO_SMALL",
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
} as never;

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

describe("a fresh same-product exchange", () => {
  it("offers the in-stock sizes of the product getProduct read, and only those", async () => {
    const { getProduct } = await import("@/db/queries");
    const { FormProduct } = await import("@/app/[id]/components/dialogForm");
    const product = await getProduct("15296978026822");

    render(
      <FormProduct
        product={product}
        orderProduct={orderProduct}
        changed={false}
        setChanged={() => {}}
        onSuccess={() => {}}
        allProducts={[]}
      />,
      { wrapper: wizardWrapper() }
    );

    const option = (size: string) => screen.getByRole("option", { name: size }) as HTMLOptionElement;
    expect([option("S").disabled, option("M").disabled, option("L").disabled]).toEqual([false, true, false]);
  });

  it("prices each size of a garment outside the offer list from its own facts, and nothing before a size is chosen", async () => {
    const { getProduct } = await import("@/db/queries");
    const { FormProduct } = await import("@/app/[id]/components/dialogForm");
    const product = await getProduct("15296978026822");
    // The page hands the wizard each line with the product it loaded (`newp`);
    // the offer list (allProducts) does not have this garment.
    const lineWithProduct = { ...(orderProduct as object), newp: product } as never;

    const { container } = render(
      <FormProduct
        product={product}
        orderProduct={orderProduct}
        changed={false}
        setChanged={() => {}}
        onSuccess={() => {}}
        allProducts={[]}
      />,
      { wrapper: wizardWrapper({ items: [lineWithProduct] }) }
    );

    const text = () => container.textContent ?? "";
    // No size chosen: no price, and no "choose again" note either.
    expect(text()).not.toMatch(/€\d/);
    expect(text()).not.toContain(en.valuation.lineReselect);

    const select = container.querySelector('[name="newSize"]') as HTMLSelectElement;
    for (const size of ["S", "L"]) {
      const option = [...select.options].find((o) => o.textContent === size)!;
      fireEvent.change(select, { target: { value: option.value } });
      // A same-product size: exactly the returned line total, from the facts.
      expect(text()).toContain("€55.00");
      expect(text()).not.toContain(en.valuation.lineReselect);
    }
  });
});
