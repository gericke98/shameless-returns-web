// @vitest-environment jsdom

// What the exchange picker in FormProduct (app/[id]/components/dialogForm.tsx)
// selects — the money path: the hidden `variantId` input is what
// `setLineSelection` saves as the replacement, and the size <select> plus the
// product dropdown are what the customer believes they chose. These pin the
// selection rules so the component can be restructured without moving them:
//
//   - a persisted replacement that is still offered is kept;
//   - one that is not offered keeps its product and asks for a size again:
//     nothing is chosen for the customer (rev 3 R3, Codex code review #4);
//   - a persisted id the catalogue no longer has leaves nothing selected;
//   - a fresh exchange starts on the original garment with NO size chosen;
//   - switching a return to an exchange seeds that once, and a product the
//     customer picked is never overwritten;
//   - the product shown and the variant submitted always belong together.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { wizardWrapper } from "./support/wizard";
import { en } from "@/lib/i18n/en";
import type { Product } from "@/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {} }) }));
vi.mock("@/lib/i18n/context", () => ({ useT: () => en, useLocale: () => "en" }));
vi.mock("@/actions/lines", () => ({ setLineSelection: vi.fn(), clearLineSelection: vi.fn() }));

import { FormProduct } from "@/app/[id]/components/dialogForm";
import { ProductLineClient } from "@/app/[id]/components/productLineClient";

afterEach(cleanup);

// Every line surface reads the portal wizard; nothing here is selected, so it values nothing.
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: wizardWrapper() });

// Readable names ("200XL": product 200, size XL) as the numeric ids Shopify
// really uses, so ids are matched the way production matches them (canonical).
const SIZE_CODES = ["XS", "S", "M", "L", "XL"];
const numericId = (n: string) =>
  n.replace(/[A-Z]+$/, (size) => String(SIZE_CODES.indexOf(size) + 1).padStart(2, "0"));
const vgid = (n: string) => `gid://shopify/ProductVariant/${numericId(n)}`;

function product(
  id: string,
  title: string,
  variants: [title: string, qty: number][],
  status = "ACTIVE"
): Product {
  return {
    id: `gid://shopify/Product/${id}`,
    title,
    status,
    handle: `p${id}`,
    description: "",
    images: { edges: [] },
    image: { src: "/placeholder.jpg" },
    variants: {
      edges: variants.map(([t, qty]) => ({
        node: { id: vgid(`${id}${t}`), price: "55.00", compareAtPrice: null, title: t, inventoryQuantity: qty, grams: 400 },
      })),
    },
  };
}

// Variants deliberately out of size order: the fallback must sort by size,
// not take the first in-stock edge.
const ORIGINAL = product("100", "Original jeans", [["L", 2], ["XS", 0], ["M", 3], ["S", 1]]);
const OTHER = product("200", "Other jacket", [["XL", 1], ["M", 0], ["S", 4]]);
const SOLD_OUT = product("300", "Sold-out tee", [["S", 0], ["M", 0]]);
const DRAFT = product("400", "Draft shirt", [["S", 5]], "DRAFT");
const CATALOGUE = [ORIGINAL, OTHER, SOLD_OUT, DRAFT];

const line = (over: Record<string, unknown> = {}) =>
  ({
    id: 1,
    lineItemId: "gid://shopify/LineItem/1",
    orderId: "13217168851270",
    productId: "100",
    title: "Original jeans",
    variant_title: "XS",
    variant_id: numericId("100XS"),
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
    ...over,
  }) as never;

function renderForm(orderProduct: never) {
  return render(
    <FormProduct
      product={ORIGINAL}
      orderProduct={orderProduct}
      changed={false}
      setChanged={() => {}}
      onSuccess={() => {}}
      allProducts={CATALOGUE}
    />
  );
}

const field = (name: string) =>
  document.querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLSelectElement | null;
/** The variant FormProduct would submit. */
const submitted = () => field("variantId")!.value;
/** The product the dropdown shows as chosen. */
const shownProduct = () => field("newProduct")?.value;
/** The size the size <select> shows. */
/** The size label the size <select> shows; "" = the "Select a size" placeholder. */
const shownSize = () => {
  const select = field("newSize") as HTMLSelectElement | null;
  if (!select) return undefined;
  return select.value === "" ? "" : select.selectedOptions[0]?.textContent ?? "";
};

