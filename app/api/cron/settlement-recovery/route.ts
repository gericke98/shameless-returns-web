import { NextResponse } from "next/server";
import { recoverSettlements } from "@/lib/settlement/recovery";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";
import { cancelRecoveryDeps } from "@/lib/parcels/providers";
import { describeError } from "@/lib/describeError";
import { routeBudget } from "@/lib/routeBudgets";

/**
 * Move every settlement operation nobody is moving (S2 plan L5): pending ones
 * whose dependency is done, claims whose lease ran out, dispatches unanswered
 * for over 10 minutes; re-finalize lines whose operations are all done; alert
 * on cancellations that never finished; and (cm R3-2) send every refund
 * obligation of the payment_refunds ledger nobody finished; and (K1) every
 * cancel command nobody is moving.
 *
 * Gated by CRON_SECRET only. The auto-approve gate, its cap and
 * AUTO_APPROVE_ENABLED decide what is ADMITTED; once admitted, an operation
 * is finished here whatever they say.
 */
export const maxDuration = 300;
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  // D8-A: stop starting new operations this far in (lib/routeBudgets.ts), so the one in flight can record.
  const budget = routeBudget("cron/settlement-recovery");
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json(
      await recoverSettlements(systemTarget("settlement-recovery"), {
        deadline: budget.deadlineAt(),
        cancellation: cancelRecoveryDeps((orderId) => systemTarget(orderId, "settlement-recovery")),
        mintOrder: (orderId) => systemTarget(orderId, "settlement-recovery"),
      })
    );
  } catch (error: any) {
    console.error("[settlement-recovery] failed:", describeError(error));
    return NextResponse.json({ error: "recovery failed" }, { status: 500 });
  }
}
