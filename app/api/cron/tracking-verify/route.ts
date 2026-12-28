import { NextResponse } from "next/server";
import { routeBudget } from "@/lib/routeBudgets";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";
import { runTrack17Check } from "@/lib/track17Check";

/**
 * The 17track automatic check of self-booked tracking (lib/track17Check.ts,
 * 17track plan R4-5), every 2 hours. Its own cron and its own budget: expiry
 * and the no-token handoff (R4-8) run first and regardless of 17track; the
 * provider calls come after. Gated by CRON_SECRET only.
 */
export const maxDuration = 90;
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  // R4-5 / D8-A: one budget (lib/routeBudgets.ts) for every step and every 17track call.
  const budget = routeBudget("cron/tracking-verify");
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    // Each attempt's write capability is minted HERE (F1 boundary), per order.
    const report = await runTrack17Check((orderId) => systemTarget(orderId, "tracking-verify"), budget);
    return NextResponse.json(report);
  } catch (error: any) {
    console.error("[tracking-verify] failed:", error?.message || error);
    return NextResponse.json({ error: "tracking verify failed" }, { status: 500 });
  }
}
