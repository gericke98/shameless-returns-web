// @vitest-environment jsdom

// The whole portal wizard, mounted for real: ClientOrder, every window, the
// summary and the submit button. Only the server actions are stubbed.
//
// #312875 (2026-11-24, reproduced end to end): a double-tap on the address
// step's Continue queued two `updateData` calls whose `prevState + 1` skipped
// the payout step, and the summary then showed "Reembolso tradicional" for a
// choice nobody made. A second route existed: self-booking, chosen on the
// summary AFTER the payout step, could make money come back. These tests pin
// the rule that closes both — no submit while a required payout is missing —
// through every route a customer can take.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const returnFunction = vi.fn();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {} }) }));
vi.mock("@/actions/return", () => ({
  submitReturn: (...args: unknown[]) => returnFunction(...args),
}));

const saveAddress = vi.fn();
vi.mock("@/actions/address", () => ({
  saveAddress: (...args: unknown[]) => saveAddress(...args),
}));
vi.mock("@/actions/lines", () => ({ setLineSelection: vi.fn(), clearLineSelection: vi.fn() }));

import { en } from "@/lib/i18n/en";
vi.mock("@/lib/i18n/context", () => ({
  useT: () => en,
  useLocale: () => "en",
}));

vi.mock("@/app/[id]/windows/header", () => ({ Header: () => null }));
vi.mock("@/app/[id]/components/trackingCapture", () => ({
  TrackingCapture: () => null,
}));

import { ClientOrder } from "@/app/[id]/clientOrder";
import { FeesProvider, useDeliveryDraft } from "@/app/[id]/feesContext";
import { DEFAULT_FEE_KEY, type FeeTable } from "@/lib/fees";
import type { OrderItem } from "@/types";
import { fact, factsOf } from "./support/facts";
import { SOME_SHOWN_TERMS } from "./support/proposal";
import { sameTerms, type ShownTerms } from "@/lib/shownTerms";

const ORDER_ID = "13577291399494";
// What the page reads directly for the original: product 1, variant 1, 400 g.
const FACTS = factsOf(fact(1, 1, { price: "60.00", grams: 400 }));

function item(price: string): OrderItem {
  return {
    id: 1,
    lineItemId: "gid://shopify/LineItem/1",
    orderId: ORDER_ID,
    productId: "1",
    title: "Test product",
    variant_title: "M",
    variant_id: "1",
    price,
    quantity: 1,
    changed: false,
    action: "DEVOLUCIÓN",
    reason: "Me queda pequeño",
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
  };
}

// €5.00 return leg everywhere.
const TABLE: FeeTable = {
  [DEFAULT_FEE_KEY]: [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 900 }],
};

const ORDER: any = {
  id: ORDER_ID,
  email: "customer@example.com",
  shippingName: "Ana Ruiz",
  shippingAddress1: "Calle Mayor 1",
  shippingAddress2: null,
  shippingZip: "28013",
  shippingCity: "Madrid",
  shippingProvince: "Madrid",
  shippingCountry: "Spain",
  shippingPhone: "600000000",
  deliveryName: null,
  deliveryAddress1: null,
  deliveryAddress2: null,
  deliveryZip: null,
  deliveryCity: null,
  deliveryProvince: null,
  deliveryCountry: null,
  returnSubmittedAt: null,
  trackingSubmittedAt: null,
};

function portal(items: any[]) {
  return (
    <FeesProvider table={TABLE} order={ORDER}>
      <ClientOrder
        name="Ana"
        items={items}
        order={ORDER}
        id={ORDER_ID}
        allProducts={[]}
        facts={FACTS}
        confirmedAmounts={{}}
        statusPanel={null}
        defaultMethod="CORREOS"
      />
    </FeesProvider>
  );
}

function renderPortal(price = "50.00") {
  return render(portal([item(price)]));
}

