import { describe, expect, it } from "vitest";
import { decideAutoApprove, type GateInput } from "@/lib/autoApproveGate";
import { observeCount } from "@/lib/parcels/receipt";

const NOW = new Date("2026-08-25T12:00:00Z");

// F4-4a: the gate decides ONE parcel's pending rows. Whether the goods came
// back is the parcel's aggregate receipt decision (lib/parcels/receipt.ts),
// handed in per row; the gate adds the Amphora status, the grace period and
// Shopify's word on whether we already paid.
function input(over: Partial<GateInput> = {}): GateInput {
  return {
    lines: [{ id: "l1", return_id: "gid://shopify/Return/1", refunded: false, confirmed: true, receipt: "covered" }],
    facts: { status: "RECEIVED", statusException: null, receivedAt: new Date("2026-08-17T12:56:05Z"), disputed: null },
    shopifyReturnStatus: { "gid://shopify/Return/1": "OPEN" },
    now: NOW,
    graceDays: 2,
    ...over,
  };
}

describe("decideAutoApprove — the happy path", () => {
  it("settles a received, unpaid, out-of-grace return", () => {
    const verdict = decideAutoApprove(input());
    expect(verdict).toEqual({ settle: true, lines: [expect.objectContaining({ id: "l1" })] });
  });

  it("accepts every warehouse status in the allowlist", () => {
    for (const s of ["RECEIVED", "PROCESSING_WAREHOUSE", "FINISHED"]) {
      const v = decideAutoApprove(input({ facts: { ...input().facts!, status: s } }));
      expect(v.settle, s).toBe(true);
    }
  });
});

describe("decideAutoApprove — Amphora status is an allowlist", () => {
  it("refuses a status we have never seen, rather than assuming it is fine", () => {
    // No EXCEPTION* return exists in live data, so an unknown string is the
    // realistic case — it must not pay anyone out.
    const v = decideAutoApprove(input({ facts: { ...input().facts!, status: "SOMETHING_NEW" } }));
    expect(v).toMatchObject({ settle: false, reason: "status-not-in-warehouse:SOMETHING_NEW" });
  });

  it("refuses a return still travelling", () => {
    const v = decideAutoApprove(input({ facts: { ...input().facts!, status: "TRAVELLING" } }));
    expect(v.settle).toBe(false);
  });

  it("refuses when there is no Amphora record at all", () => {
    expect(decideAutoApprove(input({ facts: null }))).toEqual({
      settle: false, reason: "receipt:no_registration_record", investigate: "no_registration_record",
    });
  });
});

describe("decideAutoApprove — D6: stored facts only, and disputed facts hold", () => {
  it("an open terminal conflict or provider-status investigation holds, before anything else is read", () => {
    for (const cause of ["terminal_conflict", "provider_status"] as const) {
      const v = decideAutoApprove(input({ facts: { ...input().facts!, status: "FINISHED", disputed: cause } }));
      expect(v).toEqual({ settle: false, reason: `receipt:facts-disputed:${cause}` });
    }
  });

  it("a stored exception holds even while the rank says the warehouse has it", () => {
    const v = decideAutoApprove(input({ facts: { ...input().facts!, statusException: "EXCEPTION_DAMAGED" } }));
    expect(v).toEqual({ settle: false, reason: "status-exception:EXCEPTION_DAMAGED" });
  });
});

describe("decideAutoApprove — Shopify says whether we already paid", () => {
  it("refuses a CLOSED return — 52 of 168 lines were in this state", () => {
    const v = decideAutoApprove(input({
      shopifyReturnStatus: { "gid://shopify/Return/1": "CLOSED" },
    }));
    expect(v).toEqual({
      settle: false,
      reason: "closed_in_shopify_with_payable_lines:gid://shopify/Return/1",
      investigate: "closed_in_shopify_with_payable_lines",
    });
  });

  it("refuses a CANCELED return", () => {
    const v = decideAutoApprove(input({
      shopifyReturnStatus: { "gid://shopify/Return/1": "CANCELED" },
    }));
    expect(v).toMatchObject({ settle: false, reason: "non_open_shopify_return:CANCELED" });
  });

  it("refuses when the status could not be read — absence is never OPEN", () => {
    const v = decideAutoApprove(input({ shopifyReturnStatus: {} }));
    expect(v).toMatchObject({ settle: false, reason: "unreadable_shopify_read:gid://shopify/Return/1" });
  });

  it("refuses a line carrying no return id", () => {
    const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], return_id: null }] }));
    expect(v).toMatchObject({ settle: false, reason: "missing_return_identity:l1" });
  });
});

describe("decideAutoApprove — the grace period", () => {
  it("refuses a return received an hour ago", () => {
    const v = decideAutoApprove(input({
      facts: { ...input().facts!, receivedAt: new Date("2026-08-25T11:00:00Z") },
    }));
    expect(v).toMatchObject({ settle: false, reason: "within-grace" });
  });

  it("refuses when there is no receipt timestamp to measure from", () => {
    const v = decideAutoApprove(input({
      facts: { ...input().facts!, receivedAt: null },
    }));
    expect(v).toMatchObject({ settle: false, reason: "no-receipt-timestamp" });
  });
});

describe("decideAutoApprove — nothing to do", () => {
  it("reports nothing-to-settle when every line is already refunded", () => {
    const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], refunded: true }] }));
    expect(v).toMatchObject({ settle: false, reason: "nothing-to-settle" });
  });

  it("ignores unconfirmed lines entirely", () => {
    const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], confirmed: false }] }));
    expect(v).toMatchObject({ settle: false, reason: "nothing-to-settle" });
  });
});

describe("decideAutoApprove — the parcel's receipt decides the goods (F4-4a)", () => {
  for (const outcome of ["short", "not_counted", "not_in_warehouse", "awaiting_registration", "no_registration_record"] as const) {
    it(`holds a row whose parcel says ${outcome}`, () => {
      const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], receipt: outcome }] }));
      expect(v).toMatchObject({ settle: false, reason: `receipt:${outcome}:l1` });
    });
  }

  it("one uncovered row holds every row of the parcel", () => {
    const v = decideAutoApprove(input({
      lines: [
        { ...input().lines[0], id: "l1" },
        { ...input().lines[0], id: "l2", receipt: "short" },
      ],
    }));
    expect(v).toMatchObject({ settle: false, reason: "receipt:short:l2" });
  });

  it("a row in no live parcel is never settled", () => {
    const v = decideAutoApprove(input({ lines: [{ ...input().lines[0], receipt: null }] }));
    expect(v).toMatchObject({ settle: false, reason: "receipt:no_registration_record:l1" });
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
});
