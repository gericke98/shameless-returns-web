// R2-3: what Amphora's status of a reserve_stock order says about the hold.
// Pure. CONFIRMED by the live checks L1 + L2 (2026-12-07, amphora-reserve-
// stock-test.md): an out-of-stock reservation is not refused at POST, goes
// NEW → EXCEPTION at the ~7-minute allocation point and then holds a backorder
// claim (so `short` is released at once); an in-stock one goes NEW →
// PROCESSING_RESERVED_STOCK at the same point.
//
//   PROCESSING_RESERVED_STOCK          → reserved (the unit left `available`)
//   EXCEPTION*                         → short (alert, and released at once:
//                                        an EXCEPTION order is live work for
//                                        Amphora staff and must not linger)
//   NEW, or not found, < 30 min after
//   the create                         → waiting (Amphora allocates in ~7 min)
//   NEW, or not found, ≥ 30 min        → unknown (alert; ops decide — never
//                                        inferred as short)
//   anything else                      → unknown (never inferred)

/** How long after the create a NEW (or unseen) reservation is still just early. */
export const RESERVE_ALLOCATION_WINDOW_MS = 30 * 60 * 1000;

export const RESERVED_STATUS = "PROCESSING_RESERVED_STOCK";
export const CANCELLED_STATUS = "CANCELLED";

export type ReserveObservation = "reserved" | "short" | "waiting" | "unknown";

export function classifyReserveStatus(status: string | null, sinceCreateMs: number): ReserveObservation {
  const s = status?.trim().toUpperCase() ?? null;
  if (s === RESERVED_STATUS) return "reserved";
  if (s !== null && s.startsWith("EXCEPTION")) return "short";
  if (s === null || s === "NEW") return sinceCreateMs >= RESERVE_ALLOCATION_WINDOW_MS ? "unknown" : "waiting";
  return "unknown";
}
