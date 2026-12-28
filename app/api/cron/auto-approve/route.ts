import { NextResponse } from "next/server";
import { routeBudget, workMsOf } from "@/lib/routeBudgets";
import { AmphoraUnreachable, ShopifyUnreachable, runAutoApprove } from "@/lib/settlement/autoApprove";
import { capabilitiesFor, type AutoApproveMode } from "@/lib/settlement/autoApproveCapabilities";
import { autoApproveConfig } from "@/lib/server/autoApproveConfig";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";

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
 * arms it. Three explicit modes (M2; lib/settlement/autoApproveCapabilities.ts):
 *   · manual-dry (`?dry=1`): reads only — sends nothing, writes nothing,
 *     including on failure; reports the real admission decisions;
 *   · unarmed (the schedule while not armed): the same report, plus
 *     operational alerts for a broken candidate or a refused run;
 *   · armed: settles.
 */
// 300 gives the run room; it is no longer what keeps a payout from happening
// twice. Every external effect is an operation in the settlement ledger,
// claimed and dispatched through conditional UPDATEs before Shopify is called
// (lib/settlement/), so a run killed mid-flight leaves a `dispatched` row that
// the recovery cron judges from Shopify's own evidence — never a second card.
export const maxDuration = 300;
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  // F4-3 R2-9 / D8-A: the run's ONE budget (lib/routeBudgets.ts
  // "cron/auto-approve", accepted 60 s), created on the handler's first line
  // and passed through the observation, the Shopify reads, admission and
  // every dispatch; once spent nothing new starts — anything admitted and not
  // yet run is /api/cron/settlement-recovery's.
  const budget = routeBudget("cron/auto-approve");
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  // M2: three explicit modes, as main decides them. Armed only by an explicit
  // env var — an operator who deploys and forgets gets a report, not a
  // hundred payouts. Each mode's powers are its capabilities: a manual dry
  // run is handed no alert and no writer at all.
  const mode: AutoApproveMode =
    url.searchParams.get("dry") === "1" ? "manual-dry" : process.env.AUTO_APPROVE_ENABLED === "true" ? "armed" : "unarmed";
  const caps = capabilitiesFor(mode, () => ({
    job: systemTarget("auto-approve"),
    mintOrder: (orderId: string) => systemTarget(orderId, "auto-approve"),
  }));

  // D2-A: the knobs through the one reader; a set-but-invalid value refuses the run.
  const knobs = autoApproveConfig();
  if (!knobs.ok) {
    const detail = knobs.invalid.map((k) => `${k.name}=${JSON.stringify(k.value)} is not ${k.rule}`).join("; ");
    console.error(`[auto-approve] refused: ${detail}`);
    if (caps.mode !== "manual-dry") await caps.alert.alertRefused(new Date(), "configuration", detail);
    return NextResponse.json({ error: "Invalid configuration", invalid: knobs.invalid }, { status: 500 });
  }

  try {
    const report = await runAutoApprove(budget, caps, knobs.config);
    if (report.held.length) {
      console.warn(
        `[auto-approve] held ${report.held.length}: ` + report.held.map((h) => `${h.order} (${h.reason})`).join(", ")
      );
    }
    if (report.budgetExhausted) {
      console.warn(`[auto-approve] stopped at the ${workMsOf("cron/auto-approve")}ms budget after ${report.scanned} submissions; the rest wait for the next run.`);
    }
    return NextResponse.json(report);
  } catch (error) {
    if (error instanceof AmphoraUnreachable || error instanceof ShopifyUnreachable) {
      const provider = error instanceof AmphoraUnreachable ? "Amphora" : "Shopify";
      // Without it paid cannot be told from unpaid. Refuse the run.
      console.error(`[auto-approve] could not read ${provider}:`, error.message);
      if (caps.mode !== "manual-dry") await caps.alert.alertRefused(new Date(), provider, error.message);
      return NextResponse.json({ error: `${provider} unreachable`, mode: caps.mode }, { status: 502 });
    }
    throw error;
  }
}
