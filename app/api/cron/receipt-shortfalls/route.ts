import { NextResponse } from "next/server";
import { sweepReceiptShortfalls } from "@/lib/server/receiptShortfallSweep";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";
import { describeError } from "@/lib/describeError";
import { AmphoraListingUnreadable, describeListingFailure } from "@/lib/server/amphoraListing";

/**
 * Detect short receipts and queue their ops alerts.
 *
 * Its own route and budget, not part of auto-approve (daily, capped, dry-mode
 * coupled) nor amphora-sync (already near its budget). Alerts it queues are
 * delivered by /api/cron/ops-alerts. It never moves money or emails a customer.
 */
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    return NextResponse.json(await sweepReceiptShortfalls(systemTarget("receipt-shortfalls")));
  } catch (error: any) {
    // An upstream read failed (Amphora, Shopify, the database): nothing was
    // decided, nothing opened or resolved. The next run starts over.
    const detail = describeError(error);
    console.error("[receipt-shortfalls] sweep failed:", detail);
    // A sweep that keeps failing detects nothing, silently. One alert per UTC
    // day of failure: loud enough to notice, not every 15 minutes.
    const day = new Date().toISOString().slice(0, 10);
    if (error instanceof AmphoraListingUnreadable) {
      // The listing could not be read completely (plan 2026-12-14, C1): its
      // own key per failure kind, through this same catch.
      const kind = error.failure.kind;
      const { failed } = await enqueueOpsAlerts([
        {
          dedupeKey: `amphora-listing:receipt-shortfalls:${kind}:${day}`,
          subject: `[returns] AMPHORA LISTING UNREADABLE — short-receipt sweep (${kind}, ${day})`,
          body: [
            `The short-receipt sweep could not read Amphora's complete returns listing, so it`,
            `detected, opened and resolved nothing this run.`,
            ``,
            `First failure today: ${describeListingFailure(error.failure)}`,
            ``,
            `It runs every 15 minutes and refuses until every page reads cleanly.`,
          ].join("\n"),
        },
      ]);
      return NextResponse.json({ error: "amphora listing unreadable", failure: kind, alertsNotQueued: failed }, { status: 502 });
    }
    const { failed } = await enqueueOpsAlerts([
      {
        dedupeKey: `receipt-shortfalls-failing:${day}`,
        subject: `[returns] SHORT-RECEIPT SWEEP FAILING (${day})`,
        body: [
          `The short-receipt sweep failed, so no short receipt is being detected or alerted.`,
          ``,
          `First error today: ${detail}`,
          ``,
          `It runs every 15 minutes. A schema error usually means drizzle/0005_receipt_shortfalls.sql`,
          `(or 0004_ops_alerts.sql) was never applied to ShamelessReturns.`,
        ].join("\n"),
      },
    ]);
    return NextResponse.json({ error: "sweep failed", alertsNotQueued: failed }, { status: 502 });
  }
}
