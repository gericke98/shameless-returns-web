import { describe, expect, it } from "vitest";
import { residualNeed, unrefundedUnownedPopulation } from "@/lib/settlement/reconcile";

// F4-4a §6.3 [F3]: the confirmed rows not marked settled that hold no
// terminal state — the population postcondition (a) must drive to zero.
const row = (id: number, refunded = false) => ({ productsorderId: id, refunded });
const none = { owned: new Set<number>(), done: new Set<number>(), disposed: new Set<number>() };

describe("unrefunded-unowned population", () => {
  it("takes unrefunded rows with no live submission, no done op and no disposition", () => {
    const facts = [row(1), row(2), row(3), row(4), row(5, true)];
    const out = unrefundedUnownedPopulation(facts, {
      owned: new Set([2]),
      done: new Set([3]),
      disposed: new Set([4]),
    });
    expect(out.map((r) => r.productsorderId)).toEqual([1]);
  });

  it("a settled (refunded) row is R1's, never this population's", () => {
    expect(unrefundedUnownedPopulation([row(1, true)], none)).toEqual([]);
  });
});

describe("residualNeed — the one command that ends each row", () => {
  const ids = { returnId: "gid://shopify/Return/1", returnLineItemId: "gid://shopify/ReturnLineItem/1", settled: true };
  it("no identity → dispose, whatever the class", () => {
    expect(residualNeed({ returnId: null, returnLineItemId: null, settled: true }, { cls: "unpaid" })).toMatch(/dispose \(missing identity\)/);
  });
  it("F-B8R3-4: an unsettled unpaid row → registration-ops dispose (D1 = B: its approval writer refuses it)", () => {
    expect(residualNeed({ ...ids, settled: false }, { cls: "unpaid" })).toMatch(/^registration-ops dispose/);
    // A writer still exists for an unsettled paid or ambiguous row.
    expect(residualNeed({ ...ids, settled: false }, { cls: "paid" })).toMatch(/--write/);
    expect(residualNeed({ ...ids, settled: false }, { cls: "ambiguous" })).toMatch(/resolve-operation/);
  });
  it("settled unpaid → a parcel decision; paid → the --write; ambiguous → resolve-operation", () => {
    expect(residualNeed(ids, { cls: "unpaid" })).toMatch(/registration-ops decide/);
    expect(residualNeed(ids, { cls: "paid" })).toMatch(/--write/);
    expect(residualNeed(ids, { cls: "ambiguous" })).toMatch(/resolve-operation/);
  });
});
