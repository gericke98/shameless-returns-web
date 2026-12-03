import { NextResponse } from "next/server";
import { getAmphoraReturns } from "@/lib/server/amphora";
import { applyReturnStatus } from "@/lib/server/amphoraStatusSync";
import { getOrderByIdFresh } from "@/db/queries";
import {
  matchConflictAlert,
  matchReturnsToOrderIds,
  unknownOrderAlert,
} from "@/lib/amphoraReturnMatch";
import { isInternationalOrder } from "@/lib/countries";
import { sweepSelfReturns } from "@/lib/server/selfReturnSweep";
import { alertOps } from "@/lib/server/opsAlert";
import { enqueueOpsAlerts } from "@/lib/server/opsAlertOutbox";
import { settleStaleProposals } from "@/lib/server/checkoutSettlement";
import { verifyCronRequest } from "@/lib/server/cron";
import { systemTarget } from "@/lib/server/identity";
import { describeError } from "@/lib/describeError";

/**
 * Poll Amphora for return-status changes and act on them.
 *
 * This exists because Amphora has never registered our webhook
 * (`app/api/webhooks/amphora`), so the push channel has never delivered a
 * single event. Without this, a customer who paid for a collection is told
 * nothing when the carrier is finally assigned — which is exactly the promise
 * the confirmation email makes.
 *
 * Both paths funnel through `applyReturnStatus`, whose decision function
 * no-ops on an unchanged status and only sends `collectionScheduled` while we
 * hold no locator. So this is safe to run frequently, safe to run alongside the
 * webhook if Amphora ever enables it, and cannot double-email.
 */
export const maxDuration = 60;

/** The share of this run that settling stale proposals may take (Stripe reads); the rest is Amphora's. */
const STALE_PROPOSAL_BUDGET_MS = 15_000;
// Always hit Amphora; a cached response would defeat the point.
export const dynamic = "force-dynamic";

/**
 * Did this order ever produce a return through OUR portal?
 *
 * A row in `orders` proves nothing: `actions/order.ts` saves the order the
 * moment a customer successfully looks up a number + email, before anything is
 * started, paid for or booked. Plenty of international customers opened the
 * portal, abandoned it, and returned through customer service instead.
 *
 * A confirmed line item is the real signal — it is what `getReturns` uses to
 * decide something is a return at all. `getOrderByIdFresh` already loads
 * `with: { products: true }`, so this costs no extra query.
 *
 * Deliberately NOT `order.locator != null` / `order.carrier != null`: a return
 * we created that Amphora never assigned a carrier to has a null locator, which
 * is exactly the stranded-then-re-created case this whole sync exists to catch.
 * That test would have excluded all seven of the returns that motivated it.
 */
function hasConfirmedReturn(order: { products?: Array<{ confirmed?: boolean | null }> }): boolean {
  return (order.products ?? []).some((p) => p.confirmed === true);
}

/**
 * The conflicts worth a human: any involving a record we created, and one
 * among Amphora's own records only when the order is ours — in our table with
 * a confirmed line. Amphora's own records for orders we never managed conflict
 * too, and are none of our business. If ownership cannot be read, report.
 */
async function conflictsOnOurOrders(
  conflicts: ReturnType<typeof matchReturnsToOrderIds>["conflicts"]
) {
  const ours = [];
  for (const conflict of conflicts) {
    if (conflict.createdByUs || !conflict.orderId) {
      ours.push(conflict);
      continue;
    }
    try {
      const order = await getOrderByIdFresh(conflict.orderId);
      if (order && hasConfirmedReturn(order)) ours.push(conflict);
    } catch {
      ours.push(conflict);
    }
  }
  return ours;
}

