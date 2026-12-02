// Tell Amphora about a self-booked return's tracking. Server-only, NOT a
// "use server" module (every export of one is a callable endpoint).
//
// Called ONLY for a number that is verified: by the carrier at submit
// (actions/selfBookedTracking) or by an admin in the dashboard
// (actions/selfTrackingReview). carrier_number and carrier_url are pinned
// WRITE-ONCE at approve, so the caller has already won the database claim
// that makes this the only call for the order.
import { approveAmphoraReturn } from "@/lib/server/amphora";
import { soleLiveMemberOfLiveParcel, storedAmphoraReturns } from "@/lib/server/amphoraReturnOf";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { alertOps } from "@/lib/server/opsAlert";
import { describeError } from "@/lib/describeError";

export type PinnableTracking = {
  id: VerifiedOrderId;
  /** The self-booked submission the tracking was claimed for: its STORED Amphora return is approved (F7). */
  submissionId: string;
  orderNumber: string;
  email: string | null;
  carrier: string;
  number: string;
  carrierUrl: string;
};

/**
 * Best-effort, and swallowed: the customer has done everything asked of them
 * and the parcel is already moving. Never silent, though.
 */
export async function pinSelfTracking(t: PinnableTracking): Promise<boolean> {
  try {
    // The id Amphora gave this submission's return, as stored — never derived
    // from the order (#313313: Amphora issues `RET <n>` as well as `SHP <id>`).
    const found = (await storedAmphoraReturns(t.id, [t.submissionId])).get(t.submissionId);
    if (found?.kind !== "stored") {
      throw new Error(`no Amphora return stored for submission ${t.submissionId}: ${found ? found.why : "not read"}`);
    }
    // F4-4a R3-5: the same guard the lifecycle's amphora_approve claim holds
    // (providers/amphoraApprove.ts approveClaimGuard), read under the
    // submission → shipment → registration locks: the parcel is live and
    // this submission's shipment is its only live member. Otherwise the
    // carrier number is pinned by an operator, never from here.
    if (!(await soleLiveMemberOfLiveParcel(t.id, t.submissionId))) {
      throw new Error(`submission ${t.submissionId}'s parcel is not live or is shared: approve it by hand`);
    }
    await approveAmphoraReturn(found.returnId, {
      carrier: t.carrier,
      carrier_number: t.number,
      carrier_url: t.carrierUrl,
    });
    return true;
  } catch (error: any) {
    await alertOps(
      `[returns] SELF RETURN NOT APPROVED — ${t.orderNumber}`,
      [
        `A verified tracking number was not accepted by the warehouse.`,
        ``,
        `Order:     ${t.orderNumber} (id ${t.id}, submission ${t.submissionId})`,
        `Customer:  ${t.email}`,
        `Carrier:   ${t.carrier}`,
        `Tracking:  ${t.number}`,
        `Link:      ${t.carrierUrl}`,
        ``,
        `Failure:   ${describeError(error)}`,
        ``,
        `We hold the tracking; Amphora does not. Approve the ticket by hand`,
        `with this carrier data. Note carrier_number is write-once, so get it`,
        `right the first time.`,
      ].join("\n")
    );
    return false;
  }
}
