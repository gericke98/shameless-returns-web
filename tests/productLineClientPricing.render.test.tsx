// @vitest-environment jsdom

// Round 1 fix (R15): tests/returnMethodThreading.render.test.tsx exercises
// LastWindow end-to-end but its fixture item has no `newp`, so
// ProductLineClient's "chosen replacement" card — the one whose price
// changed in this task (productLineClient.tsx's ProductInfo, R8) — was never
// actually rendered by any test. This proves it directly: a cross-product
// exchange line renders the PAID-ratio price via formatEuros, not the
// replacement's raw catalogue list price.

import { describe, expect, it, vi } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import { afterEach } from "vitest";
import { ProductLineClient } from "@/app/[id]/components/productLineClient";
import { en } from "@/lib/i18n/en";
import type { Product } from "@/types";
import { wizardWrapper } from "./support/wizard";
import type { ConfirmedAmount } from "@/lib/confirmedAmounts";
import type { VariantFacts } from "@/lib/variantFacts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {} }) }));
vi.mock("@/lib/i18n/context", () => ({
  useT: () => en,
  useLocale: () => "en",
}));

// ProductLineClient statically imports FormProduct from ./dialogForm, which
// imports actions/lines -> db/drizzle.ts. That throws at import time
// without a live DATABASE_URL, so it must be stubbed even though this test
// never opens the dialog. Same stub as returnMethodThreading.render.test.tsx.
vi.mock("@/actions/lines", () => ({
  setLineSelection: vi.fn(),
  clearLineSelection: vi.fn(),
}));

const vgid = (n: string) => `gid://shopify/ProductVariant/${n}`;

function product(id: string, variants: { id: string; price: string }[]): Product {
  return {
    id: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    status: "ACTIVE",
    handle: `p${id}`,
    description: "",
    images: { edges: [] },
    image: { src: "/placeholder.jpg" },
    variants: {
      edges: variants.map((v) => ({
        node: {
          id: vgid(v.id),
          price: v.price,
          title: v.id,
          compareAtPrice: null,
          inventoryQuantity: 5,
          grams: 400,
        },
      })),
    },
  };
}

// Original garment: bought at 42.75 against a 55.00 list (ratio 0.7773).
// Replacement is a DIFFERENT product listing 69.00 — a cross-product
// exchange, so the same-product short-circuit in replacementPriceForVariant
// cannot fire and the customer's own discount ratio must be applied:
// round2(69.00 * (42.75 / 55.00)) = 53.63. The bug this task fixes rendered
// the raw 69.00 here instead.
const ORIGINAL = product("15296978026822", [
  { id: "55598268973382", price: "55.00" },
]);
const REPLACEMENT = product("14958568177990", [
  { id: "54623384437062", price: "69.00" },
]);
const ALL_PRODUCTS = [ORIGINAL, REPLACEMENT];

const orderProduct = {
  id: 1,
  lineItemId: "gid://shopify/LineItem/1",
  orderId: "13217168851270",
  productId: "15296978026822",
  title: "P15296978026822",
  variant_title: "S",
  variant_id: "55598268973382",
  price: "42.75",
  quantity: 1,
  changed: true,
  action: "CAMBIO",
  reason: null,
  notes: null,
  new_variant_title: "M",
  new_variant_id: vgid("54623384437062"),
  confirmed: false,
  return_id: null,
  refunded: null,
  credit: null,
  return_line_item_id: null,
  transaction_id: null,
  transaction_amount: null,
} as never;

afterEach(() => {
  cleanup();
});

