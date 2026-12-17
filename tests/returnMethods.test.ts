import { describe, expect, it } from "vitest";
import { defaultMethodFor, resolveReturnMethod } from "@/lib/returnMethods";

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

describe("resolveReturnMethod", () => {
  // Santi, 17 Dec 2026: SELF is no longer offered for a new return. A claim
  // of it (a tab opened before the deploy, a crafted request) is refused, never
  // quietly swapped for one of our lanes: that would book a real, uncancellable
  // parcel the customer did not ask for.
  it("refuses a SELF claim, wherever the order is", () => {
    expect(resolveReturnMethod("SELF", "Italy", true)).toEqual({ ok: false, reason: "self-booking-withdrawn" });
    expect(resolveReturnMethod("SELF", "Spain", true)).toEqual({ ok: false, reason: "self-booking-withdrawn" });
    expect(resolveReturnMethod("SELF", "Italy", false)).toEqual({ ok: false, reason: "self-booking-withdrawn" });
  });

  it("resolves no claim to the address lane", () => {
    expect(resolveReturnMethod(undefined, "Spain", true)).toEqual({ ok: true, method: "CORREOS" });
    expect(resolveReturnMethod(undefined, "Italy", true)).toEqual({ ok: true, method: "AMPHORA" });
  });

  it("never lets the client pick our own lanes either", () => {
    // A Spanish order claiming AMPHORA would book a collection we do not
    // offer domestically. The address decides.
    expect(resolveReturnMethod("AMPHORA", "Spain", true)).toEqual({ ok: true, method: "CORREOS" });
    expect(resolveReturnMethod("CORREOS", "Italy", true)).toEqual({ ok: true, method: "AMPHORA" });
  });

  it("ignores an unknown or non-string claim rather than trusting it", () => {
    expect(resolveReturnMethod("FREE_PLEASE", "Spain", true)).toEqual({ ok: true, method: "CORREOS" });
    expect(resolveReturnMethod({ method: "SELF" }, "Spain", true)).toEqual({ ok: true, method: "CORREOS" });
  });
});