export async function GET(req: Request) {
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // The job's capability, minted at its entry after the cron secret (F1 spec §11).
  const job = systemTarget("amphora-sync");

  // Bookkeeping, before the Amphora call so an Amphora outage does not skip
  // it: proposals awaiting payment for longer than a Stripe session can stay
  // open are SETTLED on Stripe's evidence (lib/server/checkoutSettlement.ts,
  // F4-1 T9.2) — an expired session releases the proposal's lines, a complete
  // one is accepted exactly as the webhook would. Age only selects them; it
  // never proves nobody paid. Each order's credential is minted here (F1).
  let abandonedSubmissions = 0;
  try {
    const settled = await settleStaleProposals((orderId) => systemTarget(orderId, "amphora-sync"), {
      deadline: Date.now() + STALE_PROPOSAL_BUDGET_MS,
    });
    abandonedSubmissions = settled.released.length;
    for (const f of settled.failed) {
      console.error(`[amphora-sync] proposal ${f.submission} not settled: ${f.error}`);
    }
    for (const u of settled.unsettled) {
      console.error(`[amphora-sync] proposal ${u.submission} left awaiting payment: ${u.detail}`);
    }
  } catch (error: any) {
    console.error("[amphora-sync] could not settle stale proposals:", describeError(error));
  }

  let returns;
  try {
    returns = await getAmphoraReturns();
  } catch (error: any) {
    console.error(
      "[amphora-sync] could not list returns:",
      describeError(error)
    );
    return NextResponse.json({ error: "Amphora unreachable" }, { status: 502 });
  }

  // Which order does each return refer to? Keyed on Amphora's return id alone;
  // a record that contradicts itself or shares its id with another is refused
  // and reported, never guessed at.
  // The dedupe key is the Amphora return id, so a conflict that persists is
  // one email, and a failed enqueue is retried by the next run.
  const { matches, conflicts } = matchReturnsToOrderIds(returns);
  const alertsToQueue = (await conflictsOnOurOrders(conflicts)).map(matchConflictAlert);

  const changed: Array<Record<string, unknown>> = [];
  // Carries the order's lane alongside the return, because the stranded check
  // below has to exclude self-booked tickets — see there.
  const acted: Array<
    (typeof matches)[number] & { returnMethod?: string | null }
  > = [];
  let scanned = 0;
  let failed = 0;
  let firstError = "";
  let skipped = 0;
  let skippedUnknownCountry = 0;
  let skippedNoReturn = 0;

  for (const match of matches) {
    const ret = match.ret;
    try {
      // By id only. The order number is a display name, not identity: there is
      // no fallback to it, and no order for this id means nothing to apply.
      const order = await getOrderByIdFresh(match.orderId);

      if (!order) {
        // No local order at all for this id — expected and common for records
        // Amphora created (their Shopify-channel returns and arrival records
        // for orders we don't recognise). One that carries OUR external_id is
        // different: we booked it, and we have lost the order it belongs to.
        if (match.viaExternalId) alertsToQueue.push(unknownOrderAlert(match.amphoraReturnId, ret.name));
        skipped += 1;
        continue;
      }

      // An id match is not ownership. A return Amphora created carries no
      // external_id, and neither does the record Amphora opens when a parcel
      // simply ARRIVES at their warehouse — which happens for domestic returns
      // too, since they are the 3PL receiving every box. Measured 2026-08-05:
      // 47 of the 87 returns we did not create are Spanish, carrying CEX/CAI/
      // GLS/CTT. Order #310273 is the case that matters: we booked it on
      // Correos and hold locator PQAZXT9800004100128221Y, while Amphora's
      // record for the same parcel says carrier CEX. Syncing a domestic orphan
      // would overwrite the Correos tracking we show the customer with the
      // carrier that happened to deliver it. Spain is Correos on our side, so
      // a return against a domestic order is never ours to apply.
      //
      // This is checked for EVERY match, `external_id` ones included — and it
      // is now the only thing keeping domestic rows out, because the SELF lane
      // creates Amphora tickets for DOMESTIC orders too (`createSelfBookedReturn`
      // opens one with an `external_id` whatever the country, so the warehouse
      // is expecting the parcel). It was already applied unconditionally, which
      // is why that lane needed no change here. The Correos tracking a Spanish
      // customer is actively watching is what this protects.
      if (!isInternationalOrder(order.shippingCountry)) {
        skipped += 1;

        // isInternationalOrder treats an empty/missing shippingCountry as
        // domestic — the safe direction, since we must never act without
        // knowing the country. But that makes it indistinguishable from a
        // genuine Spanish reject unless we say so: a live international
        // return with no country on file would be silently under-matched,
        // which is the exact bug this task exists to fix. The column is
        // NOT NULL and db/repository.ts writes it straight from Shopify, so
        // this should be rare — log it so rare-and-invisible doesn't happen
        // again.
        if (!String(order.shippingCountry ?? "").trim()) {
          skippedUnknownCountry += 1;
          console.warn(
            `[amphora-sync] order ${order.orderNumber ?? match.orderId} (return ${ret.id}) has no shippingCountry on file — skipped as domestic, but this may be a live international return we are failing to sync.`
          );
        }
        continue;
      }

      // International is not enough for an orphan. Being in `orders` only means
      // this customer once opened the portal for this order — see
      // hasConfirmedReturn. Without this, order #310500 (France, looked up in
      // March, abandoned, returned via customer service) gets Amphora's own
      // warehouse-arrival record applied to it months later, and the customer
      // is sent BOTH a "your collection is scheduled" and a "we've received
      // your return" email for a return we never managed.
      //
      // Scoped to orphans: an `external_id` is a direct statement that we
      // created the return through the API, which is stronger evidence than a
      // confirmed line item, and the portal is not the only path to one.
      if (!match.viaExternalId && !hasConfirmedReturn(order)) {
        skipped += 1;
        skippedNoReturn += 1;
        continue;
      }

      scanned += 1;
      acted.push({ ...match, returnMethod: (order as any).returnMethod });

      const outcome = await applyReturnStatus(systemTarget(String(order.id), "amphora-sync"), order as any, {
        id: ret.id,
        name: ret.name,
        internal_status: ret.internal_status,
        carrier: ret.carrier,
        carrier_number: ret.carrier_number,
        carrier_url: ret.carrier_url,
      });

      if (outcome.refused) {
        // Nothing written; the next tick reads it again with the new members.
        console.warn(`[amphora-sync] ${ret.name}: refused (${outcome.refused}) — retried on the next run`);
        continue;
      }
      if (outcome.changed) {
        changed.push({
          order: ret.name,
          status: outcome.status,
          emailsSent: outcome.emailsSent,
          emailsFailed: outcome.emailsFailed,
        });
        console.log(
          `[amphora-sync] ${ret.name}: -> ${outcome.status}` +
            (outcome.emailsSent.length ? ` (emailed ${outcome.emailsSent.join(", ")})` : "")
        );
      }
    } catch (error: any) {
      // One bad return must not stop the sweep — the others are still owed
      // their notifications.
      failed += 1;
      if (!firstError) firstError = describeError(error);
      console.error(
        `[amphora-sync] ${ret.name ?? ret.id} failed:`,
        describeError(error)
      );
    }
  }

  // Visibility on the live defect: ours reach APROVED and then sit with no
  // carrier, so no collection is ever scheduled.
  // SELF is excluded: a self-booked international ticket sits at PENDING with
  // no carrier for up to 10 days BY DESIGN — there is no collection to book,
  // and the carrier is not known until the customer has been to the post office
  // and told us. Without this it matches on every run, so the warning the team
  // added to catch genuinely stranded collections fires every 15 minutes for a
  // return that is behaving exactly as intended.
  const strandedMatches = acted.filter(
    (m) =>
      m.returnMethod !== "SELF" &&
      !m.ret.carrier &&
      !["CANCELLED", "FINISHED"].includes(String(m.ret.internal_status))
  );
  const stranded = strandedMatches.length;
  if (stranded) {
    // Name them. A bare count in the Vercel logs tells whoever is on call that
    // something is wrong but not which customer is waiting, which means going
    // back to the Amphora UI to find out — the delay this sync exists to end.
    const names = strandedMatches
      .map((m) => m.ret.name ?? m.ret.id ?? "(unnamed)")
      .join(", ");
    console.warn(
      `[amphora-sync] ${stranded} return(s) approved with no carrier assigned — collections are not booked: ${names}`
    );
  }

  // Every single return erroring is not a bad row, it is a broken sync — and
  // until 2026-09-03 nothing here said so. PR #38 deployed with its migration
  // unapplied, every `orders` read threw, and this cron accomplished nothing
  // for ~15 hours across ~60 runs without sending a thing. It is the only
  // money-path cron that never called `alertOps`; `auto-approve` and
  // `tracking-sync` both do. Vercel drops runtime logs after about an hour, so
  // the outage was on its way to leaving no evidence at all.
  //
  // Gated on TOTAL failure — every return the run touched threw — which the
  // forgiving per-return catch above cannot express on its own. A PARTIAL
  // failure stays quiet on purpose: one malformed return must not page anyone
  // every 15 minutes, which is how real alerts get buried.
  //
  // Deliberately no volume floor. An earlier version required 3+ failures so a
  // single bad row could not page, but that also bought silence on a quiet
  // window where the only two international returns both failed — still a sync
  // that did nothing, which is precisely the gap that cost 15 hours.
  if (failed > 0 && failed === matches.length) {
    await alertOps(
      `[returns] AMPHORA SYNC FAILING — ${failed}/${matches.length} returns errored`,
      [
        `Every one of the ${matches.length} returns this run touched threw, so the sync did nothing.`,
        `No collection was booked and no customer was notified.`,
        ``,
        `First error: ${firstError}`,
        ``,
        `This runs every 15 minutes, so it is still failing now. A schema error here`,
        `usually means a migration was deployed but never applied — check that the`,
        `columns db/schema.ts declares actually exist on ShamelessReturns.`,
      ].join("\n")
    );
  }

  let selfReturns = { reminded: 0, alerted: 0 };
  try {
    selfReturns = await sweepSelfReturns(job);
  } catch (error: any) {
    // The Amphora poll above already did its work; a sweep failure must not
    // discard those results.
    const detail = describeError(error);
    console.error("[amphora-sync] self-return sweep failed:", detail);
    // A healthy poll with a broken sweep is invisible to the total-failure
    // alert above, and on 2026-09-03 the sweep failed on every run for ~15
    // hours behind nothing but this console.error. Self-booked customers are
    // the ones who go quiet here: the sweep is what reminds them to post their
    // parcel and what flags the ones who never did.
    await alertOps(
      `[returns] SELF-RETURN SWEEP FAILED — no reminders sent this run`,
      [
        `The Amphora poll finished, but the self-return sweep threw:`,
        ``,
        `${detail}`,
        ``,
        `No self-booked customer was reminded and no stalled return was flagged`,
        `on this run. It runs every 15 minutes, so it is still failing now.`,
      ].join("\n")
    );
  }

  // Durable; /api/cron/ops-alerts delivers them.
  const { failed: alertsNotQueued } = await enqueueOpsAlerts(alertsToQueue);

  return NextResponse.json({
    scanned,
    changed,
    stranded,
    skipped,
    skippedUnknownCountry,
    skippedNoReturn,
    selfReturns,
    conflicts: conflicts.length,
    alertsQueued: alertsToQueue.length - alertsNotQueued,
    alertsNotQueued,
    abandonedSubmissions,
  });
}

