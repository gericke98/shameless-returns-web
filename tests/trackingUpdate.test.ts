import { describe, expect, it } from "vitest";
import { keyForPhase } from "@/lib/trackingUpdate";

describe("keyForPhase", () => {
  it("maps both travelling phases onto one key", () => {
    // Otherwise a parcel moving depot -> depot -> out-for-delivery emails
    // three times about a journey the customer cannot act on.
    expect(keyForPhase("en_transito")).toBe("in_transit");
    expect(keyForPhase("en_reparto")).toBe("in_transit");
  });

  it("maps the milestones customers actually ask about", () => {
    expect(keyForPhase("admitido")).toBe("accepted");
    expect(keyForPhase("entregado")).toBe("received");
    expect(keyForPhase("incidencia")).toBe("problem");
  });

  it("has no key for a phase that is not news", () => {
    expect(keyForPhase("prerregistrado")).toBeNull();
    expect(keyForPhase("sin_informacion")).toBeNull();
  });
});