const chooseAction = (value: string) => fireEvent.change(field("accion")!, { target: { value } });
/** Choose a size by its label ("" = the placeholder), whatever the option values are. */
function chooseSize(label: string) {
  const select = field("newSize") as HTMLSelectElement;
  const option = label === "" ? null : [...select.options].find((o) => o.textContent === label);
  fireEvent.change(select, { target: { value: option ? option.value : "" } });
}
function pickProduct(title: string) {
  // The dropdown toggle sits right before the hidden `newProduct` input.
  fireEvent.click(field("newProduct")!.previousElementSibling as HTMLElement);
  const list = document.querySelector("div.absolute.z-10") as HTMLElement;
  fireEvent.click(within(list).getByText(title));
}

describe("FormProduct — a persisted replacement", () => {
  it("is kept while it is still offered", () => {
    renderForm(line({ new_variant_id: vgid("200XL"), new_variant_title: "XL", changed: true }));
    expect(submitted()).toBe(vgid("200XL"));
    expect(shownProduct()).toBe(OTHER.id);
    expect(shownSize()).toBe("XL");
  });

  it("shows the variant's own title when the persisted title is missing", () => {
    renderForm(line({ new_variant_id: vgid("200XL"), new_variant_title: null }));
    expect(submitted()).toBe(vgid("200XL"));
    expect(shownSize()).toBe("XL");
  });

  it("asks for a size again when it is out of stock: its product stays, no other size is chosen for the customer", () => {
    renderForm(line({ new_variant_id: vgid("200M"), new_variant_title: "M" }));
    expect(shownProduct()).toBe(OTHER.id);
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
  });

  it("matches the saved variant by its canonical id: a bare saved id is the same variant as its GID", () => {
    renderForm(line({ new_variant_id: numericId("200XL"), new_variant_title: "XL" }));
    expect(shownProduct()).toBe(OTHER.id);
    expect(submitted()).toBe(vgid("200XL"));
    expect(shownSize()).toBe("XL");
  });

  it("clears the selection when the product has no offered size", () => {
    renderForm(line({ new_variant_id: vgid("300S"), new_variant_title: "S" }));
    expect(shownProduct()).toBe(SOLD_OUT.id);
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
  });

  it("is not offered when its product is not ACTIVE, whatever the stock", () => {
    renderForm(line({ new_variant_id: vgid("400S"), new_variant_title: "S" }));
    expect(shownProduct()).toBe(DRAFT.id);
    expect(submitted()).toBe("");
  });

  it("leaves nothing selected on the original product when the catalogue no longer has it — the placeholder, not a label", () => {
    renderForm(line({ new_variant_id: vgid("999"), new_variant_title: "S" }));
    expect(shownProduct()).toBe(ORIGINAL.id);
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
  });

  it("is not re-seeded when the line is switched to a return and back", () => {
    renderForm(line({ new_variant_id: vgid("200XL"), new_variant_title: "XL" }));
    chooseAction("DEVOLUCIÓN");
    chooseAction("CAMBIO");
    expect(shownProduct()).toBe(OTHER.id);
    expect(submitted()).toBe(vgid("200XL"));
  });
});

describe("FormProduct — refreshed props for the same open line (Codex P2)", () => {
  const form = (orderProduct: never, catalogue: Product[]) => (
    <FormProduct
      product={ORIGINAL}
      orderProduct={orderProduct}
      changed={false}
      setChanged={() => {}}
      onSuccess={() => {}}
      allProducts={catalogue}
    />
  );

  it("follows the line when its persisted selection changes (another tab, revalidatePath)", () => {
    const { rerender } = render(form(line({ new_variant_id: vgid("200S"), new_variant_title: "S" }), CATALOGUE));
    expect(submitted()).toBe(vgid("200S"));
    rerender(form(line({ new_variant_id: vgid("200XL"), new_variant_title: "XL" }), CATALOGUE));
    expect(shownProduct()).toBe(OTHER.id);
    expect(submitted()).toBe(vgid("200XL"));
    expect(shownSize()).toBe("XL");
  });

  it("moves off a size the refreshed catalogue shows sold out, to no size: the customer chooses again", () => {
    const { rerender } = render(form(line({ new_variant_id: vgid("200S"), new_variant_title: "S" }), CATALOGUE));
    expect(submitted()).toBe(vgid("200S"));
    const OTHER_S_GONE = product("200", "Other jacket", [["XL", 1], ["M", 2], ["S", 0]]);
    // A refreshed RSC payload: new objects, same line.
    rerender(form(line({ new_variant_id: vgid("200S"), new_variant_title: "S" }), [ORIGINAL, OTHER_S_GONE, SOLD_OUT, DRAFT]));
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
    expect((screen.getByRole("option", { name: "S" }) as HTMLOptionElement).disabled).toBe(true);
  });

  it("keeps the customer's own pick when props refresh with the same persisted selection", () => {
    const { rerender } = render(form(line({ new_variant_id: vgid("200S"), new_variant_title: "S" }), CATALOGUE));
    chooseSize("XL");
    rerender(form(line({ new_variant_id: vgid("200S"), new_variant_title: "S" }), CATALOGUE.map((p) => ({ ...p }))));
    expect(shownProduct()).toBe(OTHER.id);
    expect(submitted()).toBe(vgid("200XL"));
    expect(shownSize()).toBe("XL");
  });
});

