import "server-only";
import type { VerifiedOrderId } from "./identity";
import db, { writeDb } from "@/db/drizzle";
import {
  getLatestReturnLabel,
  getOrderById,
  getOrderByIdFresh,
  saveReturnLabel,
} from "@/db/queries";
import { orders } from "@/db/schema";
import { base64img } from "@/placeholder";
import { buildCorreosEmail, type ExchangeInfo } from "@/lib/emails";
import { exchangeFromProducts } from "@/lib/exchange";
import {
  UNKNOWN_TRACKING,
  parseCorreosTracking,
  carrierMovement,
  tracksWithCorreos,
  type CarrierMovement,
  type TrackingStatus,
} from "@/lib/trackingStatus";
import { extractLabelPdf } from "@/lib/correosLabel";
import { readEmailLocale, type EmailLocale } from "@/lib/i18n";
import axios from "axios";
import { eq } from "drizzle-orm";
import { preregisterDomesticReturn } from "./amphoraReturn";
import { alertOps } from "./opsAlert";
import { describeError, describeErrorWithStack } from "@/lib/describeError";
import {
  correosLabelEnv,
  correosTrackingEnv,
  postmarkEnv,
  ServiceNotConfigured,
  type CorreosLabelEnv,
  type CorreosTrackingEnv,
} from "./serviceEnv";

/**
 * Correos credentials for a tracking read, or null when this environment has
 * none — logged, because a read that cannot happen must say why. Callers map
 * null to the same "told us nothing" answer as a failed lookup.
 */
function correosCredentials(): CorreosTrackingEnv | null {
  try {
    return correosTrackingEnv();
  } catch (error) {
    if (!(error instanceof ServiceNotConfigured)) throw error;
    console.error(`[correos] tracking not read: ${error.message}`);
    return null;
  }
}

// Types
type ShippingResponse = {
  status: number;
  error?: string;
  data?: any;
};

// Constants
const CORREOS_API_URL =
  "https://preregistroenvios.correos.es/preregistroenvios";
const POSTMARK_API_URL = "https://api.postmarkapp.com/email";

// Helper functions
function parseShippingName(fullName: string) {
  const parts = fullName.split(" ");
  let name = parts.slice(0, parts.length - 2).join(" ");
  let firstSurname = parts[parts.length - 2];

  if (name === "") {
    name = parts[0];
    firstSurname = parts[1] || parts[0];
  }

  return { name, firstSurname };
}

function extractAddressNumber(address: string): number {
  return Number(address.match(/\d+/)?.[0]) || 1;
}

function escapeXml(value: string): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Correos requires CN23 customs data when a parcel crosses the EU customs
 * boundary. Our senders ship to a mainland warehouse, so this is needed only
 * when the SENDER is in the Canary Islands (35xxx / 38xxx), Ceuta (51xxx) or
 * Melilla (52xxx). Balearic Islands and the mainland are inside the EU customs
 * territory and must NOT include customs data.
 */
function requiresCustomsData(order: any): boolean {
  const zip = String(order.shippingZip ?? "").trim();
  return /^(35|38|51|52)/.test(zip);
}

/**
 * Builds the <Aduana> CN23 block injected inside <Envio>. Empty string when
 * customs data is not required. Verified against the Correos preregistro API:
 * TipoEnvio=4 (returned goods) + one <DATOSADUANA> line per product.
 */
function generateCustomsBlock(order: any): string {
  if (!requiresCustomsData(order)) return "";

  const products = Array.isArray(order.products) ? order.products : [];
  // Correos accepts up to 5 DATOSADUANA lines.
  const lines = products
    .slice(0, 5)
    .map(
      (p: any) => `
              <DATOSADUANA>
                <Cantidad>${p.quantity ?? 1}</Cantidad>
                <Descripcion>${escapeXml(String(p.title ?? "").slice(0, 100))}</Descripcion>
                <Pesoneto>500</Pesoneto>
                <Valorneto>${Math.max(1, Math.round(Number(p.price) || 0))}</Valorneto>
                <PaisOrigen>ES</PaisOrigen>
              </DATOSADUANA>`
    )
    .join("");

  return `
            <Aduana>
              <TipoEnvio>4</TipoEnvio>
              <DescAduanera>${lines}
              </DescAduanera>
            </Aduana>`;
}

