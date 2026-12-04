import "server-only";
// The `notify` effect (F4 plan rev 3 §A step 4, R3, R4; F4-1 B4, T4): one
// customer email, keyed by its template (the effect's command key).
//
// The frozen request names the message — template, recipient, locale,
// subject, the label row — plus the plain values the template is rendered
// from. Never the rendered HTML, never the PDF: `dispatch` renders it again,
// deterministically, with today's builders (lib/emails.ts), unchanged.
//
// No reconcile: Postmark has no lookup by our key that proves a send (memory:
// postmark-accepts-and-discards), so a lost answer is `unknown`; the
// Metadata {submission_id, effect_id} is what the human searches by.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import { getOrderByIdFresh } from "@/db/queries";
import {
  buildAmphoraEmail,
  buildCancellationEmail,
  buildCollectionArrangingEmail,
  buildCollectionBookedEmail,
  buildMethodChangePayLinkEmail,
  buildCorreosEmail,
  buildSelfReturnInstructionsEmail,
  buildSelfReturnReminderEmail,
  buildSelfTrackingConfirmedEmail,
  buildSelfTrackingRejectedEmail,
  type EmailPayload,
  type ExchangeInfo,
} from "@/lib/emails";
import { exchangeFromProducts } from "@/lib/exchange";
import { readLocale, type Locale } from "@/lib/i18n";
import { isCancelled } from "@/lib/submissionStates";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import { sendPostmark, type PostmarkAttachment } from "@/lib/server/postmark";
import { parseShippingName } from "@/lib/server/shipping";
import { ACTIONS, base64img } from "@/placeholder";
import { rowsOf, type ProviderEffect } from "./common";
import { CHANGE_NOTIFY_TEMPLATES, changeKey, type ChangeNotifyTemplate } from "@/lib/methodChange/keys";
import { bookedSentStatement, changeEffectRunnable } from "@/lib/methodChange/outcomes";
import { isChangeArranging, isChangeAwaitingPayment, isChangeBooked } from "@/lib/methodChange/states";
import { isSelfOnlyNotice, selfNoticeClaimGuard } from "@/lib/lifecycle/selfNotices";
import { changeTargetCurrent, TARGET_NOT_CURRENT_REASON } from "@/lib/methodChange/target";
import { notifyConfig } from "./config";

/**
 * The customer emails the lifecycle sends. A lane template's command key IS
 * its name; a SELF tracking email is about ONE attempt, so its command key is
 * `<template>:<attempt id>` (F4-2 §3, A2) — the attempt id is explicit data in
 * the key, the effect's identity, never matched from content.
 */
export type NotifyTemplate =
  | "label"
  | "collection"
  | "instructions"
  | "reminder"
  | "tracking-rejected"
  | "tracking-confirmed"
  /** F7: the customer's cancellation notice — key `cancelled:<submission id>` (lib/submissionStates.ts). */
  | "cancelled"
  /** Change-method B2 §5: a method change's emails — key `<template>:<change id>` (lib/methodChange/keys.ts). */
  | ChangeNotifyTemplate
  | ParcelTemplate;
/**
 * A PARCEL's emails (F4-3 R8 / Q4), owned by its registration: one template
 * per journey milestone key (`milestone:<m>`) and one for every incident key
 * (`incident:<fact_version>`) — lib/lifecycle/providers/parcelNotify.ts.
 */
