import { describe, expect, it } from "vitest";
import { defaultMethodFor, methodClaimRefusal } from "@/lib/returnMethods";

describe("defaultMethodFor", () => {
  it("routes Spain to Correos", () => {
    expect(defaultMethodFor("Spain", true)).toBe("CORREOS");
  });

  it("routes elsewhere to Amphora when the flag is on", () => {
    expect(defaultMethodFor("Italy", true)).toBe("AMPHORA");
  });

  it("falls back to Correos when the Amphora flag is off", () => {
    // Behaviour-identical to the Correos-only flow, which is what the flag
    // being off has always meant.
    expect(defaultMethodFor("Italy", false)).toBe("CORREOS");
  });
});

describe("methodClaimRefusal", () => {
  // Santi, 17 Dec 2026: SELF is no longer offered for a new return. A claim
  // of it (a tab opened before the deploy, a crafted request) is refused, never
  // quietly swapped for one of our lanes: that would book a real, uncancellable
  // parcel the customer did not ask for.
  it("refuses a SELF claim", () => {
    expect(methodClaimRefusal("SELF")).toBe("self-booking-withdrawn");
  });

  it("accepts no claim, and ignores any other claim: the address decides the lane", () => {
    expect(methodClaimRefusal(undefined)).toBeNull();
    expect(methodClaimRefusal("CORREOS")).toBeNull();
    expect(methodClaimRefusal("AMPHORA")).toBeNull();
    expect(methodClaimRefusal("FREE_PLEASE")).toBeNull();
    expect(methodClaimRefusal({ method: "SELF" })).toBeNull();
  });
});