/**
 * The pre-registration payload.
 *
 * `Remitente` is the customer sending the parcel back; `Destinatario` is where
 * it physically goes — Amphora, the 3PL that receives every return. That block
 * was still the previous warehouse (CORISA TEXTIL, Majadahonda 28221) long
 * after the move, so every domestic label printed sent the customer's parcel to
 * an address that no longer takes returns.
 *
 * Kept as a TS comment rather than an XML one: anything inside the template
 * literal is sent to Correos on the wire.
 *
 * Pinned by tests/correosDestination.test.ts — nothing else would notice this
 * drifting again.
 */
function generateSoapBody(order: any, name: string, firstSurname: string, labellerCode: string) {
  const number = extractAddressNumber(order.shippingAddress1);

  return `
    <soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://www.correos.es/iris6/services/preregistroetiquetas">
      <soapenv:Header/>
      <soapenv:Body>
        <PreregistroEnvio>
          <IdiomaErrores>EN</IdiomaErrores>
          <CodEtiquetador>${labellerCode}</CodEtiquetador>
          <ModDevEtiqueta>2</ModDevEtiqueta>
          <Remitente>
            <Identificacion>
              <Nombre>${name}</Nombre>
              <Apellido1>${firstSurname}</Apellido1>
            </Identificacion>
            <DatosDireccion>
              <Direccion>${order.shippingAddress1}</Direccion>
              <Numero>${number}</Numero>
              <Localidad>${order.shippingCity}</Localidad>
              <Provincia>${order.shippingProvince}</Provincia>
            </DatosDireccion>
            <CP>${order.shippingZip}</CP>
            <Telefonocontacto>${order.shippingPhone}</Telefonocontacto>
            <Email>${order.email}</Email>
          </Remitente>
          <Destinatario>
            <Identificacion>
              <Nombre>AMPHORA</Nombre>
              <Apellido1>LOGISTICS</Apellido1>
            </Identificacion>
            <DatosDireccion>
              <Direccion>Calle Pelaya 25, Poligono Industrial Rio de Janeiro</Direccion>
              <Numero>25</Numero>
              <Localidad>Algete</Localidad>
              <Provincia>Madrid</Provincia>
            </DatosDireccion>
            <CP>28110</CP>
            <Telefonocontacto>644371629</Telefonocontacto>
            <Email>hello@shamelesscollective.com</Email>
            <DatosSMS>
              <NumeroSMS>644371629</NumeroSMS>
              <Idioma>1</Idioma>
            </DatosSMS>
          </Destinatario>
          <Envio>
            <CodProducto>S0132</CodProducto>
            <TipoFranqueo>FP</TipoFranqueo>
            <ModalidadEntrega>ST</ModalidadEntrega>
            <Pesos>
              <Peso>
                <TipoPeso>R</TipoPeso>
                <Valor>100</Valor>
              </Peso>
            </Pesos>
            <Largo>30</Largo>
            <Alto>1</Alto>
            <Ancho>20</Ancho>${generateCustomsBlock(order)}
          </Envio>
        </PreregistroEnvio>
      </soapenv:Body>
    </soapenv:Envelope>`;
}

async function sendShippingLabel(
  order: any,
  name: string,
  firstSurname: string
): Promise<ShippingResponse> {
  let correos: CorreosLabelEnv;
  try {
    correos = correosLabelEnv();
  } catch (error) {
    // Nothing was sent to Correos: refuse before building the envelope.
    if (error instanceof ServiceNotConfigured) return { status: 502, error: error.message };
    throw error;
  }
  const { username, password } = correos;
  const soapBody = generateSoapBody(order, name, firstSurname, correos.labellerCode);

  try {
    const response = await axios.post(CORREOS_API_URL, soapBody, {
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        SOAPAction: "PreRegistro",
      },
      auth: { username, password },
    });

    // Correos returns HTTP 200 even for business errors: a rejected shipment
    // has <Resultado>1</Resultado> with a <BultoError>/<DescError> and no
    // <CodEnvio>. Detect that here so callers don't mistake it for success.
    const body = String(response.data);
    const resultado = body.match(/<Resultado>(.*?)<\/Resultado>/)?.[1];
    const hasTracking = /<CodEnvio>(.*?)<\/CodEnvio>/.test(body);

    if (resultado !== "0" || !hasTracking) {
      const descError =
        body.match(/<DescError>([\s\S]*?)<\/DescError>/)?.[1]?.trim() ??
        "Unknown Correos error";
      const errorCode = body.match(/<Error>([\s\S]*?)<\/Error>/)?.[1]?.trim();
      console.error(
        `Correos rejected shipment (Resultado=${resultado}, Error=${errorCode}): ${descError}`
      );
      return { status: 501, error: descError };
    }

    return { status: 200, data: response.data };
  } catch (error) {
    console.error("Shipping label error:", describeErrorWithStack(error));
    return { status: 501, error: "Failed to create shipping label" };
  }
}

