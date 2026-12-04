import "server-only";
// A PARCEL's customer emails (F4-3 §7, rev 2 R8, rev 3 Q4): the journey
// milestones `milestone:collection | in_transit | received` and the incidents
// `incident:<fact_version>`. Owned by the registration — one effect per
// (registration, key), UNIQUE — whichever source reached the milestone first
// (the Amphora refresh, lib/parcels/refresh.ts, or Correos tracking-sync,
// lib/parcels/correosTracking.ts) inserted it; effectDispatch runs it.
//
// Recipient: the order's customer, once per parcel. Copy: today's builders
// (lib/emails.ts), unchanged — the Correos tracking notices
// (`buildTrackingUpdateEmail`) and Amphora's collection notice
// (`buildCollectionScheduledEmail`). Which copy a collection gets is decided by
// the parcel's LANE, explicit data on its shipments (`return_shipments.method`):
// a Correos label's parcel was accepted by Correos; any other parcel's
// collection was scheduled by Amphora with its tracking number.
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
import { buildCollectionScheduledEmail, buildTrackingUpdateEmail, type EmailPayload, type ExchangeInfo } from "@/lib/emails";
import { exchangeFromProducts } from "@/lib/exchange";
import { readLocale, type Locale } from "@/lib/i18n";
import type { DispatchOutcome, RegistrationScope } from "@/lib/lifecycle/effects";
import { JOURNEY_MILESTONES, JOURNEY_RANK, milestoneKey, type JourneyMilestone } from "@/lib/registrationFacts";
import { sendPostmark } from "@/lib/server/postmark";
import type { TrackingKey } from "@/lib/trackingUpdate";
import { ACTIONS } from "@/placeholder";
import { rowsOf, type ProviderEffect } from "./common";
import { notifyConfig } from "./config";
import { notifyKey, type ParcelTemplate } from "./notify";
import { collectionClaimable } from "@/lib/parcels/collectionFact";

type ParcelVars =
  | { copy: "tracking"; key: TrackingKey; name: string }
  | { copy: "collection-scheduled"; name: string; tracking: { number: string; url: string | null }; exchange: ExchangeInfo | null };

export type ParcelNotifyRequest = {
  template: ParcelTemplate;
  to: string;
  locale: Locale;
  subject: string;
  vars: ParcelVars;
};

/** The email as today's builders make it. Pure: same request, same email. */
export function renderParcel(request: Pick<ParcelNotifyRequest, "locale" | "vars">): EmailPayload {
  const v = request.vars;
  return v.copy === "tracking"
    ? buildTrackingUpdateEmail(v.key, v.name, request.locale)
    : buildCollectionScheduledEmail(v.name, request.locale, v.tracking, v.exchange);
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
 * K3: `milestone:collection` — not suppressed by a later milestone, AND the
 * parcel may be told (lib/parcels/collectionFact.ts): a booking claim needs
 * the recorded fact, never a carrier assignment. Re-checked under the claim.
 */
function collectionGuard(): { holds: SQL; reason: string } {
  const suppressed = suppressionGuard("collection");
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

  return {
    ...(milestone ? { claimGuard: () => (milestone === "collection" ? collectionGuard() : suppressionGuard(milestone)) } : {}),

    async prepare() {
      notifyConfig(parcelTemplate); // D3: refuses before anything is claimed
      const order = await getOrderByIdFresh(orderId);
      if (!order) throw new FatalError(`order ${orderId} does not exist`);
      const locale = readLocale(order.locale);
      const [parcel] = rowsOf(
        await readQuery(sql`
          SELECT r.locator, r.carrier_url,
                 (SELECT json_agg(DISTINCT sh.method) FROM return_shipments sh
                   WHERE sh.registration_id = r.id AND sh.order_id = r.order_id) AS methods
            FROM parcel_registrations r
           WHERE r.id = ${registrationId} AND r.order_id = ${orderId}`)
      );
      if (!parcel) throw new FatalError(`parcel ${registrationId} is not order ${orderId}'s`);
      const methods: string[] = (typeof parcel.methods === "string" ? JSON.parse(parcel.methods) : parcel.methods) ?? [];
      if (methods.length !== 1) throw new FatalError(`parcel ${registrationId} has shipments of ${methods.length} lanes (${methods.join(", ")}): which email is a human's call`);
      const method = methods[0];

      let vars: ParcelVars;
      if (parcelTemplate === "milestone:collection" && method !== "CORREOS") {
        if (!parcel.locator) throw new FatalError(`parcel ${registrationId} has no tracking number: no collection email to send`);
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
          copy: "collection-scheduled",
          name: order.shippingName,
          tracking: { number: String(parcel.locator), url: parcel.carrier_url ?? null },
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
      return { template: parcelTemplate, to: order.email, locale, subject, vars };
    },

    async dispatch(request, effectId): Promise<DispatchOutcome> {
      const email = renderParcel(request);
      const result = await sendPostmark({
        from: email.From,
        to: request.to,
        subject: email.Subject,
        textBody: email.TextBody,
        htmlBody: email.HtmlBody,
        attachments: [],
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
