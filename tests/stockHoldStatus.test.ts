import { describe, expect, it } from "vitest";
import { classifyReserveStatus, RESERVE_ALLOCATION_WINDOW_MS } from "@/lib/stockHolds/status";

// R2-3 (confirmed by live checks L1/L2, 2026-12-07): Amphora's status of a reserve_stock order,
// classified — reserved, short, still early, or unknown; never inferred.

describe("classifyReserveStatus", () => {
  const early = RESERVE_ALLOCATION_WINDOW_MS - 1;
  const late = RESERVE_ALLOCATION_WINDOW_MS;
  it("PROCESSING_RESERVED_STOCK → reserved", () => {
    expect(classifyReserveStatus("PROCESSING_RESERVED_STOCK", early)).toBe("reserved");
  });
  it("every EXCEPTION* → short", () => {
    for (const s of ["EXCEPTION", "EXCEPTION_BLOCK", "EXCEPTION_HOLD", "exception_currier"]) expect(classifyReserveStatus(s, early)).toBe("short");
  });
  it("NEW or not found: waiting for 30 minutes, then unknown (never short)", () => {
    expect(classifyReserveStatus("NEW", early)).toBe("waiting");
    expect(classifyReserveStatus(null, early)).toBe("waiting");
    expect(classifyReserveStatus("NEW", late)).toBe("unknown");
    expect(classifyReserveStatus(null, late)).toBe("unknown");
  });
  it("anything else (CANCELLED, PROCESSING, SHIPPED) → unknown at once", () => {
    for (const s of ["CANCELLED", "PROCESSING", "SHIPPED", "PROCESSING_A"]) expect(classifyReserveStatus(s, early)).toBe("unknown");
  });
});