describe("ProductLineClient — the chosen-replacement card", () => {
  it("shows the customer's own discount ratio applied to the replacement, not its catalogue list price", () => {
    const { container } = render(
      <ProductLineClient
        orderProduct={orderProduct}
        product={ORIGINAL}
        allProducts={ALL_PRODUCTS}
      />,
      { wrapper: wizardWrapper({ items: [orderProduct], allProducts: ALL_PRODUCTS }) }
    );

    // The replacement's price/title span renders three sibling text nodes
    // ("M", " - ", "€53.63"), so a plain getByText("€53.63") never matches —
    // RTL matches an element's whole normalised textContent, and this
    // element's is "M - €53.63". Assert on the rendered text directly.
    //
    // "42.75" -> 53.63 against a 69.00 list, formatEuros-formatted, matching
    // the format the price directly above it already uses in the same card.
    expect(container.textContent).toContain("€53.63");

    // Neither the raw list price nor its old un-formatted rendering
    // ("69.00 €") is on screen.
    expect(container.textContent).not.toContain("€69.00");
    expect(container.textContent).not.toMatch(/69\.00\s*€/);
  });
});

describe("ProductLineClient — what a line shows when it has no live price", () => {
  const card = (line: Record<string, unknown>, confirmedAmounts: Record<number, ConfirmedAmount> = {}, allProducts = ALL_PRODUCTS) =>
    render(<ProductLineClient orderProduct={line as never} product={ORIGINAL} allProducts={allProducts} />, {
      wrapper: wizardWrapper({ items: [line as never], allProducts, confirmedAmounts }),
    }).container.textContent ?? "";

  const confirmed = { ...(orderProduct as object), confirmed: true };

  it("a confirmed row shows the amount its portal agreement persisted, never today's price", () => {
    const text = card(confirmed, { 1: { kind: "agreed", returnedCents: 4275, replacementCents: 4999 } });
    expect(text).toContain("€49.99");
    expect(text).not.toContain("€53.63");
  });

  it("a confirmed row settled by an operator says so and shows no replacement amount", () => {
    const text = card(confirmed, { 1: { kind: "operator-settled" } });
    expect(text).toContain(en.valuation.settledByOperator);
    expect(text).not.toContain("€53.63");
  });

  it("a confirmed legacy row with no submission says the amount is unavailable; it is never revalued", () => {
    const text = card(confirmed);
    expect(text).toContain(en.valuation.amountUnavailable);
    expect(text).not.toContain("€53.63");
  });

  it("a selected line whose original is not in the facts says why, and shows no price", () => {
    const text = card(orderProduct as never, {}, [REPLACEMENT]);
    expect(text).toContain(en.valuation.lineUnpriceable);
    expect(text).not.toContain("€53.63");
    expect(text).not.toContain("€69.00");
  });
});

