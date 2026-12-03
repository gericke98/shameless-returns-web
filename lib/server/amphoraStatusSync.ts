import "server-only";
// Applying an Amphora return-status change: persist it, and tell the customer.
//
// Extracted from the webhook route so that the PUSH path (Amphora calls us) and
// the PULL path (we poll them) cannot drift. Amphora has not registered our
// webhook, so today only the pull path actually runs — but a return whose
// status we learn by polling must produce byte-identical state and emails to
// one we learn by webhook, or customers get different treatment depending on
// which channel happened to notice first.
//
// Safe to run from both at once. `decideWebhookActions` no-ops when the status
// is unchanged, and only emits `collectionScheduled` when we hold no locator
// yet, so whichever path arrives second does nothing.
import axios from "axios";
import { eq, sql } from "drizzle-orm";
import { MEMBERSHIP_CHANGED, registrationLocks, registrationMembers, withFrozenMembers } from "@/lib/parcels/locks";
import { registrationOfAmphoraReturn } from "@/lib/server/amphoraReturnOf";
import { writeDb } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { orders } from "@/db/schema";
import {
  buildCollectionScheduledEmail,
  buildTrackingUpdateEmail,
} from "@/lib/emails";
import { exchangeFromProducts } from "@/lib/exchange";
import { readLocale } from "@/lib/i18n";
import {
  decideWebhookActions,
  UNKNOWN_CARRIER,
  type AmphoraWebhookReturn,
} from "@/lib/amphoraWebhook";
import { alertOps } from "@/lib/server/opsAlert";
import { postmarkEnv } from "@/lib/server/serviceEnv";
import { describeError } from "@/lib/describeError";

const POSTMARK_API_URL = "https://api.postmarkapp.com/email";

/** The order fields this module reads. Structural so both callers can pass
 *  their own row without reshaping it. */
export type SyncableOrder = {
  id: string;
  orderNumber: string;
  email: string;
  shippingName: string;
  locale?: string | null;
  returnStatus?: string | null;
  locator?: string | null;
  /** The milestone rank already communicated for this parcel, and which parcel
   *  it refers to. Read by `decideWebhookActions` so a status that oscillates
   *  (TRAVELLING -> EXCEPTION_HOLD -> TRAVELLING is an ordinary customs hold)
   *  cannot email the same milestone again on every 15-minute poll. */
  lastTrackingKey?: string | null;
  lastTrackingLocator?: string | null;
  returnMethod?: string | null;
  products?: unknown;
};

export type SyncOutcome = {
  changed: boolean;
  /** Nothing written: a submission joined the parcel meanwhile (lib/parcels/locks.ts). */
  refused?: typeof MEMBERSHIP_CHANGED;
  status?: string;
  emailsSent: string[];
  emailsFailed: string[];
};

async function sendEmail(payload: Record<string, unknown>): Promise<number> {
  try {
    // Inside the try: an environment with no Postmark is logged below and
    // counted as a failed email, never skipped in silence.
    const token = postmarkEnv().serverToken;
    const res = await axios.post(POSTMARK_API_URL, payload, {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Postmark-Server-Token": token,
      },
    });
    return res.status;
  } catch (error: any) {
    console.error(
      "Amphora status email error:",
      describeError(error)
    );
    return 500;
  }
}

/**
 * Persist a status change and send whatever it entitles the customer to.
 *
 * Persist happens BEFORE emailing on purpose: a redelivery (or the next poll)
 * then finds the status unchanged and does nothing, so nobody can be emailed
 * twice. The cost is that a failed email is not retried — hence the loud log.
 */
