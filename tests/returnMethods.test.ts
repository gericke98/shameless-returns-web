import { describe, expect, it } from "vitest";
import { admitLaneClaims, defaultMethodFor } from "@/lib/returnMethods";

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

describe("admitLaneClaims", () => {
  // Santi, 17 Dec 2026: SELF is no longer offered for a new return. A request
  // names a lane in two places (the legacy claim, the shown terms); SELF in
  // either is refused, never quietly swapped for one of our lanes: that would
  // book a real, uncancellable parcel the customer did not ask for.
  const terms = (method: "CORREOS" | "AMPHORA" | "SELF") => ({ method, feeCents: 850 });

  it("refuses SELF claimed, shown, or both", () => {
    expect(admitLaneClaims("SELF", terms("CORREOS"))).toEqual({ refusal: "self-booking-withdrawn" });
    expect(admitLaneClaims(undefined, terms("SELF"))).toEqual({ refusal: "self-booking-withdrawn" });
    expect(admitLaneClaims("CORREOS", terms("SELF"))).toEqual({ refusal: "self-booking-withdrawn" });
    expect(admitLaneClaims("SELF", terms("SELF"))).toEqual({ refusal: "self-booking-withdrawn" });
  });

  it("admits any other claim unchanged: the address decides the lane, the comparison judges the terms", () => {
    expect(admitLaneClaims(undefined, terms("CORREOS"))).toEqual({ shown: terms("CORREOS") });
    expect(admitLaneClaims("CORREOS", terms("AMPHORA"))).toEqual({ shown: terms("AMPHORA") });
    expect(admitLaneClaims("FREE_PLEASE", terms("AMPHORA"))).toEqual({ shown: terms("AMPHORA") });
    expect(admitLaneClaims({ method: "SELF" }, terms("CORREOS"))).toEqual({ shown: terms("CORREOS") });
  });
});