/**
 * Takes the PDF itself rather than the SOAP envelope it arrived in, so a
 * re-send from `return_labels` and a first send from Correos are the same code.
 */
async function sendEmail(
  base64Pdf: string,
  recipientEmail: string,
  name: string,
  locale: EmailLocale,
  exchange: ExchangeInfo | null
): Promise<ShippingResponse> {
  let postmarkToken: string;
  try {
    postmarkToken = postmarkEnv().serverToken;
  } catch (error) {
    // Refused, not sent: the caller's alert carries this message.
    if (error instanceof ServiceNotConfigured) return { status: 500, error: error.message };
    throw error;
  }

  try {
    const emailTemplate = buildCorreosEmail(name, locale, exchange);
    const emailData = {
      ...emailTemplate,
      To: recipientEmail,
      MessageStream: "outbound",
      Attachments: [
        {
          Name: "Return_label.pdf",
          Content: base64Pdf,
          ContentType: "application/pdf",
        },
        {
          Name: "mail.jpg",
          Content: base64img,
          ContentType: "image/jpeg",
          ContentID: "embedded-image",
        },
      ],
    };

    const result = await axios.post(POSTMARK_API_URL, emailData, {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Postmark-Server-Token": postmarkToken,
      },
    });
    return { status: result.status };
  } catch (error: any) {
    // Carry Postmark's own words up to the alert. "Failed to send email" is
    // what three days of this outage looked like from the outside; the reason
    // it actually refused is the whole diagnosis.
    const detail = describeError(error);
    console.error("Email error:", detail);
    return { status: 500, error: `Postmark refused the message: ${detail}` };
  }
}

/**
 * NOT session-gated, deliberately.
 *
 * Reached from two callers: `returnFunction` (a customer with a portal session)
 * and the Stripe webhook (`app/api/webhooks/stripe/route.ts`), which is an
 * inbound request from Stripe with NO cookies, authenticated by signature
 * verification instead.
 *
 * Adding a portal-session check here would break every PAID return: the payment
 * would succeed and the return would never be created. The gate belongs on the
 * customer entry points — see docs/superpowers/specs/2026-07-27-portal-session-design.md
 */
