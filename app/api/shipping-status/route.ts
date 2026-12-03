import { NextResponse } from "next/server";
import { obtainLastStatus } from "@/lib/server/shipping";
import { UNKNOWN_TRACKING, tracksWithCorreos } from "@/lib/trackingStatus";
import { registrationTracking } from "@/lib/server/dashboardReturns";
import { isAdmin } from "@/lib/requireAdmin";

// Admin-only (the dashboard's Status column), so never a shared-cache entry
// (F1 spec §6, blocker 16): an admin-warmed 200 cached at the edge would be
// served to an anonymous request without running the gate. Every response,
// 200, 400 and 401, is `private, no-store`, and the route always runs.
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  }

  const { searchParams } = new URL(request.url);
  const registration = searchParams.get("registration");

  if (!registration) {
    return NextResponse.json({ error: "Missing registration" }, { status: 400, headers: NO_STORE });
  }
  // F4-2 §4: the client names the parcel registration; the server reads its
  // locator. Only a Correos parcel is looked up here (Amphora's status comes
  // from the registration itself).
  const tracking = await registrationTracking(registration);
  if (!tracking || !tracksWithCorreos(tracking.carrier)) {
    return NextResponse.json({ error: "No Correos tracking for that registration" }, { status: 404, headers: NO_STORE });
  }

  // When the lookup told us nothing, the answer is "unknown" — never the
  // tracking number itself rendered in the Status column.
  const status = (await obtainLastStatus(tracking.locator)) ?? UNKNOWN_TRACKING;

  return NextResponse.json({ registration, label: status.label, phase: status.phase }, { headers: NO_STORE });
}
