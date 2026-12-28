// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

// A1 / R9: while the booking is in progress the success page re-renders from
// the server every 5 s, for up to 60 s, then promises the email.

const refresh = vi.fn();
const router = { refresh };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import { SuccessRefresh } from "@/app/success/successRefresh";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  refresh.mockReset();
});

describe("SuccessRefresh", () => {
  it("refreshes every 5 s up to 60 s, then shows the email copy and stops", () => {
    vi.useFakeTimers();
    render(<SuccessRefresh processing="processing…" timedOut="we'll email you" />);
    expect(screen.getByText("processing…")).toBeTruthy();

    act(() => vi.advanceTimersByTime(5_000));
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(50_000));
    expect(refresh).toHaveBeenCalledTimes(11);
    act(() => vi.advanceTimersByTime(5_000));
    expect(screen.getByText("we'll email you")).toBeTruthy();
    act(() => vi.advanceTimersByTime(60_000));
    expect(refresh).toHaveBeenCalledTimes(11);
  });
});