const heading = (text: string) => screen.queryByRole("heading", { name: text });
const continueButton = () => screen.getByRole("button", { name: en.common.continue });
const submitButton = () => screen.queryByRole("button", { name: en.common.updateOrder });

/** Resolve saveAddress by hand, so a second tap can land while the first is in flight. */
function deferredSave() {
  const pending: Array<() => void> = [];
  saveAddress.mockImplementation(
    () => new Promise((resolve) => pending.push(() => resolve({ ok: true })))
  );
  return { resolveAll: () => pending.splice(0).forEach((r) => r()) };
}

async function toAddress(user: ReturnType<typeof userEvent.setup>) {
  await user.click(continueButton());
  expect(heading(en.second.title)).not.toBeNull();
}

beforeEach(() => {
  window.scrollTo = vi.fn() as any;
  saveAddress.mockResolvedValue({ ok: true, value: {} });
});

afterEach(() => {
  cleanup();
  // The tab's stored submit command (F4-2 R5) is per order: each test is a fresh tab.
  window.sessionStorage.clear();
  returnFunction.mockReset();
  // An answer that navigates nowhere, so the button returns to idle.
  returnFunction.mockResolvedValue({ ok: false, reason: "submission-in-progress" });
  saveAddress.mockReset();
});

describe("the portal wizard", () => {
  it("a double-tap on the address step lands on the payout step, never the summary (#312875)", async () => {
    const user = userEvent.setup();
    const save = deferredSave();
    renderPortal();
    await toAddress(user);

    await user.dblClick(continueButton());
    await act(async () => save.resolveAll());

    await waitFor(() => expect(heading(en.third.title)).not.toBeNull());
    expect(submitButton()).toBeNull();
  });

  // Not tested here: the address Continue being disabled while the save is in
  // flight. That relies on an async `startTransition` keeping isPending true,
  // which Next's bundled React canary supports and the plain react-dom 18.3.1
  // these tests run on does not. It is verified in the real-browser E2E
  // instead. The test above is the stronger guarantee anyway: it passes on a
  // React where the button never disables, because `addressSaved` is
  // idempotent.

  it("stays on the address step and says so when the save is refused", async () => {
    const user = userEvent.setup();
    saveAddress.mockResolvedValue({ ok: false, reason: "incomplete" });
    renderPortal();
    await toAddress(user);

    await user.click(continueButton());

    // The refusal is named (F1 §7): an incomplete address says what to fix.
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(en.action.incomplete));
    expect(heading(en.second.title)).not.toBeNull();
  });

  it("stays on the address step with 'not saved' when the save got no answer", async () => {
    const user = userEvent.setup();
    saveAddress.mockRejectedValue(new Error("network"));
    renderPortal();
    await toAddress(user);

    await user.click(continueButton());

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(en.action.notSaved));
    expect(heading(en.second.title)).not.toBeNull();
  });

  it("walks to the summary with the payout chosen and submits it", async () => {
    const user = userEvent.setup();
    renderPortal();
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.third.title)).not.toBeNull());

    await user.click(screen.getByText(en.third.originalPayment));
    await user.click(continueButton());

    expect(heading(en.last.title)).not.toBeNull();
    expect(heading(en.last.refundTitle)).not.toBeNull();
    await user.click(submitButton()!);
    expect(returnFunction).toHaveBeenCalledWith({
      expectedOrderId: ORDER_ID,
      commandId: expect.stringMatching(UUID),
      payout: "refund",
      // No method: the address decides the lane. What the customer was shown
      // binds it; the server refuses anything else (R5).
      shownTerms: {
        method: "CORREOS", tender: "refund", returnLegCents: 500, outboundLegCents: 0, feeCents: 500,
        payoutCents: 4500, netCents: 4500,
        lines: [{ productsorderId: 1, action: "DEVOLUCIÓN", quantity: 1, replacementVariantGid: null, returnedCents: 5000, replacementCents: 0 }],
      },
    });
  });

  // €4 back before a €5 fee: nothing comes back, so there is no payout step.
  // (Self-booking, which dropped the return leg and made €4 come back, was
  // withdrawn for new returns on 17 Dec 2026.)
  it("with our courier the same basket skips the payout step and shows no tender", async () => {
    const user = userEvent.setup();
    renderPortal("4.00");
    await toAddress(user);

    await user.click(continueButton());

    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());
    expect(heading(en.third.title)).toBeNull();
    // Nothing comes back, so no "refund" or "credit" paragraph is claimed.
    expect(heading(en.last.refundTitle)).toBeNull();
    expect(heading(en.last.creditTitle)).toBeNull();
    await user.click(submitButton()!);
    expect(returnFunction).toHaveBeenCalledWith({
      expectedOrderId: ORDER_ID,
      commandId: expect.stringMatching(UUID),
      payout: null,
      shownTerms: {
        method: "CORREOS", tender: "refund", returnLegCents: 500, outboundLegCents: 0, feeCents: 500,
        payoutCents: 0, netCents: -100,
        lines: [{ productsorderId: 1, action: "DEVOLUCIÓN", quantity: 1, replacementVariantGid: null, returnedCents: 400, replacementCents: 0 }],
      },
    });
  });

  // Santi, 17 Dec 2026: SELF is no longer offered for a new return.
  it("offers no way to ship it yourself, and submits no method: the address decides", async () => {
    const user = userEvent.setup();
    renderPortal();
    await toAddress(user);
    expect(screen.queryByText(/ship it myself/i)).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();

    await user.click(continueButton());
    await waitFor(() => expect(heading(en.third.title)).not.toBeNull());
    await user.click(screen.getByText(en.third.originalPayment));
    await user.click(continueButton());

    // €50 back less our €5 return leg.
    expect(screen.queryAllByText("€45.00").length).toBeGreaterThan(0);
    await user.click(submitButton()!);
    expect(returnFunction).toHaveBeenCalledWith({
      expectedOrderId: ORDER_ID,
      commandId: expect.stringMatching(UUID),
      payout: "refund",
      shownTerms: expect.objectContaining({ method: "CORREOS", feeCents: 500, payoutCents: 4500, netCents: 4500 }),
    });
  });

  it("a stale SELF refusal tells the customer to reload, not the crash screen", async () => {
    const user = userEvent.setup();
    returnFunction.mockResolvedValue({ ok: false, reason: "self-booking-withdrawn" });
    renderPortal("4.00");
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());

    await user.click(submitButton()!);

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", en.action.selfBookingWithdrawn);
  });

  it("a server refusal for a missing payout returns to the payout step, not the crash screen", async () => {
    const user = userEvent.setup();
    returnFunction.mockResolvedValue({ ok: false, reason: "payout-required" });
    renderPortal();
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.third.title)).not.toBeNull());
    await user.click(screen.getByText(en.third.originalPayment));
    await user.click(continueButton());

    await user.click(submitButton()!);

    await waitFor(() => expect(heading(en.third.title)).not.toBeNull());
    expect(submitButton()).toBeNull();
  });

  it("terms-changed: the server's terms differ, so the customer is told and confirms again", async () => {
    const user = userEvent.setup();
    returnFunction.mockResolvedValue({
      ok: false,
      reason: "terms-changed",
      detail: {
        terms: {
          method: "CORREOS", tender: "refund", returnLegCents: 500, outboundLegCents: 0, feeCents: 500,
          payoutCents: 4000, netCents: 4000,
          lines: [{ productsorderId: 1, action: "DEVOLUCIÓN", quantity: 1, replacementVariantGid: null, returnedCents: 4500, replacementCents: 0 }],
        },
      },
    });
    renderPortal();
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.third.title)).not.toBeNull());
    await user.click(screen.getByText(en.third.originalPayment));
    await user.click(continueButton());

    await user.click(submitButton()!);

    // Back to choosing a payout for the terms now on screen, with the reason said.
    await waitFor(() => expect(heading(en.third.title)).not.toBeNull());
    expect(screen.getByText(en.action.termsChanged)).not.toBeNull();
    expect(submitButton()).toBeNull();
    expect(returnFunction).toHaveBeenCalledOnce();
  });

  it("a line that cannot be valued holds the customer on the items step: no total, no continue", async () => {
    render(
      <FeesProvider table={TABLE} order={ORDER}>
        <ClientOrder name="Ana" items={[item("50.00")]} order={ORDER} id={ORDER_ID} allProducts={[]}
          facts={new Map()} confirmedAmounts={{}} statusPanel={null} defaultMethod="CORREOS" />
      </FeesProvider>
    );
    expect(screen.getAllByText(en.valuation.lineUnpriceable).length).toBeGreaterThan(0);
    expect((continueButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("back from the summary returns to the payout step when one exists, else to the address", async () => {
    const user = userEvent.setup();
    renderPortal("4.00");
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());

    const back = document.querySelector("svg.cursor-pointer") as Element;
    await user.click(back);

    expect(heading(en.second.title)).not.toBeNull();
  });

  // Codex review, 2026-11-24: another tab changed the stored selection, so
  // this tab believed nothing was owed while the server knew money was. The
  // refusal revalidates (actions/return.ts); here the fresh selection arrives
  // as new props, and the payout step must follow from it.
  it("a refusal from a tab with a stale basket lands on the payout step once the server's basket arrives", async () => {
    const user = userEvent.setup();
    returnFunction.mockResolvedValue({ ok: false, reason: "payout-required" });
    const view = renderPortal("4.00");
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());

    await user.click(submitButton()!);
    await waitFor(() => expect(returnFunction).toHaveBeenCalled());
    view.rerender(portal([item("50.00")]));

    await waitFor(() => expect(heading(en.third.title)).not.toBeNull());
    expect(submitButton()).toBeNull();
  });

  // Codex review, 2026-11-24: clearing the only item used to keep the old
  // step, so picking again jumped straight back to the summary, past the
  // address step.
  it("emptying the selection starts the walk over", async () => {
    const user = userEvent.setup();
    const view = renderPortal("4.00");
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());

    view.rerender(portal([{ ...item("4.00"), action: null, reason: null }]));
    view.rerender(portal([item("4.00")]));

    expect(heading(en.last.title)).toBeNull();
    expect(heading(en.second.title)).toBeNull();
    expect(continueButton()).toBeTruthy();
    expect(submitButton()).toBeNull();
  });

});

