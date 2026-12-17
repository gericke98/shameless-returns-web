// @vitest-environment jsdom

// Rendered parity (rev 3 R10): every surface that shows a line's replacement
// price — the picker's preview for the chosen size, the saved card, the
// summary — reads the ONE valuation the server charges from (lib/basket.ts,
// over the page's facts), so they show the same number for the same line.
//
// Rewritten from the borrowed-ratio parity test. That test proved the card
// and the summary agreed on a MEDIAN price borrowed from line B for line A,
// whose original had left the catalogue: two surfaces agreeing on a guess.
// Line A's original now comes from its own direct read (a DRAFT product the
// offer list cannot see), and its depth is its own. When that fact is
// absent, every surface says the line cannot be priced; none shows a number.

import { describe, expect, it, vi, afterEach } from "vitest";
import { render, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SummaryComponent } from "@/app/[id]/components/summary/summary";
import { ProductLineClient } from "@/app/[id]/components/productLineClient";
import { FeesProvider } from "@/app/[id]/feesContext";
import type { FeeTable } from "@/lib/fees";
import type { OrderAddressFields } from "@/lib/deliveryAddress";
import { FormProduct } from "@/app/[id]/components/dialogForm";
import { fireEvent } from "@testing-library/react";
import { wizardWrapper } from "./support/wizard";
import { fact, factsOf } from "./support/facts";
import type { VariantFacts } from "@/lib/variantFacts";
import { en } from "@/lib/i18n/en";
import type { Product } from "@/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {} }) }));
vi.mock("@/lib/i18n/context", () => ({
  useT: () => en,
  useLocale: () => "en",
}));

// ProductLineClient statically imports FormProduct from ./dialogForm, which
// imports actions/lines -> db/drizzle.ts. That throws at import time
// without a live DATABASE_URL, so it must be stubbed even though this test
// never opens the dialog. Same stub as productLineClientPricing.render.test.tsx.
vi.mock("@/actions/lines", () => ({
  setLineSelection: vi.fn(),
  clearLineSelection: vi.fn(),
}));

afterEach(() => {
  cleanup();
});

const vgid = (n: string) => `gid://shopify/ProductVariant/${n}`;

