// @vitest-environment jsdom

// Finding 10 + D3: the dashboard groups and labels settlement actions by the
// SUBMISSION a click executes, never by order, and the click NAMES that
// submission (never derived from the row's id). Two exchange submissions on one
// order are two parcels and two replacement orders: one button per
// submission, each settling a row of its own submission.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const clicked: Array<{ submissionId: string; rowId: number }> = [];
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {} }) }));
vi.mock("@/actions/refund", () => ({
  settleRow: async (input: { submissionId: string; rowId: number }) => {
    clicked.push(input);
    return { ok: true, value: { lines: [] } };
  },
}));

const ORDER = {
  id: "100",
  orderNumber: "#311000",
  email: "c@example.com",
  shippingName: "Ana",
  submissionId: "sub-1",
  registrationId: null,
  locator: null,
  carrier: "dhl",
  registrationStatus: null,
};
const STATUS = { label: "En tránsito", phase: "en_transito" } as any;

const row = (id: number, submissionId: string, action = "CAMBIO") => ({
  order: ORDER,
  status: STATUS,
  product: {
    id,
    submissionId,
    title: `Garment ${id}`,
    variant_title: "M",
    quantity: 1,
    price: "50.00",
    action,
    refunded: false,
    new_variant_title: null,
    new_product_info: null,
  },
});

afterEach(() => {
  cleanup();
  clicked.length = 0;
});

describe("ReturnsTable settlement actions", () => {
  it("renders one exchange action PER SUBMISSION, each settling its own submission's row", async () => {
    const { default: ReturnsTable } = await import("@/app/dashboard/components/ReturnsTable");
    render(
      <ReturnsTable
        returns={[
          row(1, "A"),
          row(2, "B"),
          row(3, "A"),
          row(4, "B"),
        ] as any}
      />
    );
    const buttons = screen.getAllByRole("button", { name: /Process the exchange/ });
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Process the exchange A for #311000 — 2 garments in one order",
      "Process the exchange B for #311000 — 2 garments in one order",
    ]);
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    expect(clicked).toEqual([
      { submissionId: "A", rowId: 1 },
      { submissionId: "B", rowId: 2 },
    ]);
  });

  it("F3b: a registration incident is shown beside the status (display only)", async () => {
    const r = { ...row(1, "A"), order: { ...ORDER, registrationException: "EXCEPTION_WAREHOUSE" } };
    const { default: ReturnsTable } = await import("@/app/dashboard/components/ReturnsTable");
    render(<ReturnsTable returns={[r] as any} />);
    expect(screen.getByText("Incidencia: EXCEPTION_WAREHOUSE")).toBeTruthy();
  });

  it("F3b: no incident, no incident badge", async () => {
    const { default: ReturnsTable } = await import("@/app/dashboard/components/ReturnsTable");
    render(<ReturnsTable returns={[row(1, "A")] as any} />);
    expect(screen.queryByText(/^Incidencia:/)).toBeNull();
  });

  it("a lone exchange line of a submission keeps its own row button", async () => {
    const { default: ReturnsTable } = await import("@/app/dashboard/components/ReturnsTable");
    render(<ReturnsTable returns={[row(1, "A"), row(2, "B")] as any} />);
    expect(screen.queryAllByRole("button", { name: /Process the exchange/ })).toEqual([]);
    expect(screen.getAllByRole("button", { name: /^Refund Garment/ })).toHaveLength(2);
  });

  it("shows a line's total, rounded once: 2 units stored at 15.505 are 31.01 €, never 15.505 or 31.02", async () => {
    const { default: ReturnsTable } = await import("@/app/dashboard/components/ReturnsTable");
    const r = row(1, "A", "DEVOLUCIÓN");
    r.product = { ...r.product, quantity: 2, price: "15.505" };
    render(<ReturnsTable returns={[r] as any} />);
    expect(screen.getByRole("columnheader", { name: "Line total" })).toBeTruthy();
    expect(screen.getByText("31.01 €")).toBeTruthy();
    expect(screen.queryByText(/15\.505/)).toBeNull();
  });
});