// Codex code review #1 (rev 3 R5, rev 3.1 §3): a terms-changed refusal carries
// the server's terms, and the wizard ADOPTS them — the method, the fee inputs
// (an in-progress delivery draft is dropped for the stored order), the payout —
// shows them, and the next submit sends exactly them.
describe("terms-changed: the wizard adopts the server's terms", () => {
  const vg = (n: number) => `gid://shopify/ProductVariant/${n}`;
  // Same product, three sizes, one price: a same-product exchange nets to 0,
  // so the customer pays the fee and there is no payout step.
  const EXCHANGE_FACTS = factsOf(
    fact(1, 1, { price: "50.00", grams: 400 }),
    fact(2, 1, { price: "50.00", grams: 400 }),
    fact(3, 1, { price: "50.00", grams: 400 })
  );
  // Return leg €5.00; outbound leg = exchange − return: €3.50 in Spain, €12.96 to the US.
  const EXCHANGE_TABLE: FeeTable = {
    [DEFAULT_FEE_KEY]: [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }],
    US: [{ maxGrams: 2147483647, returnFeeCents: 1000, exchangeFeeCents: 2296 }],
  };
  const exchange = (replacement: number): OrderItem => ({
    ...item("50.00"),
    action: "CAMBIO",
    changed: true,
    new_variant_id: vg(replacement),
    new_variant_title: replacement === 3 ? "L" : "M",
  });
  /** What the server books for this order: our courier, €8.50, the stored Spanish delivery. */
  const serverTerms = (replacement: number) => ({
    method: "CORREOS" as const, tender: "refund" as const, returnLegCents: 500, outboundLegCents: 350, feeCents: 850,
    payoutCents: 0, netCents: -850,
    lines: [{ productsorderId: 1, action: "CAMBIO", quantity: 1, replacementVariantGid: vg(replacement), returnedCents: 5000, replacementCents: 5000 }],
  });

  /** Stands in for the address form: an in-progress delivery draft to the US. */
  function TypeUsDelivery() {
    const { setDraft } = useDeliveryDraft();
    return (
      <button type="button" onClick={() => setDraft({ name: "Ana", address1: "1 Main St", address2: null, zip: "10001", city: "New York", province: null, country: "US" })}>
        type-us-delivery
      </button>
    );
  }
  const exchangePortal = (items: OrderItem[]) => (
    <FeesProvider table={EXCHANGE_TABLE} order={ORDER}>
      <TypeUsDelivery />
      <ClientOrder name="Ana" items={items} order={ORDER} id={ORDER_ID} allProducts={[]}
        facts={EXCHANGE_FACTS} confirmedAmounts={{}} statusPanel={null} defaultMethod="CORREOS" />
    </FeesProvider>
  );
  const page = () => document.body.textContent ?? "";
  const lastShown = () => returnFunction.mock.calls.at(-1)![0] as { shownTerms: unknown };

  it("the server's lane differs (the stored address moved): its method is adopted, shown and confirmed", async () => {
    const user = userEvent.setup();
    const amphoraTerms = { ...serverTerms(2), method: "AMPHORA" as const };
    returnFunction
      .mockResolvedValueOnce({ ok: false, reason: "terms-changed", detail: { terms: amphoraTerms } })
      // The next answer, as the server gives it for terms equal to its own. Not a
      // navigation: a never-settling navigation would hold React's async action
      // (and every later test's transitions) open.
      .mockImplementationOnce(async (input: { shownTerms: ShownTerms }) =>
        sameTerms(input.shownTerms, amphoraTerms)
          ? { ok: false, reason: "submission-in-progress" }
          : { ok: false, reason: "terms-changed", detail: { terms: amphoraTerms } }
      );
    render(exchangePortal([exchange(2)]));
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());

    // The lane on the screen being confirmed: Correos drop-off, at the same €8.50.
    const methodLine = () => screen.getByTestId("return-method").textContent ?? "";
    expect(methodLine()).toContain(en.second.dropoff);
    await user.click(submitButton()!);
    expect(lastShown()).toMatchObject({ shownTerms: { method: "CORREOS", feeCents: 850, netCents: -850 } });

    await waitFor(() => expect(screen.getByText(en.action.termsChanged)).not.toBeNull());
    // Same money, a different lane: the change is visible before they confirm again.
    expect(methodLine()).toContain(en.second.pickup);
    expect(methodLine()).not.toContain(en.second.dropoff);
    await user.click(submitButton()!);
    expect(returnFunction).toHaveBeenCalledTimes(2);
    expect(lastShown()).toEqual({ expectedOrderId: ORDER_ID, commandId: expect.stringMatching(UUID), payout: null, shownTerms: amphoraTerms });
    // The server's own comparison accepts it: no second terms-changed.
    expect(await returnFunction.mock.results[1].value).toEqual({ ok: false, reason: "submission-in-progress" });
  });

  it("a delivery zone typed but not stored: the draft is dropped and the stored zone's terms are confirmed", async () => {
    const user = userEvent.setup();
    returnFunction
      .mockResolvedValueOnce({ ok: false, reason: "terms-changed", detail: { terms: serverTerms(2) } })
      .mockResolvedValueOnce({ ok: false, reason: "submission-in-progress" });
    render(exchangePortal([exchange(2)]));
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());
    await user.click(screen.getByText("type-us-delivery"));
    // €5.00 back to Spain + €12.96 out to the US.
    await waitFor(() => expect(page()).toContain("€17.96"));

    await user.click(submitButton()!);
    expect(lastShown()).toMatchObject({ shownTerms: { outboundLegCents: 1296, feeCents: 1796 } });

    await waitFor(() => expect(screen.getByText(en.action.termsChanged)).not.toBeNull());
    expect(page()).not.toContain("€17.96");
    expect(page()).toContain("€8.50");
    await user.click(submitButton()!);
    expect(lastShown()).toEqual({ expectedOrderId: ORDER_ID, commandId: expect.stringMatching(UUID), payout: null, shownTerms: serverTerms(2) });
  });

  it("an equal-price size swapped in another tab: the stored selection arrives, is shown, and is what is confirmed", async () => {
    const user = userEvent.setup();
    returnFunction
      .mockResolvedValueOnce({ ok: false, reason: "terms-changed", detail: { terms: serverTerms(3) } })
      .mockResolvedValueOnce({ ok: false, reason: "submission-in-progress" });
    const view = render(exchangePortal([exchange(2)]));
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());

    await user.click(submitButton()!);
    expect(lastShown()).toMatchObject({ shownTerms: { lines: [{ replacementVariantGid: vg(2) }] } });
    await waitFor(() => expect(screen.getByText(en.action.termsChanged)).not.toBeNull());

    // The refusal revalidated the page: the stored selection (size L) arrives as props.
    view.rerender(exchangePortal([exchange(3)]));
    await user.click(submitButton()!);
    expect(lastShown()).toEqual({ expectedOrderId: ORDER_ID, commandId: expect.stringMatching(UUID), payout: null, shownTerms: serverTerms(3) });
  });

  it("our lane comes from the server: an AMPHORA order's terms bind AMPHORA, and no method is claimed", async () => {
    const user = userEvent.setup();
    render(
      <FeesProvider table={EXCHANGE_TABLE} order={ORDER}>
        <ClientOrder name="Ana" items={[exchange(2)]} order={ORDER} id={ORDER_ID} allProducts={[]}
          facts={EXCHANGE_FACTS} confirmedAmounts={{}} statusPanel={null} defaultMethod="AMPHORA" />
      </FeesProvider>
    );
    await toAddress(user);
    // The address screen describes the lane the server books, not one guessed from the country.
    expect(page()).toContain(en.second.pickupTitle);
    expect(page()).not.toContain(en.second.dropoffTitle);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());
    expect(screen.getByTestId("return-method").textContent).toContain(en.second.pickup);
    await user.click(submitButton()!);
    expect(lastShown()).toMatchObject({ shownTerms: { method: "AMPHORA" } });
    expect(lastShown()).not.toHaveProperty("method");
  });

  it("an international order the server books with CORREOS (Amphora off) is described as a Correos drop-off", async () => {
    const user = userEvent.setup();
    const france = { ...ORDER, shippingCountry: "France" };
    render(
      <FeesProvider table={EXCHANGE_TABLE} order={france}>
        <ClientOrder name="Ana" items={[exchange(2)]} order={france} id={ORDER_ID} allProducts={[]}
          facts={EXCHANGE_FACTS} confirmedAmounts={{}} statusPanel={null} defaultMethod="CORREOS" />
      </FeesProvider>
    );
    await toAddress(user);
    expect(page()).toContain(en.second.dropoffTitle);
    expect(page()).not.toContain(en.second.pickupTitle);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());
    expect(screen.getByTestId("return-method").textContent).toContain(en.second.dropoff);
    await user.click(submitButton()!);
    expect(lastShown()).toMatchObject({ shownTerms: { method: "CORREOS" } });
  });
});

