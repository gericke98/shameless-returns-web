import "server-only";
// The `correos_label` effect (F4 plan rev 3 §A step 2, R3; F4-1 B1, T4): one
// Correos PreRegistro for a CORREOS shipment.
//
// No reconcile and no re-booking: a Correos pre-registration cannot be
// cancelled (memory: correos-labels-cannot-be-cancelled) and the service has
// no correlation key, so a lost answer becomes `unknown` for a human.
import axios from "axios";
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import type { Booking } from "@/lib/lifecycle/agreementCheck";
import { correosTrackingUrl, extractLabelPdf } from "@/lib/correosLabel";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import { opsAlertStatement } from "@/lib/server/opsAlertOutbox";
import { ServiceNotConfigured } from "@/lib/server/serviceEnv";
import { labelOnFile } from "../preconditions";
import { CORREOS_API_URL, generateSoapBody } from "@/lib/server/shipping";
import { providerConfig } from "./config";
import { classifyTransportError, describeBody, PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

/** The frozen request: the SOAP envelope exactly as sent, and whose it is. */
export type CorreosLabelRequest = { orderId: string; body: string };

export type CorreosLabelEvidence = { resultado: 0; codEnvio: string; fichero: boolean };

/**
 * What a PreRegistro answer means. Correos answers HTTP 200 for business
 * errors too, so the body decides: `<Resultado>0</Resultado>` with a
 * `<CodEnvio>` is a registered parcel; any other Resultado registered nothing.
 */
export function classifyPreRegistro(status: number, data: unknown): DispatchOutcome {
  if (status >= 500) return { kind: "ambiguous", reason: `Correos ${status}`, evidence: { body: describeBody(data) } };
  if (status >= 400) return { kind: "rejected", reason: `Correos ${status}: ${describeBody(data)}`, evidence: { status } };
  const body = typeof data === "string" ? data : "";
  const resultado = body.match(/<Resultado>(.*?)<\/Resultado>/)?.[1];
  if (resultado === undefined) {
    return { kind: "ambiguous", reason: `Correos ${status}: no <Resultado> in the answer`, evidence: { body: describeBody(data) } };
  }
  if (resultado !== "0") {
    const descError = body.match(/<DescError>([\s\S]*?)<\/DescError>/)?.[1]?.trim() ?? "Unknown Correos error";
    const errorCode = body.match(/<Error>([\s\S]*?)<\/Error>/)?.[1]?.trim() ?? null;
    return { kind: "rejected", reason: descError, evidence: { resultado, error: errorCode } };
  }
  const codEnvio = body.match(/<CodEnvio>(.*?)<\/CodEnvio>/)?.[1];
  if (!codEnvio) return { kind: "ambiguous", reason: "Correos Resultado 0 with no <CodEnvio>", evidence: { body: describeBody(data) } };
  const pdfBase64 = extractLabelPdf(body);
  const evidence: CorreosLabelEvidence = { resultado: 0, codEnvio, fichero: pdfBase64 !== null };
  return { kind: "confirmed", externalId: codEnvio, evidence, payload: { pdfBase64 } };
}

export function correosLabelEffect(scope: LifecycleScope, shipmentId: string): ProviderEffect<CorreosLabelRequest> {
  const { submissionId, orderId } = scope;
  return {
    async prepare() {
      const { labellerCode } = providerConfig("correos_label"); // D3: refuses before anything is claimed
      // R1-7: the envelope is built from the booking checked and frozen with
      // the Shopify return (T9.5) — never a fresh read of the order, so an
      // address edited since cannot change a booking in flight.
      const [shipment] = rowsOf(
        await readQuery(sql`
          SELECT sh.booking FROM return_shipments sh
           WHERE sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`)
      );
      const booking = shipment?.booking as Booking | null | undefined;
      if (!booking) throw new FatalError(`shipment ${shipmentId} has no checked booking: its Shopify return is not confirmed`);
      return { orderId, body: generateSoapBody(booking.sender, booking.parcel, labellerCode) };
    },

    async dispatch(request) {
      let credentials;
      try {
        credentials = providerConfig("correos_label");
      } catch (error) {
        if (error instanceof ServiceNotConfigured) return { kind: "not-sent", reason: error.message };
        throw error;
      }
      let response;
      try {
        response = await axios.post(CORREOS_API_URL, request.body, {
          headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: "PreRegistro" },
          auth: { username: credentials.username, password: credentials.password },
          timeout: PROVIDER_TIMEOUT_MS,
          responseType: "text",
          validateStatus: () => true,
        });
      } catch (error) {
        return classifyTransportError(error);
      }
      return classifyPreRegistro(response.status, response.data);
    },

    onConfirmed(outcome, guard) {
      const codEnvio = String(outcome.externalId);
      const pdfBase64 = (outcome.payload as { pdfBase64?: string | null } | undefined)?.pdfBase64 ?? null;
      const shipment = sql`sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`;
      return [
        // The label belongs to the shipment. Correos hands the PDF over once:
        // without a <Fichero> there is nothing to file (and notify:label refuses).
        ...(pdfBase64
          ? [
              sql`
                INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, registration_id, created_at)
                SELECT sh.order_id, ${codEnvio}, ${pdfBase64}, sh.id, sh.registration_id, now()
                  FROM return_shipments sh
                 WHERE ${shipment} AND ${guard}
                   AND NOT EXISTS (SELECT 1 FROM return_labels l
                                    WHERE l.shipment_id = sh.id AND l.tracking_number = ${codEnvio})`,
            ]
          : []),
        // Correos owns a CORREOS parcel's carrier data (plan §D) — the
        // registration's; a new label is a new parcel, never an edit (R3-8).
        sql`
          UPDATE parcel_registrations r
             SET locator = ${codEnvio}, carrier = 'CORREOS', carrier_url = ${correosTrackingUrl(codEnvio)}
            FROM return_shipments sh
           WHERE r.id = sh.registration_id AND r.order_id = sh.order_id AND r.locator IS NULL
             AND ${shipment} AND ${guard}`,
        // B10, T9.4: a registered parcel with no label on file stops the run
        // before the label email; ops hears it with the confirmation itself
        // (dispatch or an operator's adoption), not from a later step.
        opsAlertStatement(
          {
            dedupeKey: `label-missing:${shipmentId}`,
            subject: `RETURN LABEL MISSING — order ${orderId}`,
            body: [
              `Correos registered the parcel (${codEnvio}) but returned no label PDF, so the customer`,
              `has not been emailed a label and the return lifecycle has stopped before that email.`,
              ``,
              `Order:       ${orderId}`,
              `Submission:  ${submissionId}`,
              `Shipment:    ${shipmentId}`,
              ``,
              `Download the label for ${codEnvio} from Correos and store it (return_labels, this`,
              `shipment): lifecycle recovery resumes the run. Do NOT register the parcel again.`,
            ].join("\n"),
          },
          // THIS submission's shipment exists and has no label on file (never
          // "no such labelled shipment", which another shipment would satisfy).
          sql`${guard} AND EXISTS (SELECT 1 FROM return_shipments sh WHERE ${shipment} AND NOT ${labelOnFile(sql`sh`)})`
        ),
      ];
    },
  };
}
