import { describe, expect, it } from "vitest";
import { admissionHold, decideAutoApprove, RECEIPT_BOUND_DAYS, type GateInput, type GateVerdict } from "@/lib/autoApproveGate";
import { observeCount } from "@/lib/parcels/receipt";

const NOW = new Date("2026-08-25T12:00:00Z");
const DAY = 86_400_000;

// F4-3 §8: the gate decides ONE submission's uncovered lines in ONE parcel.
// Whether the goods came back is the parcel's aggregate receipt decision
// (lib/parcels/receipt.ts), handed in per row; the gate adds the STORED
// Amphora status (D6), the grace period, the receipt and carrier bounds, and
// Shopify's word on whether we already paid. Every hold is typed: wait,
// investigate (a cause), or shortfall.
function input(over: Partial<GateInput> = {}): GateInput {
  return {
    lines: [{ id: "l1", shopify_return_id: "gid://shopify/Return/1", receipt: "covered" }],
    facts: { status: "RECEIVED", statusException: null, receivedAt: new Date("2026-08-17T12:56:05Z"), disputed: null },
    shopifyReturnStatus: { "gid://shopify/Return/1": "OPEN" },
    now: NOW,
    graceDays: 2,
    ...over,
  };
}
const facts = (over: Partial<NonNullable<GateInput["facts"]>>) => ({ ...input().facts!, ...over });
const hold = (v: GateVerdict) => (v.settle ? null : v.hold);

describe("decideAutoApprove — the happy path", () => {
  it("settles a received, unpaid, out-of-grace return", () => {
    expect(decideAutoApprove(input())).toEqual({ settle: true, lines: [expect.objectContaining({ id: "l1" })] });
  });

  it("accepts every warehouse status in the allowlist", () => {
    for (const s of ["RECEIVED", "PROCESSING_WAREHOUSE", "FINISHED"]) {
      expect(decideAutoApprove(input({ facts: facts({ status: s }) })).settle, s).toBe(true);
    }
  });

  it("a candidate always has a line: an empty one is a caller bug, never a silent no-op", () => {
    expect(() => decideAutoApprove(input({ lines: [] }))).toThrow();
  });
});

describe("decideAutoApprove — D6: stored facts only, and disputed facts are a person's", () => {
  it("an open terminal conflict or provider-status investigation holds, before anything else is read", () => {
    for (const cause of ["terminal_conflict", "provider_status"] as const) {
      const v = decideAutoApprove(input({ facts: facts({ status: "FINISHED", disputed: cause }) }));
      expect(hold(v)).toEqual({ kind: "investigate", cause, reason: `receipt:facts-disputed:${cause}`, blockedSince: null, about: "parcel" });
    }
  });

  it("a stored exception is an investigation even while the rank says the warehouse has it", () => {
    const v = decideAutoApprove(input({ facts: facts({ statusException: "EXCEPTION_DAMAGED" }) }));
    expect(hold(v)).toMatchObject({ kind: "investigate", cause: "status_exception", reason: "status-exception:EXCEPTION_DAMAGED" });
  });

  it("FINISHED_REJECTED is the warehouse's refusal: an investigation", () => {
    expect(hold(decideAutoApprove(input({ facts: facts({ status: "FINISHED_REJECTED" }) })))).toMatchObject({
      kind: "investigate",
      cause: "rejected_by_warehouse",
    });
  });

  it("no Amphora record at all: an investigation", () => {
    expect(hold(decideAutoApprove(input({ facts: null })))).toMatchObject({ kind: "investigate", cause: "no_registration_record" });
  });
});