export type ParcelTemplate = "milestone:collection" | "milestone:in_transit" | "milestone:received" | "incident";
export const PARCEL_TEMPLATES: readonly ParcelTemplate[] = [
  "milestone:collection",
  "milestone:in_transit",
  "milestone:received",
  "incident",
];
type AttemptTemplate = "tracking-rejected" | "tracking-confirmed";
const ATTEMPT_TEMPLATES: readonly AttemptTemplate[] = ["tracking-rejected", "tracking-confirmed"];
const LANE_TEMPLATES: readonly NotifyTemplate[] = ["label", "collection", "instructions", "reminder"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INCIDENT_KEY = /^incident:(0|[1-9][0-9]*)$/;
const CANCELLED_KEY = /^cancelled:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** A notify command key, read as the effect's identity: its template and, for an attempt email, the attempt. */
export function notifyKey(commandKey: string): { template: NotifyTemplate; attemptId: string | null } {
  if ((LANE_TEMPLATES as readonly string[]).includes(commandKey)) return { template: commandKey as NotifyTemplate, attemptId: null };
  if ((PARCEL_TEMPLATES as readonly string[]).includes(commandKey) && commandKey !== "incident") {
    return { template: commandKey as ParcelTemplate, attemptId: null };
  }
  if (INCIDENT_KEY.test(commandKey)) return { template: "incident", attemptId: null };
  if (CANCELLED_KEY.test(commandKey)) return { template: "cancelled", attemptId: null };
  const change = changeKey(commandKey);
  if (change && (CHANGE_NOTIFY_TEMPLATES as readonly string[]).includes(change.what)) {
    return { template: change.what as ChangeNotifyTemplate, attemptId: null };
  }
  const sep = commandKey.indexOf(":");
  const template = commandKey.slice(0, sep) as AttemptTemplate;
  const attemptId = commandKey.slice(sep + 1);
  if (sep > 0 && ATTEMPT_TEMPLATES.includes(template) && UUID.test(attemptId)) return { template, attemptId };
  throw new Error(`no notify template for command key "${commandKey}"`);
}

/** The command key of an attempt's email. */
export const attemptNotifyKey = (template: AttemptTemplate, attemptId: string) => `${template}:${attemptId}`;

type Vars =
  | { template: "label"; name: string; exchange: ExchangeInfo | null }
  | { template: "collection"; name: string; exchange: ExchangeInfo | null; tracking: { number: string | null; url: string | null } }
  | { template: "instructions" | "reminder"; name: string; orderId: string; portalUrl: string }
  | { template: "tracking-rejected"; name: string; orderId: string; portalUrl: string; number: string }
  | { template: "tracking-confirmed"; name: string; number: string; carrier: string }
  | { template: "cancelled"; orderNumber: string }
  | { template: "pay-link"; name: string; amountCents: number; payUrl: string; pickupDate: string }
  | { template: "collection-arranging"; name: string; requestedDate: string }
  | { template: "collection-booked"; name: string; confirmedDate: string };

export type NotifyRequest = {
  template: NotifyTemplate;
  to: string;
  locale: Locale;
  subject: string;
  labelId?: number;
  vars: Vars;
  /** Change-method: the change a change email is about (the effect's `method_change_id`). */
  methodChangeId?: string;
};

/** The inline logo every template but the Amphora one embeds (as today). */
const LOGO: PostmarkAttachment = { Name: "mail.jpg", Content: base64img, ContentType: "image/jpeg", ContentID: "embedded-image" };

/** The email as today's builder makes it. Pure: same request, same email. */
export function render(request: Pick<NotifyRequest, "locale" | "vars">): EmailPayload {
  const v = request.vars;
  switch (v.template) {
    case "label":
      return buildCorreosEmail(v.name, request.locale, v.exchange);
    case "collection":
      return buildAmphoraEmail(v.name, request.locale, v.tracking, v.exchange);
    case "instructions":
      return buildSelfReturnInstructionsEmail(v.name, request.locale, v.orderId, v.portalUrl);
    case "reminder":
      return buildSelfReturnReminderEmail(v.name, request.locale, v.orderId, v.portalUrl);
    case "tracking-rejected":
      return buildSelfTrackingRejectedEmail(v.name, request.locale, v.orderId, v.portalUrl, v.number);
    case "tracking-confirmed":
      return buildSelfTrackingConfirmedEmail(v.name, request.locale, v.number, v.carrier);
    case "cancelled":
      return buildCancellationEmail(request.locale, v.orderNumber);
    case "pay-link":
      return buildMethodChangePayLinkEmail(v.name, request.locale, v.amountCents, v.payUrl, v.pickupDate);
    case "collection-arranging":
      return buildCollectionArrangingEmail(v.name, request.locale, v.requestedDate);
    case "collection-booked":
      return buildCollectionBookedEmail(v.name, request.locale, v.confirmedDate);
  }
}

/** Over the claim's `e` and `sh`: the booked email's change still owns this shipment and its frozen target is current. */
const bookedClaimGuard = {
  holds: sql`EXISTS (SELECT 1 FROM method_changes bmc
                      WHERE bmc.id = e.method_change_id AND bmc.shipment_id = sh.id AND ${changeTargetCurrent(sql`bmc`)})`,
  reason: TARGET_NOT_CURRENT_REASON,
};

const isChangeTemplate = (t: NotifyTemplate): t is ChangeNotifyTemplate => (CHANGE_NOTIFY_TEMPLATES as readonly string[]).includes(t);

export function notifyEffect(scope: LifecycleScope, shipmentId: string, commandKey: string): ProviderEffect<NotifyRequest> {
  const { submissionId, orderId } = scope;
  const { template, attemptId } = notifyKey(commandKey);
  const shipmentScope = sql`sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`;

  return {
    // B2 §5: a change's email waits for what it states (its pay link attached,
    // its approve confirmed) — the same rule recovery reads.
    ...(isChangeTemplate(template)
      ? {
          prerequisite: {
            async ready() {
              const rows = rowsOf(
                await readQuery(sql`
                  SELECT 1 FROM shipment_effects e JOIN return_shipments sh ON sh.id = e.shipment_id
                   WHERE e.shipment_id = ${shipmentId} AND e.kind = 'notify' AND e.command_key = ${commandKey}
                     AND ${shipmentScope} AND ${changeEffectRunnable(sql`e`)}`)
              );
              return rows.length === 1;
            },
            holds: changeEffectRunnable(sql`e`),
            reason: "what the method change's email states is not true yet",
          },
        }
      : {}),
    // K6: a SELF-only notice is sent only while the return is self-shipped
    // (lib/lifecycle/selfNotices.ts — the same set the change supersedes).
    ...(isSelfOnlyNotice(template) ? { claimGuard: () => selfNoticeClaimGuard } : {}),
    // K4: "booked for <date>" goes only while the change's frozen parcel is
    // still the return's live parcel (lib/methodChange/target.ts) — the same
    // predicate confirm decided on, re-read under the claim's locks.
    ...(template === "collection-booked" ? { claimGuard: () => bookedClaimGuard } : {}),
    // "Booked for <date>" sent: the change is done (lib/methodChange/outcomes.ts).
    onConfirmed: (_outcome, guard, request) =>
      request?.template === "collection-booked" && request.methodChangeId ? [bookedSentStatement(request.methodChangeId, guard)] : [],

    async prepare() {
      notifyConfig(template); // D3: refuses before anything is claimed — what THIS template needs
      const order = await getOrderByIdFresh(orderId);
      if (!order) throw new FatalError(`order ${orderId} does not exist`);
      const locale = readLocale(order.locale);
      // F4-1 T9.6: what THIS submission exchanges — its own CAMBIO lines (the
      // row's title, the replacement the customer chose at proposal), never
      // the order's products, which carry other submissions' actions. Name,
      // email and locale stay the order's: they are contact data.
      const exchanged = rowsOf(
        await readQuery(sql`
          SELECT p.title, sl.new_variant_title
            FROM submission_lines sl
            JOIN return_submissions s ON s.id = sl.submission_id AND s.order_id = ${orderId}
            JOIN productsorder p ON p.id = sl.productsorder_id AND p.order_id = ${orderId}
           WHERE sl.submission_id = ${submissionId} AND sl.action = ${ACTIONS.CHANGE}
           ORDER BY sl.productsorder_id`)
      );
      const exchange = exchangeFromProducts(
        exchanged.map((l) => ({ action: ACTIONS.CHANGE, title: l.title, new_variant_title: l.new_variant_title }) as any)
      );

      let vars: Vars;
      let labelId: number | undefined;
      let methodChangeId: string | undefined;
      if (template === "label") {
        // A shipment has ONE Correos label (correos_label never re-books).
        const labels = rowsOf(
          await readQuery(sql`
            SELECT l.id FROM return_labels l
              JOIN return_shipments sh ON sh.id = l.shipment_id AND sh.registration_id = l.registration_id
             WHERE ${shipmentScope} AND l.order_id = ${orderId}`)
        );
        if (labels.length === 0) {
          throw new FatalError(`shipment ${shipmentId} has no stored label PDF: the parcel may be registered, but there is nothing to send`);
        }
        if (labels.length > 1) throw new FatalError(`shipment ${shipmentId} has ${labels.length} labels; which to send is a human's call`);
        const [label] = labels;
        labelId = Number(label.id);
        vars = { template, name: parseShippingName(order.shippingName).name, exchange };
      } else if (template === "collection") {
        const [shipment] = rowsOf(
          // F4-4a: the carrier data is the parcel's (its registration).
          await readQuery(sql`
            SELECT r.locator, r.carrier_url FROM return_shipments sh
              JOIN parcel_registrations r ON r.id = sh.registration_id AND r.order_id = sh.order_id
             WHERE ${shipmentScope}`)
        );
        if (!shipment) throw new FatalError(`shipment ${shipmentId} is not submission ${submissionId}'s`);
        vars = {
          template,
          name: order.shippingName,
          exchange,
          tracking: { number: shipment.locator ?? null, url: shipment.carrier_url ?? null },
        };
      } else if (template === "tracking-rejected" || template === "tracking-confirmed") {
        // The attempt this email is about: of THIS shipment, in the state the email states.
        const [attempt] = rowsOf(
          await readQuery(sql`
            SELECT t.state, t.locator, t.carrier FROM tracking_attempts t
              JOIN return_shipments sh ON sh.id = t.shipment_id
             WHERE t.id = ${attemptId} AND ${shipmentScope}`)
        );
        if (!attempt) throw new FatalError(`tracking attempt ${attemptId} is not shipment ${shipmentId}'s`);
        const expected = template === "tracking-rejected" ? ["rejected"] : ["verified", "superseded"];
        if (!expected.includes(attempt.state)) {
          throw new FatalError(`tracking attempt ${attemptId} is ${attempt.state}: no ${template} email`);
        }
        vars =
          template === "tracking-rejected"
            ? { template, name: order.shippingName, orderId: order.id, portalUrl: notifyConfig(template).app.publicUrl, number: String(attempt.locator) }
            : { template, name: order.shippingName, number: String(attempt.locator), carrier: String(attempt.carrier) };
      } else if (template === "cancelled") {
        // F7: about THIS submission only, and only once it is cancelled.
        if (commandKey !== `cancelled:${submissionId}`) {
          throw new FatalError(`${commandKey} is not submission ${submissionId}'s cancellation notice`);
        }
        const [owner] = rowsOf(
          await readQuery(sql`
            SELECT s.state FROM return_shipments sh
              JOIN return_submissions s ON s.id = sh.submission_id AND s.order_id = sh.order_id
             WHERE ${shipmentScope}`)
        );
        if (!owner) throw new FatalError(`shipment ${shipmentId} is not submission ${submissionId}'s`);
        if (!isCancelled(String(owner.state))) throw new FatalError(`submission ${submissionId} is ${owner.state}: no cancellation notice`);
        vars = { template, orderNumber: String(order.orderNumber ?? order.id) };
      } else if (isChangeTemplate(template)) {
        // B2 §5: the change is the effect's own `method_change_id` (rule 4),
        // and the key must be that change's key for this template.
        const [change] = rowsOf(
          await readQuery(sql`
            SELECT mc.id, mc.state, mc.amount_cents, mc.pay_url, to_char(mc.requested_date, 'YYYY-MM-DD') AS requested_date,
                   to_char(mc.confirmed_date, 'YYYY-MM-DD') AS confirmed_date
              FROM shipment_effects e
              JOIN return_shipments sh ON sh.id = e.shipment_id
              JOIN method_changes mc ON mc.id = e.method_change_id AND mc.submission_id = sh.submission_id
             WHERE e.shipment_id = ${shipmentId} AND e.kind = 'notify' AND e.command_key = ${commandKey} AND ${shipmentScope}`)
        );
        if (!change || commandKey !== `${template}:${change.id}`) throw new FatalError(`${commandKey} is no method change's ${template} email`);
        methodChangeId = String(change.id);
        const state = String(change.state);
        const name = order.shippingName;
        if (template === "pay-link") {
          if (!isChangeAwaitingPayment(state) || !change.pay_url) throw new FatalError(`method change ${change.id} is ${state}: no pay link to send`);
          vars = { template, name, amountCents: Number(change.amount_cents), payUrl: String(change.pay_url), pickupDate: String(change.requested_date) };
        } else if (template === "collection-arranging") {
          if (!isChangeArranging(state)) throw new FatalError(`method change ${change.id} is ${state}: not arranging a collection`);
          vars = { template, name, requestedDate: String(change.requested_date) };
        } else {
          if (!isChangeBooked(state) || !change.confirmed_date) throw new FatalError(`method change ${change.id} is ${state}: no confirmed date`);
          vars = { template, name, confirmedDate: String(change.confirmed_date) };
        }
      } else if (template === "instructions" || template === "reminder") {
        vars = { template, name: order.shippingName, orderId: order.id, portalUrl: notifyConfig(template).app.publicUrl };
      } else {
        // A parcel's email is its registration's (parcelNotify.ts), never a shipment's.
        throw new FatalError(`${commandKey} is a parcel's email, not shipment ${shipmentId}'s`);
      }

      const subject = render({ locale, vars }).Subject;
      return {
        template,
        to: order.email,
        locale,
        subject,
        ...(labelId !== undefined ? { labelId } : {}),
        ...(methodChangeId !== undefined ? { methodChangeId } : {}),
        vars,
      };
    },

    async dispatch(request, effectId): Promise<DispatchOutcome> {
      const email = render(request);
      let attachments: PostmarkAttachment[] = [];
      if (request.template === "label") {
        let rows: any[];
        try {
          rows = rowsOf(
            await readQuery(sql`
              SELECT l.pdf_base64 FROM return_labels l
                JOIN return_shipments sh ON sh.id = l.shipment_id AND sh.registration_id = l.registration_id
               WHERE l.id = ${request.labelId ?? -1} AND l.order_id = ${orderId} AND ${shipmentScope}`)
          );
        } catch (error) {
          return { kind: "not-sent", reason: `could not read label ${request.labelId}: ${(error as any)?.message ?? error}` };
        }
        if (!rows[0]) return { kind: "not-sent", reason: `label ${request.labelId} is not shipment ${shipmentId}'s` };
        attachments = [{ Name: "Return_label.pdf", Content: String(rows[0].pdf_base64), ContentType: "application/pdf" }, LOGO];
      } else if (request.template !== "collection" && request.template !== "cancelled") {
        attachments = [LOGO];
      }

      const result = await sendPostmark({
        from: email.From,
        to: request.to,
        subject: email.Subject,
        textBody: email.TextBody,
        htmlBody: email.HtmlBody,
        attachments,
        metadata: { submission_id: submissionId, effect_id: effectId },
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
