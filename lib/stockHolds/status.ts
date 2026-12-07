// R2-3: what Amphora's status of a reserve_stock order says about the hold.
// Pure. AWAITS the live checks L1 (what an out-of-stock reservation looks like)
// and L2 (that CANCELLED and the unit coming back happen together) before it
// is final — exchange reservation plan R2-7.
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
