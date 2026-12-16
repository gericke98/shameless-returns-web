import "server-only";
// A PARCEL's customer emails (F4-3 §7, rev 2 R8, rev 3 Q4): the journey
// milestones `milestone:collection | in_transit | received` and the incidents
// `incident:<fact_version>`. Owned by the registration — one effect per
// (registration, key), UNIQUE — whichever source reached the milestone first
// (the Amphora refresh, lib/parcels/refresh.ts, or Correos tracking-sync,
// lib/parcels/correosTracking.ts) inserted it; effectDispatch runs it.
//
// Recipient: the order's customer, once per parcel, in the parcel's own
// language (`parcel_registrations.email_locale`, D11-A). Copy: the Correos
// tracking notices (`buildTrackingUpdateEmail`, unchanged) and, for any other
// lane, "your collection is booked for <date>" (`buildCollectionBookedEmail`,
// cm-plan N1 R2-7). Which copy a collection gets is decided by the parcel's
// LANE, explicit data on its shipments (`return_shipments.method`): a Correos
// label's parcel was accepted by Correos; any other parcel's collection was
// BOOKED — a date Amphora confirmed on the parcel's collection request
// (lib/collection/confirm.ts). That notice is the request's (R3-b): it waits
// until the request is confirmed (its prerequisite), its claim re-checks the
// confirmation it tells and that the request's target is current (R3-a), and
// its outcome completes a method-change owner (R2-6).
//
// Suppression (Q4) is decided at dispatch, by the claim under the parcel's
// locks: a journey milestone is not sent when one of equal or higher rank of
// the SAME parcel was already sent (`confirmed`, an operator's confirmation, or
// a `historical` send converted at cutover) — the claim records it `refused`
// ("withheld: …", no alert). Incidents never suppress and are never
// suppressed: an incident does not stop the arrival email (today's
// trackingUpdate.ts behaviour, kept).
import { sql, type SQL } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import { getOrderByIdFresh } from "@/db/queries";
import { buildCollectionBookedEmail, buildTrackingUpdateEmail, type EmailPayload, type ExchangeInfo } from "@/lib/emails";
import { exchangeFromProducts } from "@/lib/exchange";
import type { EmailLocale } from "@/lib/i18n";
import { storedEmailLocale } from "@/lib/emailLanguage";
import type { DispatchOutcome, RegistrationScope } from "@/lib/lifecycle/effects";
import { JOURNEY_MILESTONES, JOURNEY_RANK, milestoneKey, type JourneyMilestone } from "@/lib/registrationFacts";
import { sendPostmark } from "@/lib/server/postmark";
import type { TrackingKey } from "@/lib/trackingUpdate";
import { ACTIONS } from "@/placeholder";
import { rowsOf, type ProviderEffect } from "./common";
import { notifyConfig } from "./config";
import { LOGO, notifyKey, type ParcelTemplate } from "./notify";
import { collectionClaimable } from "@/lib/parcels/collectionFact";
import { collectionTargetCurrent } from "@/lib/collection/predicates";
import { NOTICE_PREREQUISITE_REASON, noticeReady, noticeSentStatement } from "@/lib/collection/outcomes";

type ParcelVars =
  | { copy: "tracking"; key: TrackingKey; name: string }
  | {
      copy: "collection-booked";
      name: string;
      /** The date confirmed on the parcel's collection request. */
      date: string;
      /** The parcel's tracking number, when Amphora has assigned one by the claim. */
      tracking: { number: string; url: string | null } | null;
      exchange: ExchangeInfo | null;
    };

export type ParcelNotifyRequest = {
  template: ParcelTemplate;
  to: string;
  locale: EmailLocale;
  subject: string;
  vars: ParcelVars;
  /** cm-plan N1 R3-b: the collection request whose confirmed date this notice tells, and that confirmation — frozen at claim. */
  collectionRequestId?: string;
  confirmationId?: string;
};

/** The email as today's builders make it. Pure: same request, same email. */
export function renderParcel(request: Pick<ParcelNotifyRequest, "locale" | "vars">): EmailPayload {
  const v = request.vars;
  return v.copy === "tracking"
    ? buildTrackingUpdateEmail(v.key, v.name, request.locale)
    : buildCollectionBookedEmail(v.name, request.locale, v.date, v.tracking, v.exchange);
}

/** The journey milestone of a command key, or null for an incident. */
export function journeyOf(commandKey: string): JourneyMilestone | null {
  return JOURNEY_MILESTONES.find((m) => milestoneKey(m) === commandKey) ?? null;
}

/**
 * Q4: the claim guard of a journey milestone, over the claim's `e` (this
 * effect) and `r` (its registration, locked). Exported for the tests that pin
 * it.
 */