// F4-2 R5: a second tap re-sends the SAME command; a spent one is replaced.
describe("the submit command", () => {
  it("a repeated submit sends the same command; after command-spent the next submit sends a new one", async () => {
    const user = userEvent.setup();
    returnFunction.mockResolvedValueOnce({ ok: false, reason: "submission-in-progress" });
    returnFunction.mockResolvedValueOnce({ ok: false, reason: "command-spent" });
    returnFunction.mockResolvedValueOnce({ ok: false, reason: "submission-in-progress" });
    renderPortal("4.00");
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());

    await user.click(submitButton()!);
    await waitFor(() => expect(returnFunction).toHaveBeenCalledTimes(1));
    await user.click(submitButton()!);
    await waitFor(() => expect(returnFunction).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(en.action.failed));
    await waitFor(() => expect(submitButton()!.hasAttribute("disabled")).toBe(false));
    await user.click(submitButton()!);
    await waitFor(() => expect(returnFunction).toHaveBeenCalledTimes(3));

    const sent = returnFunction.mock.calls.map((c) => (c[0] as { commandId: string }).commandId);
    expect(sent[0]).toMatch(UUID);
    expect(sent[1]).toBe(sent[0]);
    expect(sent[2]).toMatch(UUID);
    expect(sent[2]).not.toBe(sent[0]);
  });

  it("terms that change void the command: the confirmation of the server's terms is a new command", async () => {
    const user = userEvent.setup();
    returnFunction.mockResolvedValueOnce({ ok: false, reason: "terms-changed", detail: { terms: { ...SOME_SHOWN_TERMS } } });
    returnFunction.mockResolvedValueOnce({ ok: false, reason: "submission-in-progress" });
    renderPortal("4.00");
    await toAddress(user);
    await user.click(continueButton());
    await waitFor(() => expect(heading(en.last.title)).not.toBeNull());

    await user.click(submitButton()!);
    await waitFor(() => expect(returnFunction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(submitButton()!.hasAttribute("disabled")).toBe(false));
    await user.click(submitButton()!);
    await waitFor(() => expect(returnFunction).toHaveBeenCalledTimes(2));

    const sent = returnFunction.mock.calls.map((c) => (c[0] as { commandId: string }).commandId);
    expect(sent[1]).toMatch(UUID);
    expect(sent[1]).not.toBe(sent[0]);
  });

  // Codex r2 B6 + Rev 6.1 item 8: the tab keeps the command WITH its request,
  // and every payload change voids it — the walk back after a reload saves the
  // address again, so even the same terms go under a new command (a duplicate
  // of an earlier submit is answered by the server's stored winner).
  it.each([
    ["the same terms", "4.00", true],
    ["repriced terms", "3.00", false],
  ])("a reload — %s: a new command", async (_l, price, sameShown) => {
    const walk = async (user: ReturnType<typeof userEvent.setup>) => {
      await toAddress(user);
      await user.click(continueButton());
      await waitFor(() => expect(heading(en.last.title)).not.toBeNull());
      const calls = returnFunction.mock.calls.length;
      await user.click(submitButton()!);
      await waitFor(() => expect(returnFunction).toHaveBeenCalledTimes(calls + 1));
    };
    const user = userEvent.setup();
    returnFunction.mockResolvedValue({ ok: false, reason: "submission-in-progress" });
    renderPortal("4.00");
    await walk(user);
    cleanup(); // the page is gone; the tab's storage is not
    renderPortal(price);
    await walk(user);
    const [first, second] = returnFunction.mock.calls.map((c) => c[0] as { commandId: string; shownTerms: ShownTerms });
    expect(second.commandId).toMatch(UUID);
    expect(second.commandId).not.toBe(first.commandId);
    expect(sameTerms(second.shownTerms, first.shownTerms)).toBe(sameShown);
    expect(JSON.parse(window.sessionStorage.getItem(`return-command:${ORDER_ID}`)!)).toMatchObject({
      id: second.commandId, request: { payout: null, shownTerms: second.shownTerms },
    });
  });
});