describe("FormProduct — intent, not snapshots (Codex re-review)", () => {
  const form = (orderProduct: never, catalogue: Product[], original = ORIGINAL) => (
    <FormProduct
      product={original}
      orderProduct={orderProduct}
      changed={false}
      setChanged={() => {}}
      onSuccess={() => {}}
      allProducts={catalogue}
    />
  );

  it("labels the size from the catalogue's current title when a variant is renamed, keeping its id", () => {
    const { rerender } = render(form(line({ new_variant_id: vgid("200S"), new_variant_title: "S" }), CATALOGUE));
    expect(shownSize()).toBe("S");
    // Same variant id, renamed "S" → "Small" in Shopify.
    const RENAMED: Product = {
      ...OTHER,
      variants: {
        edges: OTHER.variants.edges.map((e) =>
          e.node.id === vgid("200S") ? { node: { ...e.node, title: "Small" } } : e
        ),
      },
    };
    rerender(form(line({ new_variant_id: vgid("200S"), new_variant_title: "S" }), [ORIGINAL, RENAMED, SOLD_OUT, DRAFT]));
    expect(submitted()).toBe(vgid("200S"));
    expect(shownSize()).toBe("Small");
  });

  it("recovers a saved replacement the catalogue lacked when it opened, once a refreshed catalogue has it", () => {
    const LATE = product("500", "Late arrival", [["M", 0], ["S", 3]]);
    const saved = line({ new_variant_id: vgid("500S"), new_variant_title: "S" });
    const { rerender } = render(form(saved, CATALOGUE));
    expect(submitted()).toBe("");
    rerender(form(saved, [...CATALOGUE, LATE]));
    expect(shownProduct()).toBe(LATE.id);
    expect(submitted()).toBe(vgid("500S"));
    expect(shownSize()).toBe("S");
  });

  it("an exchange started while the garment is sold out offers its sizes once restocked, and still chooses none", () => {
    const GONE = product("100", "Original jeans", [["L", 0], ["XS", 0], ["M", 0], ["S", 0]]);
    const BACK = product("100", "Original jeans", [["L", 2], ["XS", 0], ["M", 3], ["S", 0]]);
    const ret = line({ action: "DEVOLUCIÓN" });
    const { rerender } = render(form(ret, [GONE, OTHER, SOLD_OUT, DRAFT], GONE));
    chooseAction("CAMBIO");
    expect(shownProduct()).toBe(GONE.id);
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
    rerender(form(ret, [BACK, OTHER, SOLD_OUT, DRAFT], BACK));
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
    expect((screen.getByRole("option", { name: "M" }) as HTMLOptionElement).disabled).toBe(false);
  });

  it("a fresh exchange on a sold-out garment shows the placeholder, never a label, while it submits nothing", () => {
    const GONE = product("100", "Original jeans", [["L", 0], ["XS", 0], ["M", 0], ["S", 0]]);
    render(form(line(), [GONE, OTHER, SOLD_OUT, DRAFT], GONE));
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
  });
});

