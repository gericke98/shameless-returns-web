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
  buildCorreosEmail,
  buildSelfReturnInstructionsEmail,
  buildSelfReturnReminderEmail,
  type EmailPayload,
  type ExchangeInfo,
} from "@/lib/emails";
import { exchangeFromProducts } from "@/lib/exchange";
import { readLocale, type Locale } from "@/lib/i18n";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import { sendPostmark, type PostmarkAttachment } from "@/lib/server/postmark";
import { parseShippingName } from "@/lib/server/shipping";
import { ACTIONS, base64img } from "@/placeholder";
import { rowsOf, type ProviderEffect } from "./common";
import { notifyConfig } from "./config";

/**
 * The customer emails the lifecycle sends. `tracking-confirmed` (R4) is NOT
 * here: no template for it exists in the codebase, and customer copy is not
 * written by this task.
 */
export type NotifyTemplate = "label" | "collection" | "instructions" | "reminder";

type Vars =
  | { template: "label"; name: string; exchange: ExchangeInfo | null }
  | { template: "collection"; name: string; exchange: ExchangeInfo | null; tracking: { number: string | null; url: string | null } }
  | { template: "instructions" | "reminder"; name: string; orderId: string; portalUrl: string };

export type NotifyRequest = {
  template: NotifyTemplate;
  to: string;
  locale: Locale;
  subject: string;
  labelId?: number;
  vars: Vars;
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
  }
}

export function notifyEffect(scope: LifecycleScope, shipmentId: string, template: NotifyTemplate): ProviderEffect<NotifyRequest> {
  const { submissionId, orderId } = scope;
  const shipmentScope = sql`sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`;

  return {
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
      } else {
        vars = { template, name: order.shippingName, orderId: order.id, portalUrl: notifyConfig(template).app.publicUrl };
      }

      const subject = render({ locale, vars }).Subject;
      return { template, to: order.email, locale, subject, ...(labelId !== undefined ? { labelId } : {}), vars };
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
      } else if (request.template !== "collection") {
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