export async function createShippingLabel(id: VerifiedOrderId): Promise<number> {
  const order = await getOrderById(id);
  if (!order) return 404;

  // Idempotency, the same guard `updateFinalOrder` applies to the Shopify
  // return — and for the same reason, one step later.
  //
  // Order #311148 resubmitted five times on 2026-08-10, three seconds apart,
  // and got five "Tu devolución se ha creado correctamente" emails in eleven
  // seconds, each with its own Return_label.pdf. Nothing here checked, so that
  // is five pre-registered parcels and five charges for one box, of which our
  // database kept only the last — the other four are live at Correos and
  // invisible to us.
  //
  // A stored locator means this parcel already has a label. Report success: the
  // outcome the caller wants is already true, and /success shows the customer
  // the tracking we hold. Deliberately no second email — they were sent one
  // when the label was registered, and the duplicate is the complaint.
  if (order.locator) {
    console.warn(
      `Order ${id}: Correos label ${order.locator} already registered for this parcel — skipping creation (duplicate submit or webhook redelivery).`
    );
    return 200;
  }

  const { name, firstSurname } = parseShippingName(order.shippingName);
  const shippingResponse = await sendShippingLabel(order, name, firstSurname);
  if (shippingResponse.status !== 200) {
    console.error(
      `Shipping label failed for order ${id} (${order.shippingZip} ${order.shippingProvince}): ${shippingResponse.error}`
    );
    return shippingResponse.status;
  }
  // Extraigo el tracking number
  const trackingMatch = shippingResponse.data.match(
    /<CodEnvio>(.*?)<\/CodEnvio>/
  );
  const trackingNumber = trackingMatch ? trackingMatch[1] : null;

  if (!trackingNumber) {
    console.error(`Failed to extract tracking number for order ${id}`);
    return 500;
  }
  // The label is REGISTERED at Correos from here on. Both callers revert the
  // database whenever this returns anything but 200, and that revert cannot
  // un-register a label — it only hides a live return from the dashboard
  // (getReturns filters on `confirmed`) and leaves the customer with nothing.
  // So every failure below is logged for follow-up and swallowed: the return
  // exists, which is what the status code reports.
  try {
    await writeDb(id)
      .update(orders)
      .set({ locator: trackingNumber })
      .where(eq(orders.id, id));

    // File the PDF BEFORE emailing it. Correos hands the label over exactly
    // once and we cannot ask for it again, so if the email fails we still want
    // the means to re-send without registering a second parcel.
    const labelPdf = extractLabelPdf(shippingResponse.data);
    if (labelPdf) {
      await saveReturnLabel(id, trackingNumber, labelPdf);
    }

    // Language the customer chose in the portal, persisted on the order when the
    // return was created (see actions/return.ts). `readEmailLocale` falls back to "es".
    const emailResponse = labelPdf
      ? await sendEmail(
          labelPdf,
          order.email,
          name,
          readEmailLocale(order.locale),
          exchangeFromProducts((order as any).products)
        )
      : {
          status: 500,
          error:
            "Correos returned no <Fichero>, so there is no label PDF to attach — the parcel IS registered",
        };
    if (emailResponse.status !== 200) {
      console.error(
        `Correos label ${trackingNumber} registered for order ${id} but the confirmation email failed (status ${emailResponse.status}). Customer needs the label sending manually.`
      );

      // Swallowing this is correct — the parcel is registered and reporting
      // failure would revert a live return. Swallowing it QUIETLY is what let
      // six customers go three days with a return they had never been told
      // about. The log line above expires in about an hour; this does not.
      await alertOps(
        `[returns] LABEL BUT NO EMAIL — ${order.orderNumber}`,
        [
          `A Correos label is registered and the customer has not been told.`,
          ``,
          `Order:     ${order.orderNumber} (id ${id})`,
          `Customer:  ${order.email}`,
          `Tracking:  ${trackingNumber}`,
          ``,
          `Failure:   ${emailResponse.error ?? `email status ${emailResponse.status}`}`,
          ``,
          `The return itself is fine — Shopify, the label and the warehouse`,
          `pre-registration all exist. The customer is simply holding a parcel`,
          `they cannot send. We do not store the label PDF, so it cannot be`,
          `re-sent from the dashboard: re-register the label or fetch the PDF`,
          `from Correos for this tracking number, then email it.`,
        ].join("\n")
      );
    }

    // Tell the warehouse a parcel is coming. Amphora receives every box, but
    // for a Spanish return it only ever found out on arrival — so nothing was
    // expected and nothing could be reconciled. Registered as EXTERNAL: they
    // record the return and our Correos tracking, and ship nothing themselves.
    //
    // Last, and best-effort: the label exists and the customer has been
    // emailed, so a warehouse-side failure must not touch either.
    await preregisterDomesticReturn(order as any, trackingNumber);
  } catch (error: any) {
    console.error(
      `Correos label ${trackingNumber} IS REGISTERED for order ${id} but post-registration steps failed — tracking and/or the customer email may be missing. Needs manual follow-up. Error:`,
      describeError(error)
    );
  }

  return 200;
}

/**
 * Send a customer their existing return label again — no new parcel.
 *
 * The point of storing the PDF. Before this, "re-send the label" meant
 * registering a SECOND Correos parcel: a real shipment that can never be
 * cancelled, a second charge, and — because an Amphora EXTERNAL return pins its
 * `carrier_number` at approval and refuses a new one — a warehouse permanently
 * expecting a tracking number the customer no longer holds.
 *
 * Deliberately NOT gated on `orders.locator`: the whole point is to reach
 * someone who already has a registered parcel. It is safe to run twice — the
 * worst case is a duplicate email about a parcel that does exist, which is the
 * cheap direction.
 *
 * Returns 409 when we hold no PDF (anything registered before 2026-08-17, or a
 * response that carried no `<Fichero>`). That is the case where a new
 * registration really is the only option, and it should be a deliberate choice.
 */
export async function resendReturnLabel(id: VerifiedOrderId): Promise<number> {
  const order = await getOrderByIdFresh(id);
  if (!order) return 404;

  const label = await getLatestReturnLabel(id);
  if (!label) {
    console.error(
      `No stored label PDF for order ${id} — it predates label storage, or Correos sent no <Fichero>. Re-sending requires registering a new parcel.`
    );
    return 409;
  }

  const { name } = parseShippingName(order.shippingName);
  const response = await sendEmail(
    label.pdfBase64,
    order.email,
    name,
    readEmailLocale(order.locale),
    exchangeFromProducts((order as any).products)
  );

  if (response.status !== 200) {
    console.error(
      `Re-send failed for order ${id} (label ${label.trackingNumber}): ${response.error ?? response.status}`
    );
    return response.status;
  }

  console.log(
    `[labels] re-sent stored label ${label.trackingNumber} for order ${id} to ${order.email}`
  );
  return 200;
}