describe("decideAutoApprove — before receipt: a wait inside its bound, an investigation after (§8, A4, D2)", () => {
  const travelling = (over: Partial<NonNullable<GateInput["facts"]>>) =>
    input({ lines: [{ id: "l1", shopify_return_id: "gid://shopify/Return/1", receipt: "not_in_warehouse" }], facts: facts({ status: "APROVED", receivedAt: null, ...over }) });

  it("no dispatch evidence: a wait (the SELF run owns a parcel never posted)", () => {
    expect(hold(decideAutoApprove(travelling({})))).toMatchObject({ kind: "wait", wait: "awaiting-dispatch" });
  });

  it(`dispatched less than ${RECEIPT_BOUND_DAYS} days ago: a wait`, () => {
    const v = decideAutoApprove(travelling({ dispatchedAt: new Date(NOW.getTime() - (RECEIPT_BOUND_DAYS - 1) * DAY) }));
    expect(hold(v)).toMatchObject({ kind: "wait", wait: "awaiting-receipt" });
  });

  it(`dispatched ${RECEIPT_BOUND_DAYS} days ago and still not received: stalled-before-receipt, anchored at the evidence`, () => {
    const at = new Date(NOW.getTime() - RECEIPT_BOUND_DAYS * DAY);
    const v = decideAutoApprove(travelling({ dispatchedAt: at }));
    expect(hold(v)).toMatchObject({ kind: "investigate", cause: "stalled_before_receipt", blockedSince: at });
  });

  it("the bound applies to a stored status outside the warehouse too, not only to a receipt outcome", () => {
    const at = new Date(NOW.getTime() - 30 * DAY);
    const v = decideAutoApprove(input({ facts: facts({ status: "TRAVELLING", receivedAt: null, dispatchedAt: at }) }));
    expect(hold(v)).toMatchObject({ kind: "investigate", cause: "stalled_before_receipt", blockedSince: at });
  });

  it("AMPHORA lane, create confirmed, no carrier for under 48 h: a wait", () => {
    const v = decideAutoApprove(travelling({ lane: "AMPHORA", locator: null, createConfirmedAt: new Date(NOW.getTime() - 47 * 3_600_000) }));
    expect(hold(v)).toMatchObject({ kind: "wait", wait: "awaiting-carrier" });
  });

  it("D2: AMPHORA lane, no carrier 48 h after the create was confirmed: no-carrier-assigned, anchored at the create", () => {
    const at = new Date(NOW.getTime() - 48 * 3_600_000);
    const v = decideAutoApprove(travelling({ lane: "AMPHORA", locator: null, createConfirmedAt: at, dispatchedAt: at }));
    expect(hold(v)).toMatchObject({ kind: "investigate", cause: "no_carrier_assigned", blockedSince: at });
  });

  it("D2 is the AMPHORA lane's only: a SELF parcel with no stored number is judged by its dispatch evidence", () => {
    const at = new Date(NOW.getTime() - 3 * DAY);
    const v = decideAutoApprove(travelling({ lane: "SELF", locator: null, createConfirmedAt: at, dispatchedAt: at }));
    expect(hold(v)).toMatchObject({ kind: "wait", wait: "awaiting-receipt" });
  });
});

describe("decideAutoApprove — Shopify says whether we already paid", () => {
  it("a CLOSED return with a payable line — 52 of 168 lines were in this state", () => {
    const v = decideAutoApprove(input({ shopifyReturnStatus: { "gid://shopify/Return/1": "CLOSED" } }));
    expect(hold(v)).toMatchObject({ kind: "investigate", cause: "closed_in_shopify_with_payable_lines", about: "submission" });
  });

  it("a CANCELED return", () => {
    const v = decideAutoApprove(input({ shopifyReturnStatus: { "gid://shopify/Return/1": "CANCELED" } }));
    expect(hold(v)).toMatchObject({ kind: "investigate", cause: "non_open_shopify_return", reason: "non_open_shopify_return:CANCELED" });
  });

  it("a status that could not be read — absence is never OPEN", () => {
    expect(hold(decideAutoApprove(input({ shopifyReturnStatus: {} })))).toMatchObject({ kind: "investigate", cause: "unreadable_shopify_read" });
  });

  it("a line carrying no return id", () => {
    const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], shopify_return_id: null }] }));
    expect(hold(v)).toMatchObject({ kind: "investigate", cause: "missing_return_identity", reason: "missing_return_identity:l1" });
  });

  it("R10: an approved money-only obligation holding its reservation is admitted whatever the return says", () => {
    const line = { ...input().lines[0], approvedReserved: true };
    for (const status of ["CLOSED", "CANCELED", undefined]) {
      const v = decideAutoApprove(input({ lines: [line], shopifyReturnStatus: status ? { "gid://shopify/Return/1": status } : {} }));
      expect(v.settle, String(status)).toBe(true);
    }
  });
});

describe("decideAutoApprove — the grace period", () => {
  it("received an hour ago: a wait", () => {
    const v = decideAutoApprove(input({ facts: facts({ receivedAt: new Date("2026-08-25T11:00:00Z") }) }));
    expect(hold(v)).toEqual({ kind: "wait", wait: "within-grace", reason: "within-grace" });
  });

  it("counted at the warehouse with no receipt time to measure from: an investigation", () => {
    expect(hold(decideAutoApprove(input({ facts: facts({ receivedAt: null }) })))).toMatchObject({ kind: "investigate", cause: "no_receipt_time" });
  });
});

describe("decideAutoApprove — the parcel's receipt decides the goods (F4-4a)", () => {
  it("short is the shortfall case, not an investigation", () => {
    const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], receipt: "short" }] }));
    expect(hold(v)).toEqual({ kind: "shortfall", reason: "receipt:short:l1" });
  });

  for (const outcome of ["not_counted", "awaiting_registration", "no_registration_record"] as const) {
    it(`a row whose parcel says ${outcome}: an investigation of that cause`, () => {
      const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], receipt: outcome }] }));
      expect(hold(v)).toMatchObject({ kind: "investigate", cause: outcome, reason: `receipt:${outcome}:l1` });
    });
  }

  it("one uncovered row holds every row of the parcel", () => {
    const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], id: "l1" }, { ...input().lines[0], id: "l2", receipt: "short" }] }));
    expect(hold(v)).toMatchObject({ reason: "receipt:short:l2" });
  });

  it("a row in no live parcel is never settled", () => {
    const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], receipt: null }] }));
    expect(hold(v)).toMatchObject({ kind: "investigate", cause: "no_registration_record", reason: "receipt:no_registration_record:l1" });
  });
});