describe("FormProduct — the original garment is the LINE's product (Codex round 3)", () => {
  /** What firstWindow used to hand in when a line's product was not loaded. */
  const PLACEHOLDER = {
    id: "0",
    title: "",
    status: "",
    handle: "",
    description: "",
    images: { edges: [] },
    variants: { edges: [] },
    image: { src: "/placeholder.jpg" },
  } as Product;
  const form = (orderProduct: never, original: Product | null, catalogue: Product[]) => (
    <FormProduct
      product={original}
      orderProduct={orderProduct}
      changed={false}
      setChanged={() => {}}
      onSuccess={() => {}}
      allProducts={catalogue}
    />
  );
  const WITHOUT_ORIGINAL = [OTHER, SOLD_OUT, DRAFT];

  it("finds the original garment in the catalogue by the line's product id, whatever object was handed in", () => {
    render(form(line(), PLACEHOLDER, CATALOGUE));
    expect(shownProduct()).toBe(ORIGINAL.id);
    expect(submitted()).toBe("");
  });

  it("recovers the original garment when refreshed props bring it; its sizes are offered, none chosen", () => {
    const { rerender } = render(form(line(), PLACEHOLDER, WITHOUT_ORIGINAL));
    expect(submitted()).toBe("");
    rerender(form(line(), ORIGINAL, WITHOUT_ORIGINAL));
    expect(shownProduct()).toBe(ORIGINAL.id);
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
    chooseSize("S");
    expect(submitted()).toBe(vgid("100S"));
  });

  it("with no original product loaded, offers nothing and submits nothing", () => {
    render(form(line(), null, WITHOUT_ORIGINAL));
    expect(submitted()).toBe("");
    expect(shownProduct()).toBe("");
    expect(field("newSize")).toBeNull(); // no product: no size select
  });
});

describe("ProductLineClient — a line whose product was not loaded (Codex round 3)", () => {
  it("renders without a stand-in product, and its dialog finds the original garment by the line's product id", () => {
    render(<ProductLineClient orderProduct={line()} product={null} allProducts={CATALOGUE} />);
    expect((document.querySelector("img") as HTMLImageElement).alt).toBe("Product image");
    fireEvent.click(screen.getAllByRole("button")[0]);
    expect(shownProduct()).toBe(ORIGINAL.id);
    expect(submitted()).toBe("");
  });
});

describe("FormProduct — a label-only refresh (Codex round 3)", () => {
  it("keeps the customer's unsaved pick when only the saved variant's title changes", () => {
    const form = (orderProduct: never, catalogue: Product[]) => (
      <FormProduct
        product={ORIGINAL}
        orderProduct={orderProduct}
        changed={false}
        setChanged={() => {}}
        onSuccess={() => {}}
        allProducts={catalogue}
      />
    );
    const { rerender } = render(form(line({ new_variant_id: vgid("200S"), new_variant_title: "S" }), CATALOGUE));
    chooseSize("XL");
    const RENAMED: Product = {
      ...OTHER,
      variants: {
        edges: OTHER.variants.edges.map((e) =>
          e.node.id === vgid("200S") ? { node: { ...e.node, title: "Small" } } : e
        ),
      },
    };
    rerender(form(line({ new_variant_id: vgid("200S"), new_variant_title: "Small" }), [ORIGINAL, RENAMED, SOLD_OUT, DRAFT]));
    expect(shownProduct()).toBe(OTHER.id);
    expect(submitted()).toBe(vgid("200XL"));
    expect(shownSize()).toBe("XL");
  });
});