/**
 * Ask Correos for the latest event on a parcel.
 *
 * Returns a {label, phase} pair, never a bare string, and never a status it
 * did not receive. The previous version answered "Prerregistrado" whenever
 * `resumen_ultimo` was empty — which is also what Correos returns for a parcel
 * it has no record of, so 82 of 415 live locators (all long-since delivered,
 * aged out of Correos's traceability) were reported to ops as sitting
 * undeposited. Parsing lives in lib/trackingStatus.ts so those cases are
 * pinned by tests against real payloads.
 */
export async function obtainLastStatus(
  trackingNumber: string | null
): Promise<TrackingStatus> {
  if (!trackingNumber) return UNKNOWN_TRACKING;
  const credentials = correosCredentials();
  if (!credentials) return UNKNOWN_TRACKING;
  const { username, password } = credentials;

  const authToken = Buffer.from(`${username}:${password}`).toString("base64");
  const url = `https://localizador.correos.es/canonico/eventos_envio_servicio_auth/${encodeURIComponent(
    trackingNumber
  )}?codIdioma=ES&indUltEvento=S`;

  try {
    const response = await axios.get(url, {
      headers: {
        Authorization: `Basic ${authToken}`,
        "Content-Type": "application/json",
      },
      // Axios has NO default timeout. The hourly tracking sweep calls this
      // sequentially inside a 300-second function, so one socket the
      // localizador never closes stalls every parcel behind it and the run
      // dies mid-list. A timeout reads as "unknown", which is already the
      // honest answer for a lookup that told us nothing.
      timeout: 10_000,
    });
    return parseCorreosTracking(response.data);
  } catch (error) {
    // A network failure is not evidence about the parcel. Report "unknown"
    // rather than any status that implies we learned something.
    console.error(`Error fetching tracking data for ${trackingNumber}:`, describeErrorWithStack(error));
    return UNKNOWN_TRACKING;
  }
}

/**
 * Ask Correos whether this parcel has moved.
 *
 * ONLY Correos, and only when the parcel actually travels with Correos.
 * `orders.locator` is overloaded: for a Spanish return it holds a Correos
 * CodEnvio, but for an international one `actions/amphoraReturn.ts` writes
 * Amphora's `carrier_number` there — a UPS/DHL/GLS reference. Handing that to
 * the localizador returns an error block, which reads as "unreadable", which
 * `cancelEligibility` turns into `carrier-unreadable` and shows the customer
 * "try again in a few minutes" — a retry that can never succeed. That killed
 * cancellation for the whole non-Spain lane.
 *
 * So a non-Correos parcel answers "not-moved" with no network call. That is
 * not a claim that it is sitting still: movement for those returns is carried
 * by the Amphora `returnStatus` gate in `cancelEligibility` (TRAVELLING,
 * RECEIVED, … all block), which is the only signal we actually have for them.
 *
 * `carrier` is matched by NAME via `tracksWithCorreos`, not by presence:
 * Amphora subcontracts Correos for some destinations and sets `carrier` to
 * "correos" with a real Correos code, and those must still be queried.
 *
 * A null locator is "not-moved", not "unreadable": an international return
 * Amphora has not assigned a carrier to has no tracking number and certainly
 * has no parcel in transit. A domestic return with no locator never got a
 * label at all.
 *
 * Any transport failure on a parcel we CAN ask about is "unreadable", which
 * blocks cancellation.
 */
export async function readCarrierMovement(
  locator: string | null | undefined,
  carrier?: string | null
): Promise<CarrierMovement> {
  if (!locator) return "not-moved";
  if (!tracksWithCorreos(carrier)) return "not-moved";

  const credentials = correosCredentials();
  if (!credentials) return "unreadable";
  const { username, password } = credentials;

  const authToken = Buffer.from(`${username}:${password}`).toString("base64");
  const url = `https://localizador.correos.es/canonico/eventos_envio_servicio_auth/${encodeURIComponent(
    locator
  )}?codIdioma=ES&indUltEvento=S`;

  try {
    const response = await axios.get(url, {
      headers: {
        Authorization: `Basic ${authToken}`,
        "Content-Type": "application/json",
      },
    });
    return carrierMovement(response.data);
  } catch (error) {
    console.error(`Could not read movement for ${locator}:`, describeErrorWithStack(error));
    return "unreadable";
  }
}