export function suppressionGuard(milestone: JourneyMilestone): { holds: SQL; reason: string } {
  const atOrAbove = JOURNEY_MILESTONES.filter((m) => JOURNEY_RANK[m] >= JOURNEY_RANK[milestone]).map(milestoneKey);
  const keys = sql`${`{${atOrAbove.join(",")}}`}::text[]`;
  return {
    holds: sql`NOT EXISTS (SELECT 1 FROM shipment_effects o
                            WHERE o.registration_id = r.id AND o.order_id = r.order_id AND o.id <> e.id
                              AND o.command_key = ANY (${keys})
                              AND (o.state IN ('confirmed', 'historical')
                                   OR (o.state = 'resolved' AND o.resolution = 'confirmed')))`,
    reason: `this parcel's customer was already told of ${milestone} or a later milestone`,
  };
}

/**
 * `milestone:collection` — not suppressed by a later milestone, AND:
 *  - a notice its collection request owns (cm-plan N1 R3-b): bound to the
 *    FROZEN request — that request is still `confirmed` with the very
 *    confirmation this notice tells (written on this row by confirmCollection)
 *    and its target is current (R3-a), re-read under the claim's locks;
 *  - a notice no request owns (a CORREOS parcel's): the parcel may be told
 *    (lib/parcels/collectionFact.ts).
 */
export function collectionGuard(frozen: { collectionRequestId?: string; confirmationId?: string } | undefined): { holds: SQL; reason: string } {
  const suppressed = suppressionGuard("collection");
  if (frozen?.collectionRequestId) {
    return {
      holds: sql`(${suppressed.holds}
                  AND EXISTS (SELECT 1 FROM collection_requests gc
                               WHERE gc.id = ${frozen.collectionRequestId}::uuid AND gc.id = e.collection_request_id
                                 AND gc.registration_id = r.id AND gc.order_id = r.order_id AND gc.state = 'confirmed'
                                 AND gc.confirmation_id = ${frozen.confirmationId ?? null}::uuid
                                 AND e.collection_confirmation_id = gc.confirmation_id
                                 AND ${collectionTargetCurrent(sql`gc`)}))`,
      reason: `${suppressed.reason}, or its collection request is no longer confirmed for its live parcel`,
    };
  }
  return {
    holds: sql`(${suppressed.holds} AND ${collectionClaimable(sql`r`)})`,
    reason: `${suppressed.reason}, or its collection is not recorded as booked`,
  };
}

