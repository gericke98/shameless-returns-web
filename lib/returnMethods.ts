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
 * The ONE decision on the lanes a submit names. A request names a lane in two
 * places: the optional legacy `method` claim, and the method of the terms it
 * showed (`shownTerms.method`). Both are the same claim, so both are judged
 * here, together, before the submit reads anything (no window, no basket, no
 * locale write): it is a rule about the request, and needs no order data.
 *
 * No lane is the customer's to choose: the lane of a new return is
 * `defaultMethodFor` its address. A claim of "CORREOS" or "AMPHORA" is either a
 * tab from before the choice was removed or an attempt to book a lane we do not
 * run for that country; it is not obeyed (the shown terms are still compared
 * whole with the server's, so a different lane is `terms-changed`).
 *
 * A claim of "SELF", in either place, is refused, not ignored. It comes from a
 * tab opened before SELF was withdrawn (or a crafted request), and that
 * customer expects to ship the parcel themselves: booking one of our lanes
 * instead would create a real, uncancellable parcel they did not ask for.
 *
 * Admitted shown terms come back narrowed to `NewReturnMethod`, so nothing
 * after this decision can carry SELF into a new agreement.
 */
export function admitLaneClaims<T extends { method: ReturnMethod }>(
  claimed: unknown,
  shown: T
): { refusal: ReturnMethodRefusal } | { shown: Omit<T, "method"> & { method: NewReturnMethod } } {
  const shownMethod = shown.method;
  if (claimed === "SELF" || shownMethod === "SELF") return { refusal: "self-booking-withdrawn" };
  return { shown: { ...shown, method: shownMethod } };
}