describe("admissionHold — an admission refusal, typed by KIND (R2-3: no reason string is parsed)", () => {
  const h = (r: any) => admissionHold(r, "held:x");
  it("passing refusals are waits; holds with their own record are settlement holds; the rest a person's", () => {
    expect(h({ kind: "budget-exhausted" }).kind).toBe("wait");
    expect(h({ kind: "cancelling" }).kind).toBe("wait");
    expect(h({ kind: "contention" })).toMatchObject({ kind: "wait", wait: "admission-retry" });
    expect(h({ kind: "cap-reached" })).toMatchObject({ kind: "wait", wait: "admission-retry" });
    expect(h({ kind: "observation-changed" })).toMatchObject({ kind: "wait", wait: "observation-refused" });
    expect(h({ kind: "stock-unreadable", failure: { kind: "amphora-http", status: 500 } }).kind).toBe("wait");
    expect(h({ kind: "stock-short", holdId: "h" }).kind).toBe("settlement-hold");
    expect(h({ kind: "settlement-hold", holdId: "h", cause: "operator", resolution: "manual" }).kind).toBe("settlement-hold");
    expect(h({ kind: "settlement-hold", holdId: "h", cause: "operator", resolution: null })).toMatchObject({ kind: "investigate", cause: "admission_refused" });
    expect(h({ kind: "receipt", outcome: "short", registrationId: "r", sku: "S", productsorderId: 12 })).toMatchObject({ kind: "shortfall" });
    expect(h({ kind: "receipt", outcome: "not_counted", registrationId: "r", sku: "S", productsorderId: 12 })).toMatchObject({ kind: "investigate", cause: "not_counted" });
    expect(h({ kind: "closed-without-reservation", registrationId: null, sku: null, productsorderId: 1 })).toMatchObject({ kind: "investigate", cause: "closed_in_shopify_with_payable_lines" });
    expect(h({ kind: "shopify-unreadable", subject: "gid://shopify/Return/1" })).toMatchObject({ kind: "investigate", cause: "unreadable_shopify_read" });
    // A plan refusal whose TEXT looks like an unreadable read is still a plan refusal: only the kind decides.
    expect(h({ kind: "plan", reason: "shopify-unreadable:timeout" })).toMatchObject({ kind: "investigate", cause: "admission_refused" });
    expect(h({ kind: "plan", reason: "rejected:gift_card" })).toMatchObject({ kind: "investigate", cause: "admission_refused" });
  });
});

describe("observeCount — what one by-id Amphora read can say", () => {
  const ret = (over: Record<string, unknown> = {}) => ({
    internal_status: "RECEIVED",
    time_processed: "2026-08-17T13:00:00",
    items: [{ sku: "20250503", quantity: "1", quantity_received: "1" }],
    ...over,
  });

  it('counts strings as numbers ("0" is truthy, and still zero)', () => {
    expect(observeCount(ret({ items: [{ sku: "A", quantity: "1", quantity_received: "0" }] }) as any)).toEqual({ kind: "counted", items: { A: 0 } });
    expect(observeCount(ret({ items: [{ sku: "A", quantity: 1, quantity_received: 1 }] }) as any)).toEqual({ kind: "counted", items: { A: 1 } });
  });

  it("sums a SKU over its items", () => {
    expect(observeCount(ret({ items: [
      { sku: "A", quantity: "1", quantity_received: "1" },
      { sku: "A", quantity: "1", quantity_received: "1" },
    ] }) as any)).toEqual({ kind: "counted", items: { A: 2 } });
  });

  it("an unfinished count is not a count: not_counted", () => {
    expect(observeCount(ret({ time_processed: null }) as any)).toEqual({ kind: "not_counted" });
  });

  it("a status outside the warehouse allowlist: not_in_warehouse", () => {
    expect(observeCount(ret({ internal_status: "TRAVELLING" }) as any)).toEqual({ kind: "not_in_warehouse", status: "TRAVELLING" });
  });

  it("an unreadable or missing count makes the whole count unreadable, never a partial supply", () => {
    expect(observeCount(ret({ items: [{ sku: "A", quantity: "1", quantity_received: "n/a" }] }) as any).kind).toBe("unreadable_count");
    expect(observeCount(ret({ items: [{ sku: "A", quantity: "1", quantity_received: null }] }) as any).kind).toBe("unreadable_count");
    expect(observeCount(ret({ items: [{ sku: null, quantity: "1", quantity_received: "1" }] }) as any).kind).toBe("unreadable_count");
  });

  it('M6: a finished count with an EMPTY items list is unreadable ("no-received-items"), never zero received', () => {
    expect(observeCount(ret({ items: [] }) as any)).toEqual({ kind: "unreadable_count", reason: "no-received-items" });
    // Not finished yet: an empty list is simply not a count.
    expect(observeCount(ret({ items: [], time_processed: null }) as any)).toEqual({ kind: "not_counted" });
  });
});
