import { NextResponse } from "next/server";
import { recoverLifecycles } from "@/lib/lifecycle/recovery";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";

/**
 * Restart every return lifecycle the data says is unfinished and nothing is
 * moving (lib/lifecycle/recovery.ts, F4 T7 §5–§6).
 *
 * Its own cron, not a phase of settlement-recovery (T7 §6, supersedes B5): a
 * hang here — a Workflow status read, a start — spends only this invocation,
 * never the settlement budget. Gated by CRON_SECRET only.
 */
export const maxDuration = 120;
export const dynamic = "force-dynamic";

/** Stop checking new candidates this far in, so the one in flight can finish. */
const BUDGET_MS = 80_000;

export async function GET(req: Request) {
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    // Each candidate's write capability is minted HERE (F1 boundary), per order.
    const report = await recoverLifecycles((orderId) => systemTarget(orderId, "lifecycle-recovery"), {
      deadline: Date.now() + BUDGET_MS,
    });
    return NextResponse.json(report);
  } catch (error: any) {
    console.error("[lifecycle-recovery] failed:", error?.message || error);
    return NextResponse.json({ error: "recovery failed" }, { status: 500 });
  }
}