export function parcelNotifyEffect(
  scope: RegistrationScope,
  registrationId: string,
  commandKey: string
): ProviderEffect<ParcelNotifyRequest> {
  const { orderId } = scope;
  const { template } = notifyKey(commandKey);
  if (!(["milestone:collection", "milestone:in_transit", "milestone:received", "incident"] as string[]).includes(template)) {
    throw new Error(`${commandKey} is not a parcel's email`);
  }
  const parcelTemplate = template as ParcelTemplate;
  const milestone = journeyOf(commandKey);

  const own = sql`e.registration_id = ${registrationId}::uuid AND e.order_id = ${orderId} AND e.kind = 'notify' AND e.command_key = ${commandKey}`;

  return {
    ...(milestone ? { claimGuard: (request: ParcelNotifyRequest) => (milestone === "collection" ? collectionGuard(request) : suppressionGuard(milestone)) } : {}),
    // R3-b: the collection notice of a request waits for its confirmation —
    // the same rule recovery reads (lib/lifecycle/recovery.ts).
    ...(milestone === "collection"
      ? {
          prerequisite: {
            async ready() {
              return rowsOf(await readQuery(sql`SELECT 1 FROM shipment_effects e WHERE ${own} AND ${noticeReady(sql`e`)}`)).length === 1;
            },
            holds: noticeReady(sql`e`),
            reason: NOTICE_PREREQUISITE_REASON,
          },
        }
      : {}),
    // R2-6: "booked for <date>" sent — a method-change owner is done.
    onConfirmed: (_outcome, guard, request) =>
      request?.collectionRequestId ? [noticeSentStatement(request.collectionRequestId, guard)] : [],

    async prepare() {
      notifyConfig(parcelTemplate); // D3: refuses before anything is claimed
      const order = await getOrderByIdFresh(orderId);
      if (!order) throw new FatalError(`order ${orderId} does not exist`);
      const [parcel] = rowsOf(
        await readQuery(sql`
          SELECT r.locator, r.carrier_url, r.email_locale,
                 (SELECT json_agg(DISTINCT sh.method) FROM return_shipments sh
                   WHERE sh.registration_id = r.id AND sh.order_id = r.order_id) AS methods
            FROM parcel_registrations r
           WHERE r.id = ${registrationId} AND r.order_id = ${orderId}`)
      );
      if (!parcel) throw new FatalError(`parcel ${registrationId} is not order ${orderId}'s`);
      // D11-A (drizzle/0030): the PARCEL's own language, decided when it was
      // created — never the order's, and never one of the several submissions
      // it may carry. Frozen into the request here.
      const locale = storedEmailLocale(parcel.email_locale, `parcel ${registrationId}`);
      const methods: string[] = (typeof parcel.methods === "string" ? JSON.parse(parcel.methods) : parcel.methods) ?? [];
      if (methods.length !== 1) throw new FatalError(`parcel ${registrationId} has shipments of ${methods.length} lanes (${methods.join(", ")}): which email is a human's call`);
      const method = methods[0];

      let vars: ParcelVars;
      let booking: { collectionRequestId: string; confirmationId: string } | undefined;
      if (parcelTemplate === "milestone:collection" && method !== "CORREOS") {
        // The date is the parcel's collection request's, confirmed (R3-b) —
        // never a tracking number or a carrier assignment.
        const [told] = rowsOf(
          await readQuery(sql`
            SELECT c.id, c.state, c.confirmation_id, to_char(c.confirmed_date, 'YYYY-MM-DD') AS confirmed_date,
                   e.collection_confirmation_id
              FROM shipment_effects e
              JOIN collection_requests c ON c.id = e.collection_request_id AND c.registration_id = e.registration_id
             WHERE ${own}`)
        );
        if (!told) throw new FatalError(`parcel ${registrationId}'s ${commandKey} belongs to no collection request: there is no booked date to tell`);
        if (told.state !== "confirmed" || !told.confirmation_id || String(told.confirmation_id) !== String(told.collection_confirmation_id)) {
          throw new FatalError(`collection request ${told.id} is ${told.state}: no confirmed date for this notice`);
        }
        booking = { collectionRequestId: String(told.id), confirmationId: String(told.confirmation_id) };
        // What THIS parcel exchanges: the CAMBIO lines that travel in it.
        const exchanged = rowsOf(
          await readQuery(sql`
            SELECT p.title, sl.new_variant_title
              FROM parcel_lines l
              JOIN submission_lines sl ON sl.submission_id = l.submission_id AND sl.productsorder_id = l.productsorder_id
              JOIN productsorder p ON p.id = l.productsorder_id AND p.order_id = ${orderId}
             WHERE l.registration_id = ${registrationId} AND l.order_id = ${orderId} AND sl.action = ${ACTIONS.CHANGE}
             ORDER BY l.productsorder_id`)
        );
        vars = {
          copy: "collection-booked",
          name: order.shippingName,
          date: String(told.confirmed_date),
          tracking: parcel.locator ? { number: String(parcel.locator), url: parcel.carrier_url ?? null } : null,
          exchange: exchangeFromProducts(
            exchanged.map((l) => ({ action: ACTIONS.CHANGE, title: l.title, new_variant_title: l.new_variant_title }) as any)
          ),
        };
      } else {
        const key: TrackingKey =
          parcelTemplate === "milestone:collection"
            ? "accepted"
            : parcelTemplate === "milestone:in_transit"
              ? "in_transit"
              : parcelTemplate === "milestone:received"
                ? "received"
                : "problem";
        vars = { copy: "tracking", key, name: order.shippingName };
      }
      const subject = renderParcel({ locale, vars }).Subject;
      return { template: parcelTemplate, to: order.email, locale, subject, vars, ...(booking ?? {}) };
    },

    async dispatch(request, effectId): Promise<DispatchOutcome> {
      const email = renderParcel(request);
      const result = await sendPostmark({
        from: email.From,
        to: request.to,
        subject: email.Subject,
        textBody: email.TextBody,
        htmlBody: email.HtmlBody,
        // The booked copy embeds the logo (cid), as the change emails do.
        attachments: request.vars.copy === "collection-booked" ? [LOGO] : [],
        metadata: { registration_id: registrationId, effect_id: effectId },
        tag: request.template,
      });
      switch (result.kind) {
        case "accepted":
          return { kind: "confirmed", externalId: result.messageId, evidence: { messageId: result.messageId } };
        case "refused":
          return { kind: "rejected", reason: `Postmark ${result.code}: ${result.message}`, evidence: { errorCode: result.code } };
        case "not-sent":
          return { kind: "not-sent", reason: result.reason };
        case "ambiguous":
          return { kind: "ambiguous", reason: result.reason };
      }
    },
  };
}
