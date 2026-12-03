import { NextResponse } from "next/server";
import { Budget } from "@/lib/budget";
import { AmphoraUnreachable, ShopifyUnreachable, runAutoApprove } from "@/lib/settlement/autoApprove";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";

/**
 * Settle the returns that are already sitting in the warehouse.
 *
 * Every return in this business is settled by hand today: a human opens the
 * dashboard, decides the return is fine, and clicks. For the overwhelming
 * majority they are confirming two facts — the goods came back, and we have not
 * already paid — and both are readable. This job reads them, per submission
 * (lib/settlement/autoApprove.ts, F4-3 §8).
 *
 * DRY BY DEFAULT. `AUTO_APPROVE_ENABLED` must be set to "true" before a single
 * euro moves, so deploying this route does nothing until someone deliberately
 * arms it.
 */
// 300 gives the run room; it is no longer what keeps a payout from happening
// twice. Every external effect is an operation in the settlement ledger,
// claimed and dispatched through conditional UPDATEs before Shopify is called
// (lib/settlement/), so a run killed mid-flight leaves a `dispatched` row that
// the recovery cron judges from Shopify's own evidence — never a second card.
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/**
 * F4-3 R2-9: the run's ONE budget (accepted: auto-approve 60 s), created on
 * the handler's first line and passed through the observation, the Shopify
 * reads, admission and every dispatch; once spent nothing new starts —
 * anything admitted and not yet run is /api/cron/settlement-recovery's.
 */
const BUDGET_MS = 60_000;

/**
 * Read a non-negative integer from the environment.
 *
 * The empty string is checked BEFORE `Number()`, because `Number("")` is 0 and
 * `0 >= 0` passes — so a variable added in the Vercel dashboard and left blank
 * would silently mean "grace period: none", and a return marked RECEIVED sixty
 * seconds ago would settle. Blank is not a number; it is an absent value, and
 * an absent value takes the default.
 */
/**
 * D9: a refused run is never silent. One durable alert per UTC day
 * (`auto-approve-refused:<date>`, the outbox dedupes the rest of that day's
 * runs), queued BEFORE the 502 is answered.
 */
async function alertRefused(now: Date, provider: "Shopify" | "Amphora", detail: string): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  await enqueueOpsAlerts([
    {
      dedupeKey: `auto-approve-refused:${day}`,
      subject: `[returns] AUTO-APPROVE REFUSED ITS RUN — ${provider} unreadable (${day} UTC)`,
      body: [
        `The auto-approve run could not read ${provider}, so it refused to settle anything:`,
        `without that read, paid cannot be told from unpaid.`,
        ``,
        `First refusal today: ${now.toISOString()}`,
        `Error: ${detail}`,
        ``,
        `Nothing was paid or stamped. The next run reads again; this alert is sent once per UTC day.`,
      ].join("\n"),
    },
  ]);
}

function intEnv(name: string, fallback: number): number {
  const value = (process.env[name] ?? "").trim();
  if (value === "") return fallback;
  const raw = Number(value);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

export async function GET(req: Request) {
  const budget = Budget.of(BUDGET_MS);
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  // Armed only by an explicit env var. An operator who deploys and forgets gets
  // a report, not a hundred payouts.
  const dry =
    url.searchParams.get("dry") === "1" || process.env.AUTO_APPROVE_ENABLED !== "true";
  const cap = intEnv("AUTO_APPROVE_MAX_PER_RUN", 25);
  const graceDays = intEnv("AUTO_APPROVE_GRACE_DAYS", 2);

  try {
    const report = await runAutoApprove(budget, {
      dry,
      cap,
      graceDays,
      job: systemTarget("auto-approve"),
      mintOrder: (orderId) => systemTarget(orderId, "auto-approve"),
    });
    if (report.held.length) {
      console.warn(
        `[auto-approve] held ${report.held.length}: ` + report.held.map((h) => `${h.order} (${h.reason})`).join(", ")
      );
    }
    if (report.budgetExhausted) {
      console.warn(`[auto-approve] stopped at the ${BUDGET_MS}ms budget after ${report.scanned} submissions; the rest wait for the next run.`);
    }
    return NextResponse.json(report);
  } catch (error) {
    if (error instanceof AmphoraUnreachable) {
      console.error("[auto-approve] could not read Amphora returns:", error.message);
      await alertRefused(new Date(), "Amphora", error.message);
      return NextResponse.json({ error: "Amphora unreachable" }, { status: 502 });
    }
    if (error instanceof ShopifyUnreachable) {
      // Without it paid cannot be told from unpaid. Refuse the run.
      console.error("[auto-approve] could not read Shopify return statuses:", error.message);
      await alertRefused(new Date(), "Shopify", error.message);
      return NextResponse.json({ error: "Shopify unreachable" }, { status: 502 });
    }
    throw error;
  }
}
