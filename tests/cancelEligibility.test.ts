import { describe, expect, it } from "vitest";
import { cancelEligibility, MOVED_STATUSES, type CancellableReturn } from "@/lib/cancelEligibility";

// F4-2 R3/R4: may the customer cancel THIS submission? From its own data — its
// state, settlement, its registration's status and its tracking attempts —
// never the order row.

const ret = (over: Partial<CancellableReturn> = {}): CancellableReturn => ({
  state: "accepted",
  method: "CORREOS",
  settling: false,
  registrationStatus: null,
  registrationException: null,
  attemptDispatched: false,
  ...over,
});

describe("cancelEligibility", () => {
  it("F3: an incident stored apart from the ranked status (any lane) blocks cancel", () => {
    for (const method of ["SELF", "CORREOS", "AMPHORA"]) {
      for (const registrationException of ["EXCEPTION", "EXCEPTION_WAREHOUSE"]) {
        expect(cancelEligibility(ret({ method, registrationStatus: "PENDING", registrationException }), "not-moved")).toEqual({
          cancellable: false,
          reason: "in-transit",
        });
      }
    }
  });

  it("an accepted, unsettled, unmoved return is cancellable", () => {
    expect(cancelEligibility(ret(), "not-moved")).toEqual({ cancellable: true });
  });

  it("no live submission, or a cancelled one → no-return", () => {
    expect(cancelEligibility(null, "not-moved")).toEqual({ cancellable: false, reason: "no-return" });
    expect(cancelEligibility(ret({ state: "cancelled" }), "not-moved")).toEqual({ cancellable: false, reason: "no-return" });
  });

  it("still being booked, failed, or settlement has it → already-settled (settled reported before movement)", () => {
    for (const state of ["processing", "failed"]) {
      expect(cancelEligibility(ret({ state }), "not-moved")).toEqual({ cancellable: false, reason: "already-settled" });
    }
    expect(cancelEligibility(ret({ settling: true, registrationStatus: "RECEIVED" }), "moved")).toEqual({
      cancellable: false,
      reason: "already-settled",
    });
  });

  it.each(MOVED_STATUSES)("registration status %s → in-transit, on every lane", (status) => {
    for (const method of ["CORREOS", "AMPHORA", "SELF"]) {
      expect(cancelEligibility(ret({ method, registrationStatus: status }), "not-moved")).toEqual({ cancellable: false, reason: "in-transit" });
    }
  });

  it("APROVED (one P) is not movement", () => {
    expect(cancelEligibility(ret({ registrationStatus: "APROVED" }), "not-moved")).toEqual({ cancellable: true });
  });

  it("R4: a submitted or verified attempt is dispatched — in-transit even when the carrier reads nothing", () => {
    expect(cancelEligibility(ret({ method: "SELF", attemptDispatched: true }), "not-moved")).toEqual({ cancellable: false, reason: "in-transit" });
  });

  it("SELF with no attempt: cancellable without asking any carrier (unreadable is not a reason)", () => {
    expect(cancelEligibility(ret({ method: "SELF" }), "unreadable")).toEqual({ cancellable: true });
  });

  it("Correos movement → in-transit; an unreadable carrier → carrier-unreadable", () => {
    expect(cancelEligibility(ret(), "moved")).toEqual({ cancellable: false, reason: "in-transit" });
    expect(cancelEligibility(ret({ method: "AMPHORA" }), "unreadable")).toEqual({ cancellable: false, reason: "carrier-unreadable" });
  });
});