describe("ProductLineClient — a confirmed line's amounts come from the record, not the catalogue (rev 3.1 #2)", () => {
  /** Both card instances: the list card, and the dialog's card once it is opened. */
  const both = (
    line: Record<string, unknown>,
    opts: { amounts?: Record<number, ConfirmedAmount>; allProducts?: Product[]; product?: Product | null; facts?: VariantFacts } = {}
  ) => {
    const allProducts = opts.allProducts ?? ALL_PRODUCTS;
    const view = render(
      <ProductLineClient
        orderProduct={line as never}
        product={opts.product === undefined ? ORIGINAL : opts.product}
        allProducts={allProducts}
      />,
      { wrapper: wizardWrapper({ items: [line as never], allProducts, confirmedAmounts: opts.amounts ?? {}, facts: opts.facts }) }
    );
    const listCard = view.container.textContent ?? "";
    fireEvent.click(view.container.querySelector("button")!);
    // The dialog's own card (ProductInfo), not its picker form below it.
    const dialogCard = document.querySelector('[role="dialog"] .gap-1.items-start');
    expect(dialogCard).not.toBeNull();
    return { listCard, dialogCard: dialogCard!.textContent ?? "" };
  };

  const confirmed = (o: Record<string, unknown>) => ({ ...(orderProduct as object), confirmed: true, ...o });

  it("a confirmed refund shows its persisted returned total, not the stored unit price", () => {
    const line = confirmed({ action: "DEVOLUCION", changed: false, new_variant_id: null, new_variant_title: null });
    const { listCard, dialogCard } = both(line, { amounts: { 1: { kind: "agreed", returnedCents: 4000, replacementCents: 0 } } });
    for (const text of [listCard, dialogCard]) {
      expect(text).toContain("€40.00");
      expect(text).not.toContain("€42.75");
    }
  });

  it("a quantity-two line stored at the unrounded unit 15.505 shows the agreed line total €31.01", () => {
    const line = confirmed({ action: "DEVOLUCION", changed: false, price: "15.505", quantity: 2, new_variant_id: null, new_variant_title: null });
    const { listCard, dialogCard } = both(line, { amounts: { 1: { kind: "agreed", returnedCents: 3101, replacementCents: 0 } } });
    for (const text of [listCard, dialogCard]) {
      expect(text).toContain("€31.01");
      expect(text).not.toContain("€15.51");
    }
  });

  it("a replacement no longer in Shopify still shows its agreed amount on both cards", () => {
    const { listCard, dialogCard } = both(confirmed({}), {
      amounts: { 1: { kind: "agreed", returnedCents: 4275, replacementCents: 4999 } },
      allProducts: [ORIGINAL],
    });
    for (const text of [listCard, dialogCard]) {
      expect(text).toContain("€42.75");
      expect(text).toContain("€49.99");
    }
  });

  it("stored and agreed amounts that diverge: the card shows the agreed ones", () => {
    const line = confirmed({ price: "99.00" });
    const { listCard, dialogCard } = both(line, { amounts: { 1: { kind: "agreed", returnedCents: 4275, replacementCents: 3000 } } });
    for (const text of [listCard, dialogCard]) {
      expect(text).toContain("€42.75");
      expect(text).toContain("€30.00");
      expect(text).not.toContain("€99.00");
      expect(text).not.toContain("€53.63");
    }
  });

  it("an unavailable, operator-settled or ambiguous row shows its status and NO amount, not even the stored price", () => {
    for (const amounts of [{}, { 1: { kind: "operator-settled" } }, { 1: { kind: "ambiguous" } }] as Record<number, ConfirmedAmount>[]) {
      const { listCard, dialogCard } = both(confirmed({}), { amounts });
      for (const text of [listCard, dialogCard]) {
        expect(text).not.toMatch(/€\d/);
      }
      cleanup();
    }
  });

  it("a product getProduct could not load falls back to the line's stored title", () => {
    const { listCard } = both(confirmed({ title: "Garnet Crewneck" }), {
      product: null,
      amounts: { 1: { kind: "agreed", returnedCents: 4275, replacementCents: 4999 } },
    });
    expect(listCard).toContain("Garnet Crewneck");
  });

  it("a replacement Shopify has but gives no title: its agreed amount still shows on both cards", () => {
    const titleless = new Map([
      [vgid("54623384437062"), {
        kind: "found" as const, variantGid: vgid("54623384437062"), productGid: "gid://shopify/Product/14958568177990",
        status: "ACTIVE", priceCents: 6900, compareAt: { kind: "none" as const }, grams: 400, productTitle: null,
      }],
    ]);
    const { listCard, dialogCard } = both(confirmed({}), {
      amounts: { 1: { kind: "agreed", returnedCents: 4275, replacementCents: 4999 } },
      allProducts: [ORIGINAL],
      facts: titleless,
    });
    for (const text of [listCard, dialogCard]) expect(text).toContain("€49.99");
  });

  it("a confirmed same-product exchange shows its agreed replacement amount, under the line's one title", () => {
    const sameSize = new Map([
      [vgid("55598268973399"), {
        kind: "found" as const, variantGid: vgid("55598268973399"), productGid: "gid://shopify/Product/15296978026822",
        status: "ACTIVE", priceCents: 5500, compareAt: { kind: "none" as const }, grams: 400, productTitle: "Product 15296978026822",
      }],
    ]);
    const line = confirmed({ new_variant_id: vgid("55598268973399"), new_variant_title: "M" });
    const { listCard, dialogCard } = both(line, {
      amounts: { 1: { kind: "agreed", returnedCents: 4275, replacementCents: 4275 } },
      facts: sameSize,
    });
    for (const text of [listCard, dialogCard]) {
      expect(text).toContain("M - €42.75");
      // One product, one title: no second product card for the same garment.
      expect(text.split("Product 15296978026822").length - 1).toBeLessThanOrEqual(1);
    }
  });
});