export async function applyReturnStatus(
  id: VerifiedOrderId,
  order: SyncableOrder,
  payload: AmphoraWebhookReturn
): Promise<SyncOutcome> {
  // The capability names the row written: never another order's.
  if (String(order.id) !== id) throw new Error(`applyReturnStatus: ${id} is not order ${order.id}`);
  const actions = decideWebhookActions(order, payload);
  const persist = actions.noop ? null : actions.persist;

  // F4-4a (Codex F10 + verify): the PARCEL that stores this Amphora id is
  // decided from its OWN stored state, not from the order's: a carrier
  // Amphora assigns later at an unchanged status (the order's status equality
  // makes `decideWebhookActions` a no-op) still reaches the registration the
  // lifecycle reads. Written in the same transaction as the order, under
  // R3-5 — its frozen member submissions, its shipments, the registration,
  // then the order row. Its status whenever Amphora sends one; its physical
  // tracking only where the parcel holds none yet (R3-4: our own Correos
  // label is never replaced by Amphora's carrier). A return no parcel stores
  // (pre-lifecycle) writes the order only.
  const found = payload.id ? await registrationOfAmphoraReturn(String(payload.id)) : null;
  const parcel = found && found.orderId === String(id) ? found : null;
  const orderWrite = persist ? [writeDb(id).update(orders).set(persist).where(eq(orders.id, id)).getSQL()] : [];
  let parcelChanged = false;
  if (parcel) {
    const status = String(payload.internal_status ?? "").trim() || null;
    const number = payload.carrier_number || null;
    const registrationId = parcel.registrationId;
    const results = await withFrozenMembers(() => registrationMembers(registrationId), (members) => writeDb(id).transact([
      ...registrationLocks(registrationId, members),
      sql`
        UPDATE parcel_registrations r
           SET status = COALESCE(${status}::text, r.status),
               locator = CASE WHEN r.locator IS NULL THEN ${number}::text ELSE r.locator END,
               carrier = CASE WHEN r.locator IS NULL AND ${number}::text IS NOT NULL
                              THEN ${payload.carrier || UNKNOWN_CARRIER}::text ELSE r.carrier END,
               carrier_url = CASE WHEN r.locator IS NULL AND ${number}::text IS NOT NULL
                                  THEN ${payload.carrier_url || null}::text ELSE r.carrier_url END
         WHERE r.id = ${registrationId} AND r.order_id = ${id} AND r.amphora_return_id = ${String(payload.id)}
           AND (r.status IS DISTINCT FROM COALESCE(${status}::text, r.status)
                OR (r.locator IS NULL AND ${number}::text IS NOT NULL))
        RETURNING r.id`,
      ...orderWrite,
    ]));
    // A member joined the parcel after the freeze: NOTHING was written (the
    // order row neither), so no email either. The caller answers it as a
    // refusal — the webhook non-2xx so Amphora redelivers, the cron on its
    // next tick.
    if (!results.ok) return { changed: false, refused: results.refused, emailsSent: [], emailsFailed: [] };
    parcelChanged = (results.value[registrationLocks(registrationId, []).length] ?? []).length === 1;
  } else if (persist) {
    await writeDb(id).transact(orderWrite);
  }
  if (!persist) return { changed: parcelChanged, emailsSent: [], emailsFailed: [] };

  const locale = readLocale(order.locale);
  const exchange = exchangeFromProducts((order as any).products);
  const emailsSent: string[] = [];
  const emailsFailed: string[] = [];

  for (const email of actions.emails) {
    const built =
      email === "collectionScheduled"
        ? buildCollectionScheduledEmail(
            order.shippingName,
            locale,
            { number: payload.carrier_number, url: payload.carrier_url },
            exchange
          )
        : email === "trackingInTransit"
          ? buildTrackingUpdateEmail("in_transit", order.shippingName, locale)
          : email === "trackingProblem"
            ? buildTrackingUpdateEmail("problem", order.shippingName, locale)
            : // Arrival only: "it's here, we're checking it". No refund or
              // replacement promise, because the count is not done yet and may
              // come up short (#312246 was promised two replacements for one
              // garment). The outcome is told by settlement's own emails.
              buildTrackingUpdateEmail("received", order.shippingName, locale);

    const status = await sendEmail({
      ...built,
      To: order.email,
      MessageStream: "outbound",
    });
    if (status === 200) {
      emailsSent.push(email);
    } else {
      emailsFailed.push(email);
      console.error(
        `[amphora-sync] order ${order.id}: status saved as ${persist.returnStatus} but the "${email}" email FAILED (${status}). Customer needs a manual notice.`
      );
    }
  }

  // A problem is the one state where a human has to act.
  //
  // This used to be a `console.error` covering only two of the four exception
  // statuses. Vercel keeps runtime logs for about an hour, so that was not a
  // record anyone would find tomorrow: #310664 sat stranded for three weeks
  // while exactly that line repeated every 15 minutes, unread.
  //
  // `opsIncident` — not `emails.includes("trackingProblem")`. The two agree on
  // a tracked parcel, and disagree on the case that matters most: an incident
  // with no tracking number sends the customer nothing, because there is
  // nothing to tell them, and used to therefore alert nobody either.
  if (actions.opsIncident) {
    // Three outcomes, not two. An incident notice that Postmark rejected is
    // not the same as one we never had a parcel to send — the first needs a
    // human to send the notice, the second needs a human to find the parcel —
    // and telling ops "no tracking number" about a 500 would send them looking
    // for the wrong thing.
    const attempted = actions.emails.includes("trackingProblem");
    const customerLine = !attempted
      ? `The customer has NOT been emailed — there is no tracking number to tell them about, so this ticket has no parcel behind it. Chase Amphora, then tell the customer yourself.`
      : emailsSent.includes("trackingProblem")
        ? `The customer has been emailed. Someone needs to find out what happened to the parcel.`
        : `The customer has NOT been emailed — the incident notice FAILED to send. Send it by hand, then find out what happened to the parcel.`;
    await alertOps(
      `[returns] TRACKING INCIDENT — order ${order.orderNumber}`,
      [
        `Amphora reports ${payload.internal_status} for ${order.orderNumber}.`,
        `Parcel: ${payload.carrier_number ?? order.locator ?? "(none on file)"}`,
        `Carrier: ${payload.carrier ?? "(unknown)"}`,
        `Customer: ${order.email}`,
        customerLine,
      ].join("\n")
    );
  }

  return {
    changed: true,
    status: persist.returnStatus,
    emailsSent,
    emailsFailed,
  };
}
