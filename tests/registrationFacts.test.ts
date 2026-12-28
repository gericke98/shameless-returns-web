import { describe, expect, it } from "vitest";
import { decideFacts, incidentKey, milestoneKey } from "@/lib/registrationFacts";

// F4-3 §7 / rev 3 Q4: what one Amphora read changes on a parcel. Pure.

const stored = (over: Partial<Parameters<typeof decideFacts>[0]> = {}) => ({
  status: null as string | null,
  statusException: null as string | null,
  providerStatus: null as string | null,
  locator: null as string | null,
  factVersion: 4,
  // K3: the booking recorded (or a CORREOS parcel); the unrecorded case is pinned below.
  collectionClaimable: true,
  ...over,
});

describe("decideFacts", () => {
  it("rank is monotone: higher is written, lower is stale, equal is nothing", () => {
    expect(decideFacts(stored({ status: "APROVED" }), { status: "TRAVELLING" }).status).toBe("TRAVELLING");
    const lower = decideFacts(stored({ status: "RECEIVED" }), { status: "TRAVELLING" });
    expect(lower).toMatchObject({ status: null, stale: expect.any(String), notify: [], countWritable: false });
    expect(decideFacts(stored({ status: "TRAVELLING" }), { status: "travelling " })).toMatchObject({ status: null, notify: [] });
  });

  it("FINISHED vs FINISHED_REJECTED is a conflict for a human, never a write", () => {
    const d = decideFacts(stored({ status: "FINISHED" }), { status: "FINISHED_REJECTED" });
    // D6: and its count is never stored.
    expect(d).toMatchObject({ status: null, conflict: "FINISHED stored, FINISHED_REJECTED observed", countWritable: false });
  });

  it("EXCEPTION* is recorded beside the rank; from NULL it is an incident keyed by the next version", () => {
    const d = decideFacts(stored({ status: "TRAVELLING", locator: "1Z" }), { status: "EXCEPTION_HOLD" });
    expect(d).toMatchObject({ status: null, exception: "EXCEPTION_HOLD", incident: "EXCEPTION_HOLD", notify: [incidentKey(5)] });
    // Still in exception: nothing new to say.
    const again = decideFacts(stored({ status: "TRAVELLING", statusException: "EXCEPTION_HOLD", locator: "1Z" }), { status: "EXCEPTION_HOLD" });
    expect(again).toMatchObject({ exception: undefined, incident: null, notify: [] });
    // No parcel to name: ops is told (incident), the customer is not (no effect).
    expect(decideFacts(stored({ status: "APROVED" }), { status: "EXCEPTION" })).toMatchObject({ incident: "EXCEPTION", notify: [] });
  });

  it("a later non-exception read clears the exception; a journey milestone after an incident is still sent", () => {
    const d = decideFacts(stored({ status: "TRAVELLING", statusException: "EXCEPTION_HOLD", locator: "1Z" }), { status: "RECEIVED" });
    expect(d).toMatchObject({ exception: null, status: "RECEIVED", notify: [milestoneKey("received")] });
  });

  it("journey milestones: in transit when first reached; received when first reached (skipping in transit)", () => {
    expect(decideFacts(stored({ status: "APROVED", locator: "1Z" }), { status: "TRAVELLING" }).notify).toEqual([milestoneKey("in_transit")]);
    expect(decideFacts(stored({ status: "TRAVELLING", locator: "1Z" }), { status: "PROCESSING_WAREHOUSE" }).notify).toEqual([]);
    expect(decideFacts(stored({ status: "APROVED", locator: "1Z" }), { status: "RECEIVED" }).notify).toEqual([milestoneKey("received")]);
  });

  it("tracking is only added: a number arriving is the collection milestone, and replaces in-transit in that read", () => {
    const d = decideFacts(stored({ status: "APROVED" }), { status: "TRAVELLING", carrierNumber: "1Z9", carrier: "", carrierUrl: "u" });
    expect(d.tracking).toEqual({ locator: "1Z9", carrier: "UNKNOWN", carrierUrl: "u" });
    expect(d.notify).toEqual([milestoneKey("collection")]);
    expect(decideFacts(stored({ locator: "PQ1" }), { status: "PENDING", carrierNumber: "CEX9" }).tracking).toBeNull();
  });

  it("D1: a status outside the rank never moves the rank; it is stored as provider_status, cleared by a ranked read", () => {
    expect(decideFacts(stored({ status: "APROVED" }), { status: "CANCELLED" })).toMatchObject({
      status: null,
      unranked: "CANCELLED",
      providerStatus: "CANCELLED",
    });
    // Already stored: kept (undefined), still unranked (the investigation is re-asserted).
    expect(decideFacts(stored({ status: "APROVED", providerStatus: "CANCELLED" }), { status: "CANCELLED" })).toMatchObject({
      unranked: "CANCELLED",
      providerStatus: undefined,
    });
    expect(decideFacts(stored({ status: "APROVED", providerStatus: "CANCELLED" }), { status: "TRAVELLING" })).toMatchObject({
      status: "TRAVELLING",
      providerStatus: null,
    });
    expect(decideFacts(stored({ status: "APROVED" }), { status: "TRAVELLING" }).countWritable).toBe(true);
  });

  it("K3: a carrier number on a parcel whose booking is NOT recorded plans no collection email; a later milestone still goes", () => {
    const d = decideFacts(stored({ status: "APROVED", collectionClaimable: false }), { status: "APROVED", carrier: "UPS", carrierNumber: "1Z9" });
    expect(d.tracking).toMatchObject({ locator: "1Z9", carrier: "UPS" });
    expect(d.notify).toEqual([]);
    // The number and the move in one read: the in-transit email is not swallowed by a collection email never planned.
    const moving = decideFacts(stored({ status: "APROVED", collectionClaimable: false }), { status: "TRAVELLING", carrier: "UPS", carrierNumber: "1Z9" });
    expect(moving.notify).toEqual([milestoneKey("in_transit")]);
  });
});