describe("FormProduct — a fresh exchange (nothing persisted)", () => {
  it("starts on the original garment with no size chosen, and cannot be confirmed until one is", () => {
    renderForm(line());
    expect(shownProduct()).toBe(ORIGINAL.id);
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
    const confirm = screen.getByRole("button", { name: en.dialog.confirm }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    chooseSize("S");
    expect(confirm.disabled).toBe(false);
  });

  it("a return submits no variant until it is switched to an exchange, which seeds the original once", () => {
    renderForm(line({ action: "DEVOLUCIÓN" }));
    expect(submitted()).toBe("");
    chooseAction("CAMBIO");
    expect(shownProduct()).toBe(ORIGINAL.id);
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
  });

  it("a size pick changes the submitted variant and is not re-seeded", () => {
    renderForm(line());
    chooseSize("L");
    expect(submitted()).toBe(vgid("100L"));
    expect(shownSize()).toBe("L");
    chooseAction("DEVOLUCIÓN");
    chooseAction("CAMBIO");
    expect(submitted()).toBe(vgid("100L"));
    expect(shownSize()).toBe("L");
  });

  it("a product the customer picks is kept with no size chosen, and its sizes are selectable", () => {
    renderForm(line());
    pickProduct("Other jacket");
    expect(shownProduct()).toBe(OTHER.id);
    expect(submitted()).toBe("");
    expect(shownSize()).toBe("");
    chooseSize("XL");
    expect(shownProduct()).toBe(OTHER.id);
    expect(submitted()).toBe(vgid("200XL"));
    expect(shownSize()).toBe("XL");
  });

  it("the product shown and the variant submitted stay together across a return/exchange toggle", () => {
    renderForm(line());
    pickProduct("Other jacket");
    chooseSize("XL");
    chooseAction("DEVOLUCIÓN");
    chooseAction("CAMBIO");
    expect(shownProduct()).toBe(OTHER.id);
    expect(submitted()).toBe(vgid("200XL"));
    expect(shownSize()).toBe("XL");
  });

  it("the size select always shows the size that will be submitted", () => {
    renderForm(line());
    chooseSize("L");
    chooseSize(""); // the "Select a size" placeholder
    expect(submitted()).toBe(vgid("100L"));
    expect(shownSize()).toBe("L");
  });
});

describe("ProductLineClient — the dialog", () => {
  const open = () => fireEvent.click(screen.getAllByRole("button")[0]);

  it("starts from the persisted selection every time it opens; an unsaved pick is dropped on close", () => {
    render(
      <ProductLineClient orderProduct={line()} product={ORIGINAL} allProducts={CATALOGUE} />
    );
    open();
    expect(shownProduct()).toBe(ORIGINAL.id);
    pickProduct("Other jacket");
    expect(shownProduct()).toBe(OTHER.id);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(field("variantId")).toBeNull();
    open();
    expect(shownProduct()).toBe(ORIGINAL.id);
    expect(submitted()).toBe("");
  });
});

describe("ProductLineClient — the chosen-replacement card", () => {
  const card = () => screen.queryAllByText("Other jacket").length > 0;

  it("shows the product owning the persisted replacement, and follows the line when it changes", () => {
    const { rerender } = render(
      <ProductLineClient
        orderProduct={line({ changed: true, new_variant_id: vgid("200XL"), new_variant_title: "XL" })}
        product={ORIGINAL}
        allProducts={CATALOGUE}
      />
    );
    expect(card()).toBe(true);
    // The dialog's own copy of the line shows the same card.
    fireEvent.click(screen.getAllByRole("button")[0]);
    const dialogCard = screen.getByRole("dialog").querySelector(".bg-gray-50") as HTMLElement | null;
    expect(dialogCard?.textContent).toContain("Other jacket");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    rerender(
      <ProductLineClient
        orderProduct={line({ changed: true, new_variant_id: vgid("400S"), new_variant_title: "S" })}
        product={ORIGINAL}
        allProducts={CATALOGUE}
      />
    );
    expect(card()).toBe(false);
    expect(screen.getByText("Draft shirt")).toBeTruthy();

    rerender(
      <ProductLineClient
        orderProduct={line({ changed: true, new_variant_id: null, new_variant_title: null })}
        product={ORIGINAL}
        allProducts={CATALOGUE}
      />
    );
    expect(screen.queryByText("Draft shirt")).toBeNull();
  });

  it("shows no card for a replacement the catalogue does not have", () => {
    render(
      <ProductLineClient
        orderProduct={line({ changed: true, new_variant_id: vgid("999"), new_variant_title: "S" })}
        product={ORIGINAL}
        allProducts={CATALOGUE}
      />
    );
    for (const p of [OTHER, SOLD_OUT, DRAFT]) expect(screen.queryByText(p.title)).toBeNull();
    expect(screen.getAllByText(ORIGINAL.title)).toHaveLength(1);
  });

  it("shows the size change, not a card, for a same-product replacement", () => {
    render(
      <ProductLineClient
        orderProduct={line({ changed: true, new_variant_id: vgid("100L"), new_variant_title: "L" })}
        product={ORIGINAL}
        allProducts={CATALOGUE}
      />
    );
    // ProductInfo prints the original title once (the trigger); a card would print it again.
    expect(screen.getAllByText("Original jeans")).toHaveLength(1);
    expect(screen.getByText("L")).toBeTruthy();
  });
});

describe("FormSelectSize", () => {
  it("shows the value its parent holds, and reports a pick without taking it on itself", async () => {
    const { FormSelectSize } = await import("@/components/formSelectSize");
    const picked: string[] = [];
    const options = [{ value: "S", label: "S" }, { value: "M", label: "M" }];
    const { rerender } = render(
      <FormSelectSize name="newSize" title="Size" options={options} value="S" onChange={(v) => picked.push(v)} />
    );
    expect(shownSize()).toBe("S");
    chooseSize("M");
    expect(picked).toEqual(["M"]);
    expect(shownSize()).toBe("S"); // the parent has not taken it
    rerender(<FormSelectSize name="newSize" title="Size" options={options} value="M" onChange={(v) => picked.push(v)} />);
    expect(shownSize()).toBe("M");
  });
});
