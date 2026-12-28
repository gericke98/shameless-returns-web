// @vitest-environment jsdom

// WHEN the tracking-capture panel is offered, which is a different question
// from "is this a self-booked order".
//
// Before F4-2 the gate was order columns (`returnMethod`, `returnSubmittedAt`,
// `locator`), which named no submission. It is now one state per live
// self-booked submission, from its tracking attempts.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

afterEach(cleanup);

// The panel itself is rendered in full by trackingCapture.render.test.tsx.
// Here it only has to be identifiable, and its real module imports a server
// action that pulls in the database.
vi.mock("@/app/[id]/components/trackingCapture", () => ({
  TrackingCapture: ({ id, submissionId }: { id: string; submissionId: string }) => (
    <div data-testid="tracking-capture" data-submission={submissionId}>{id}</div>
  ),
}));

// The wizard below the panel is not what this test is about, and its real tree
// reaches db/drizzle through the edit dialog.
vi.mock("@/app/[id]/windows/orderWindow", () => ({
  OrderWindow: () => <div data-testid="wizard" />,
}));
vi.mock("@/app/[id]/components/buttons/asyncButton", () => ({
  AsyncButton: () => <button type="button">Submit</button>,
}));
vi.mock("@/app/[id]/windows/header", () => ({ Header: () => <div /> }));

import { en } from "@/lib/i18n/en";
vi.mock("@/lib/i18n/context", () => ({
  useT: () => en,
  useLocale: () => "en",
}));

import { ClientOrder } from "@/app/[id]/clientOrder";

/** The order, with the server-read SELF tracking states (F4-2 §3). */
function renderOrder(selfTracking: Array<{ submissionId: string; state: "awaiting" | "pending" | "verified" }>) {
  const order = { id: "13221047697734", orderNumber: "#1", email: "customer@example.com" };
  render(
    <ClientOrder
      name="Ferran"
      items={[]}
      order={order as any}
      id={order.id}
      allProducts={[]}
      selfTracking={selfTracking}
      facts={new Map()}
      confirmedAmounts={{}}
      defaultMethod="CORREOS"
    />
  );
}

const panel = () => screen.queryAllByTestId("tracking-capture");

// F4-2 §3: the gate is the submission's attempts, read on the server
// (lib/selfTracking.ts selfTrackingStates), never order columns.
describe("the tracking-capture panel", () => {
  it("is offered for a live self-booked submission with no open attempt, bound to that submission", () => {
    renderOrder([{ submissionId: "sub-1", state: "awaiting" }]);
    expect(panel().map((p) => p.dataset.submission)).toEqual(["sub-1"]);
  });

  it("is not offered when the server lists no self-booked submission (none, abandoned checkout, another method)", () => {
    renderOrder([]);
    expect(panel()).toEqual([]);
  });

  it("is replaced by the waiting note while ops reviews the number", () => {
    renderOrder([{ submissionId: "sub-1", state: "pending" }]);
    expect(panel()).toEqual([]);
    expect(screen.getByText(en.tracking.pending)).toBeTruthy();
  });

  it("is withdrawn once the number is verified", () => {
    renderOrder([{ submissionId: "sub-1", state: "verified" }]);
    expect(panel()).toEqual([]);
  });

  it("one panel per awaiting submission", () => {
    renderOrder([
      { submissionId: "sub-1", state: "awaiting" },
      { submissionId: "sub-2", state: "verified" },
      { submissionId: "sub-3", state: "awaiting" },
    ]);
    expect(panel().map((p) => p.dataset.submission)).toEqual(["sub-1", "sub-3"]);
  });
});
