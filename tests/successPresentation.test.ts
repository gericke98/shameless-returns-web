import { describe, expect, it } from "vitest";
import { successView, type SuccessEffect, type SuccessInput } from "@/lib/successPresentation";
import { plannedEffects } from "@/lib/lifecycle/lanes";

// F4-2 §4 / R9 / rev 3 Q5: what /success?submission=<id> shows, per lane and
// outcome, from the submission's own planned effects (lib/lifecycle/lanes.ts).

type Lane = "CORREOS" | "AMPHORA" | "SELF";
const BOOKING: Record<Lane, string> = { CORREOS: "correos_label", AMPHORA: "amphora_create", SELF: "amphora_create" };

/** The lane's real plan; effects up to `upTo` (inclusive) in `state`, the rest undispatched. */
function plan(lane: Lane, set: Record<string, Partial<SuccessEffect>> = {}): SuccessEffect[] {
  return plannedEffects(lane, { domesticPreregister: true }).map((p, i) => ({
    kind: p.kind,
    seq: i + 1,
    state: "undispatched",
    resolution: null,
    ...(set[p.kind] ?? {}),
  }));
}
const confirmedThroughBooking = (lane: Lane) => {
  const effects = plan(lane);
  const at = effects.findIndex((e) => e.kind === BOOKING[lane]);
  return effects.map((e, i) => (i <= at ? { ...e, state: "confirmed" } : e));
};
const input = (over: Partial<SuccessInput>): SuccessInput => ({
  state: "processing",
  method: "CORREOS",
  effects: plan("CORREOS"),
  labelStored: false,
  tracking: null,
  ...over,
});
const TRACK = { locator: "PQ1ES", carrier: "CORREOS", carrierUrl: "https://correos/PQ1ES" };

describe("the submission's state", () => {
  it("no submission (no session, unknown or another order's id) → generic", () => {
    expect(successView(null)).toEqual({ kind: "generic" });
  });
  it("awaiting payment → payment pending; failed → needs attention; discarded → generic", () => {
    expect(successView(input({ state: "awaiting_payment" }))).toEqual({ kind: "payment-pending" });
    expect(successView(input({ state: "failed" }))).toEqual({ kind: "needs-attention" });
    for (const state of ["superseded", "abandoned", "cancelled"]) expect(successView(input({ state }))).toEqual({ kind: "generic" });
  });
});

describe.each<Lane>(["CORREOS", "AMPHORA", "SELF"])("%s", (lane) => {
  it("booking effects still undispatched or dispatched → processing (A1)", () => {
    expect(successView(input({ method: lane, effects: plan(lane) }))).toEqual({ kind: "processing" });
    expect(successView(input({ method: lane, effects: plan(lane, { [BOOKING[lane]]: { state: "dispatched" } }) }))).toEqual({
      kind: "processing",
    });
  });

  it("an unknown outcome up to the booking → taking longer; refused or rejected → needs attention", () => {
    expect(successView(input({ method: lane, effects: plan(lane, { shopify_return: { state: "confirmed" }, [BOOKING[lane]]: { state: "unknown" } }) })).kind).toBe(
      "taking-longer"
    );
    for (const state of ["refused", "rejected"]) {
      expect(successView(input({ method: lane, effects: plan(lane, { shopify_return: { state } }) })).kind).toBe("needs-attention");
    }
    expect(
      successView(input({ method: lane, effects: plan(lane, { shopify_return: { state: "resolved", resolution: "rejected" } }) })).kind
    ).toBe("needs-attention");
  });

  // cm-plan N1 R2-7: an AMPHORA collection is "booked" only once its request
  // is confirmed — the request, not the create, decides (below).
  const BOOKED_REQUEST = { state: "confirmed", confirmedDate: "2027-01-12" };
  const done = lane === "AMPHORA" ? { kind: "collection-booked", date: "2027-01-12", tracking: TRACK } : { kind: "booked", lane, tracking: TRACK };

  it("confirmed through the booking effect (an operator's confirmation counts) → booked with the registration's tracking", () => {
    const effects = confirmedThroughBooking(lane).map((e) => (e.kind === "shopify_return" ? { ...e, state: "resolved", resolution: "confirmed" } : e));
    expect(successView(input({ method: lane, effects, labelStored: true, tracking: TRACK, collection: BOOKED_REQUEST }))).toEqual(done);
  });

  it("notify outcomes never change the page", () => {
    const effects = confirmedThroughBooking(lane).map((e) => (e.kind === "notify" ? { ...e, state: "refused" } : e));
    expect(successView(input({ method: lane, effects, labelStored: true, tracking: TRACK, collection: BOOKED_REQUEST })).kind).toBe(done.kind);
  });
});

describe("AMPHORA reads its collection request (cm-plan N1 R2-7)", () => {
  const created = confirmedThroughBooking("AMPHORA");
  const amphora = (collection: SuccessInput["collection"], over: Partial<SuccessInput> = {}) =>
    successView(input({ method: "AMPHORA", effects: created, tracking: null, collection, ...over }));

  it("planned or asked → arranging (no date: Amphora has not confirmed one)", () => {
    for (const state of ["planned", "asked"]) expect(amphora({ state, confirmedDate: null })).toEqual({ kind: "collection-requested" });
  });
  it("confirmed → booked for the CONFIRMED date, with the tracking when the parcel has one", () => {
    expect(amphora({ state: "confirmed", confirmedDate: "2027-01-12" })).toEqual({ kind: "collection-booked", date: "2027-01-12", tracking: null });
    expect(amphora({ state: "confirmed", confirmedDate: "2027-01-12" }, { tracking: TRACK })).toEqual({ kind: "collection-booked", date: "2027-01-12", tracking: TRACK });
  });
  it("no request, a failed ask, or one whose target is no longer current (read as none) → needs attention; never 'booked' from the create alone", () => {
    expect(amphora(null)).toEqual({ kind: "needs-attention" });
    expect(amphora(undefined)).toEqual({ kind: "needs-attention" });
    expect(amphora({ state: "failed", confirmedDate: null })).toEqual({ kind: "needs-attention" });
    expect(amphora({ state: "invalidated", confirmedDate: "2027-01-12" })).toEqual({ kind: "needs-attention" });
  });
  it("pinned unchanged: CORREOS and SELF never read a request — the same view with or without one", () => {
    for (const lane of ["CORREOS", "SELF"] as const) {
      const effects = confirmedThroughBooking(lane);
      const without = successView(input({ method: lane, effects, labelStored: true, tracking: TRACK }));
      expect(without).toEqual({ kind: "booked", lane, tracking: TRACK });
      expect(successView(input({ method: lane, effects, labelStored: true, tracking: TRACK, collection: { state: "asked", confirmedDate: null } }))).toEqual(without);
    }
  });
});

it("CORREOS: the label effect confirmed with no PDF stored → label pending", () => {
  expect(successView(input({ effects: confirmedThroughBooking("CORREOS"), labelStored: false }))).toEqual({ kind: "label-pending" });
});
