// @vitest-environment jsdom

// The dashboard's "Tracking to confirm" (17track plan R4-5): a row the
// automatic check still owns says so, with its deadline in Madrid time, and
// keeps Confirm/Reject (an operator may decide early; the writes are CASes).

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("@/actions/selfTrackingReview", () => ({ confirmSelfTracking: vi.fn(), rejectSelfTracking: vi.fn() }));
vi.mock("@/lib/callAction", () => ({ useCallAction: () => vi.fn() }));

import SelfTrackingReview, { checkingUntil, type TrackingToConfirm } from "@/app/dashboard/components/SelfTrackingReview";

const row = (autoUntil: string | null, attemptId = "a1"): TrackingToConfirm => ({
  attemptId,
  orderId: "900",
  orderNumber: "#900",
  email: "c@example.com",
  carrier: "UPS",
  locator: "1Z3EF3226828092006",
  carrierUrl: "https://ups/1Z3EF3226828092006",
  autoUntil,
});

afterEach(cleanup);

describe("SelfTrackingReview", () => {
  it("an auto-checked row shows its deadline (Madrid time) and still offers Confirm and Reject", () => {
    render(<SelfTrackingReview rows={[row("2026-12-05T13:00:00.000Z")]} />);
    expect(screen.getByText("Checking automatically until 5 Dec, 14:00")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
  });

  it("a row ops own shows no automatic check", () => {
    render(<SelfTrackingReview rows={[row(null)]} />);
    expect(screen.queryByText(/Checking automatically/)).toBeNull();
  });

  it("formats summer time too", () => {
    expect(checkingUntil("2026-07-01T08:30:00.000Z")).toBe("Checking automatically until 1 Jul, 10:30");
  });
});
