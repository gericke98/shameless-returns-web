// Pure — no db, no env, no network. Which shipping lanes a return may use, so
// the whole matrix is testable without standing up an order or a carrier.

import { isInternationalOrder } from "@/lib/countries";

/**
 * Every lane a return has ever been booked on. "SELF" (the customer ships with
 * their own carrier) stays here because stored rows (`orders.return_method`,
 * `return_submissions.return_method`) and every follow-up path for them —
 * tracking entry, verification, the ops review, nudges, receipt, settlement —
 * still read it.
 */
export type ReturnMethod = "CORREOS" | "AMPHORA" | "SELF";

/**
 * The lanes a NEW return may be booked on. Santi, 17 Dec 2026: SELF is no
 * longer offered (of 69 SELF submissions, 21 were cancelled and 7 held).
 * Code that builds a new agreement takes this type, so SELF cannot reach it.
 */
export type NewReturnMethod = Exclude<ReturnMethod, "SELF">;

/** Why a submit's method claim was refused. */
export type ReturnMethodRefusal = "self-booking-withdrawn";

/**
 * The lane for a new return: decided by the address alone. Spain drops the
 * parcel at Correos; elsewhere Amphora collects it, when that lane is enabled.
 */
export function defaultMethodFor(
  country: string | null | undefined,
  amphoraEnabled: boolean
): NewReturnMethod {
  return isInternationalOrder(country) && amphoraEnabled ? "AMPHORA" : "CORREOS";
}

/**
 * The lane to book for a new return, given what the client claimed.
 *
 * No lane is the customer's to choose: a claim of "CORREOS" or "AMPHORA" is
 * either a tab from before the choice was removed or an attempt to book a lane
 * we do not run for that country, and is ignored in favour of the address.
 *
 * A claim of "SELF" is refused, not ignored. It comes from a tab opened before
 * SELF was withdrawn (or a crafted request), and that customer expects to ship
 * the parcel themselves: booking one of our lanes instead would create a real,
 * uncancellable parcel they did not ask for.
 */
export function resolveReturnMethod(
  claimed: unknown,
  country: string | null | undefined,
  amphoraEnabled: boolean
): { ok: true; method: NewReturnMethod } | { ok: false; reason: ReturnMethodRefusal } {
  if (claimed === "SELF") return { ok: false, reason: "self-booking-withdrawn" };
  return { ok: true, method: defaultMethodFor(country, amphoraEnabled) };
}