function product(id: string, variants: { id: string; price: string }[]): Product {
  return {
    id: `gid://shopify/Product/${id}`,
    title: `P${id}`,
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

// Line A's ORIGINAL product ("999999999999999") is DRAFT: the ACTIVE offer
// list does not hold it, the page's direct read does. Paid 40.00 against its
// own 80.00 is a 0.5 depth. Its replacement lists at 100.00 (M) and 120.00 (L).
const REPLACEMENT = product("15296978026822", [
  { id: "55598268940614", price: "100.00" },
  { id: "55598268940615", price: "120.00" },
]);
// Line B: a plain return in the same order. Its own 0.70 depth must never leak into line A.
const B_PRODUCT = product("14958568177990", [
  { id: "54623384437062", price: "50.00" },
]);
const CATALOGUE = [REPLACEMENT, B_PRODUCT];

const lineA = {
  id: 1,
  lineItemId: "gid://shopify/LineItem/1",
  orderId: "13217168851270",
  productId: "999999999999999",
  title: "Line A — original left the catalogue",
  variant_title: "S",
  variant_id: "888888888888888",
  price: "40.00",
  quantity: 1,
  changed: true,
  action: "CAMBIO",
  reason: null,
  notes: null,
  new_variant_title: "M",
  new_variant_id: vgid("55598268940614"),
  confirmed: false,
  return_id: null,
  refunded: null,
  credit: null,
  return_line_item_id: null,
  transaction_id: null,
  transaction_amount: null,
} as never;

const lineB = {
  id: 2,
  lineItemId: "gid://shopify/LineItem/2",
  orderId: "13217168851270",
  productId: "14958568177990",
  title: "Line B — establishes the order's median ratio",
  variant_title: "M",
  variant_id: "54623384437062",
  price: "35.00",
  quantity: 1,
  changed: false,
  action: "DEVOLUCIÓN",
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
} as never;

const ITEMS = [lineA, lineB];

// Empty table: feesForCountry falls back to the '*' row, which is absent, so
// every leg resolves to []. Reproduces the old `fees={[]}` fixture exactly.
const EMPTY_TABLE: FeeTable = {};
const ORDER = {
  shippingName: "Ana Ruiz",
  shippingAddress1: "Calle Mayor 1",
  shippingAddress2: null,
  shippingZip: "28013",
  shippingCity: "Madrid",
  shippingProvince: "Madrid",
  shippingCountry: "ES",
  deliveryName: null,
  deliveryAddress1: null,
  deliveryAddress2: null,
  deliveryZip: null,
  deliveryCity: null,
  deliveryProvince: null,
  deliveryCountry: null,
} satisfies OrderAddressFields;

/** What app/[id]/page.tsx reads directly: every original, including the DRAFT one. */
const DIRECT: VariantFacts = factsOf(
  fact("888888888888888", "999999999999999", { price: "80.00", status: "DRAFT", title: "Line A original" }),
  fact("54623384437062", "14958568177990", { price: "50.00" })
);

async function summaryText(facts: VariantFacts) {
  const { container } = render(
    <FeesProvider table={EMPTY_TABLE} order={ORDER}>
      <SummaryComponent items={ITEMS} shipping={false} final={true} allProducts={CATALOGUE} />
    </FeesProvider>,
    { wrapper: wizardWrapper({ items: ITEMS, allProducts: CATALOGUE, facts }) }
  );
  await userEvent.setup().click(screen.getByText(en.summary.newProducts));
  const text = container.textContent ?? "";
  cleanup();
  return text;
}

function cardText(facts: VariantFacts) {
  const { container } = render(
    <ProductLineClient orderProduct={lineA} product={REPLACEMENT} allProducts={CATALOGUE} />,
    { wrapper: wizardWrapper({ items: ITEMS, allProducts: CATALOGUE, facts }) }
  );
  const text = container.textContent ?? "";
  cleanup();
  return text;
}

function renderPicker(facts: VariantFacts) {
  return render(
    <FormProduct
      product={null}
      orderProduct={lineA}
      changed={false}
      setChanged={() => {}}
      onSuccess={() => {}}
      allProducts={CATALOGUE}
    />,
    { wrapper: wizardWrapper({ items: ITEMS, allProducts: CATALOGUE, facts }) }
  );
}

describe("every surface shows line A's replacement at line A's own depth", () => {
  it("summary, saved card and picker preview all show 50.00 — never 100.00, never line B's 70.00", async () => {
    const summary = await summaryText(DIRECT);
    const card = cardText(DIRECT);
    renderPicker(DIRECT);
    const preview = document.body.textContent ?? "";
    cleanup();

    for (const text of [summary, card, preview]) {
      expect(text).toContain("€50.00");
      expect(text).not.toContain("€100.00");
      expect(text).not.toContain("€70.00");
    }
  });

  it("the picker prices each SIZE from its own variant; the product list shows no price", () => {
    renderPicker(DIRECT);
    // The saved size (M, 100.00 list) at 0.5.
    expect(document.body.textContent).toContain("€50.00");
    const size = document.querySelector('[name="newSize"]') as HTMLSelectElement;
    fireEvent.change(size, { target: { value: vgid("55598268940615") } });
    // L lists at 120.00: its own price at the same depth.
    expect(document.body.textContent).toContain("€60.00");
    expect(document.body.textContent).not.toContain("€50.00");

    // The product dropdown lists products, not prices: a product has no single price.
    fireEvent.click(screen.getByText(en.dialog.selectProduct).parentElement!.querySelector("button")!);
    const options = Array.from(document.querySelectorAll(".absolute.z-10 > div")).map((o) => o.textContent ?? "");
    expect(options.length).toBeGreaterThan(0);
    for (const o of options) expect(o).not.toMatch(/€|\d+\.\d\d/);
    // The DRAFT original is valued from its direct read but is never offered.
    expect(options.join("|")).not.toContain("Line A original");
  });

  it("without line A's own original fact, every surface says it cannot be priced and shows no number", async () => {
    const offerOnly: VariantFacts = factsOf(fact("54623384437062", "14958568177990", { price: "50.00" }));
    const summary = await summaryText(offerOnly);
    const card = cardText(offerOnly);
    renderPicker(offerOnly);
    const preview = document.body.textContent ?? "";
    cleanup();

    for (const text of [summary, card, preview]) {
      expect(text).toContain(en.valuation.lineUnpriceable);
      expect(text).not.toContain("€70.00");
      expect(text).not.toContain("€100.00");
      expect(text).not.toContain("€50.00");
    }
    // No total either: an incomplete basket has no aggregate money.
    expect(summary).not.toContain(en.summary.totalRefund);
    expect(summary).not.toContain(en.summary.totalToPay);
  });
});
