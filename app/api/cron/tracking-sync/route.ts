import { NextResponse } from "next/server";
import { systemTarget } from "@/lib/server/identity";
import { obtainLastStatus } from "@/lib/server/shipping";
import { keyForPhase } from "@/lib/trackingUpdate";
import { correosParcelsToTrack, recordCorreosMilestone } from "@/lib/parcels/correosTracking";
import { startParcelEffects } from "@/lib/lifecycle/dispatch";
import { alertOps } from "@/lib/server/opsAlert";
import { verifyCronRequest } from "@/lib/server/cron";
import { describeError } from "@/lib/describeError";
import { routeBudget } from "@/lib/routeBudgets";

/**
 * Tell customers where their return has got to — Correos's side (F4-3 §7, Q4).
 *
 * Reads Correos daily for every live PARCEL (registration) whose tracking
 * number Correos answers for, and records the milestone it reached as the
 * parcel's own email effect — the same key the Amphora refresh records
 * (`milestone:collection | in_transit | received`, `incident:<version>`), so a
 * parcel is told each milestone once, whichever source saw it first. The
 * effect is sent by the one executor (workflows/effectDispatch.ts), durably:
 * a failed send is the engine's (alerted, decided by resolve-effect), never a
 * milestone silently lost. Backwards news is suppressed at dispatch
 * (providers/parcelNotify.ts).
 *
 * DRY BY DEFAULT: `TRACKING_EMAILS_ENABLED` must be exactly "true" before a
 * single effect is recorded, so deploying this route mails nobody.
 *
 * NO `problem` PHASE TODAY: `lib/trackingStatus.ts` has no pattern that yields
 * `incidencia` (no real Correos incident payload was ever captured); the
 * mapping to the parcel's incident key exists for when it does.
 */
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/** Empty and whitespace fall back, because `Number("")` is 0. */
function intEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export async function GET(req: Request) {
  // D8-A: one budget (lib/routeBudgets.ts): a parcel is looked up only while it
  // lasts (each Correos lookup can take 10 s); the rest are reported unattempted.
  const budget = routeBudget("cron/tracking-sync");
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const dryParam = url.searchParams.get("dry");
  const dry =
    (dryParam !== null && dryParam !== "0" && dryParam !== "false") ||
    process.env.TRACKING_EMAILS_ENABLED !== "true";
  // Per RUN, sized for a daily sweep (measured backlog 33, 84 parcels max):
  // trips well before "every parcel got emailed", the anomaly it exists for.
  const cap = intEnv("TRACKING_MAX_EMAILS_PER_RUN", 60);

  const parcels = await correosParcelsToTrack();
  const total = parcels.length;

  let considered = 0;
  let scanned = 0;
  let notified = 0;
  let lookupFailures = 0;
  let refused = 0;
  let capped = false;
  let budgetExhausted = false;
  const inserted: Array<{ orderId: string; effects: string[] }> = [];

  for (const parcel of parcels) {
    if (notified >= cap) {
      capped = true;
      // A dry run is the operator's pre-flight: it shows the whole blast radius.
      if (!dry) break;
    }
    if (budget.exhausted()) {
      budgetExhausted = true;
      break;
    }
    considered += 1;
    scanned += 1;
    try {
      const status = await obtainLastStatus(parcel.locator);
      // `obtainLastStatus` answers "sin_informacion" on its own network errors.
      if (status.phase === "sin_informacion") lookupFailures += 1;
      const key = keyForPhase(status.phase);
      if (!key) continue;
      if (dry) {
        notified += 1;
        console.log(`[tracking-sync] WOULD record ${key} for parcel ${parcel.registrationId}`);
        continue;
      }
      const job = systemTarget(parcel.orderId, "tracking-sync");
      const recorded = await recordCorreosMilestone(job, parcel, key);
      if (recorded.kind === "inserted") {
        notified += 1;
        inserted.push({ orderId: parcel.orderId, effects: [recorded.effectId] });
      } else if (recorded.kind !== "exists") {
        // Not live any more, or a member joined meanwhile: nothing written; the next run reads again.
        refused += 1;
        console.warn(`[tracking-sync] parcel ${parcel.registrationId}: ${recorded.kind} — nothing recorded`);
      }
    } catch (error: any) {
      lookupFailures += 1;
      // One parcel must not stop the sweep.
      console.error(`[tracking-sync] parcel ${parcel.registrationId} failed:`, describeError(error));
    }
  }

  // After every commit: start the executor for what was recorded (a start
  // that fails is recovery's, past its grace).
  if (!dry) await startParcelEffects((orderId) => systemTarget(orderId, "tracking-sync"), inserted, budget);

  const remaining = total - considered;
  const mode = dry ? "dry" : "live";

  if (!dry) {
    if (capped || budgetExhausted) {
      await alertOps(
        `[returns] TRACKING SWEEP TRUNCATED — ${remaining} parcels not reached`,
        [
          capped
            ? `The daily tracking sweep stopped at the per-run cap of ${cap} emails.`
            : `The daily tracking sweep ran out of its time budget (each Correos lookup can take 10 s).`,
          `Reached ${considered} of ${total} parcels; ${remaining} were not looked at.`,
          `The sweep is ordered oldest-first, so the SAME parcels are skipped every`,
          `day until the backlog clears — the newest ones are the live parcels.`,
          capped
            ? `Raise TRACKING_MAX_EMAILS_PER_RUN, or check why so many milestones landed at once.`
            : `Check whether the localizador is slow; the next run starts again from the oldest.`,
        ].join("\n")
      );
    }
    // A ratio needs a sample (measured baseline ~20% untraceable).
    const MIN_SAMPLE = 10;
    if (scanned >= MIN_SAMPLE && lookupFailures * 2 > scanned) {
      await alertOps(
        `[returns] TRACKING LOOKUPS FAILING — ${lookupFailures}/${scanned}`,
        [
          `${lookupFailures} of ${scanned} Correos lookups returned nothing readable this run.`,
          `That is more than half, which looks like the localizador being down or`,
          `rejecting our credentials rather than a quiet hour.`,
          `Nothing was recorded for those parcels, so the next run reads them again —`,
          `but a persistent failure means customers are silently getting no tracking notices.`,
        ].join("\n")
      );
    }
  }

  return NextResponse.json({
    total,
    remaining,
    scanned,
    notified,
    refused,
    lookupFailures,
    capped,
    budgetExhausted,
    mode,
    dry,
  });
}
