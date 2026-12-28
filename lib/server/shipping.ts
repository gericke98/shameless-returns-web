import "server-only";
import type { VerifiedOrderId } from "./identity";
import { getOrderByIdFresh, latestRegistrationLabel } from "@/db/queries";
import { base64img } from "@/placeholder";
import { buildCorreosEmail, type ExchangeInfo } from "@/lib/emails";
import { exchangeFromProducts } from "@/lib/exchange";
import { WAREHOUSE_POSTCODE } from "@/lib/warehouse";
import {
  UNKNOWN_TRACKING,
  parseCorreosTracking,
  carrierMovement,
  tracksWithCorreos,
  type CarrierMovement,
  type TrackingStatus,
} from "@/lib/trackingStatus";
import type { EmailLocale } from "@/lib/i18n";
import { registrationEmailLocale } from "@/lib/emailLanguage";
import axios from "axios";
import { describeError, describeErrorWithStack } from "@/lib/describeError";
import {
  correosTrackingEnv,
  postmarkEnv,
  ServiceNotConfigured,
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
export const CORREOS_API_URL =
  "https://preregistroenvios.correos.es/preregistroenvios";
const POSTMARK_API_URL = "https://api.postmarkapp.com/email";

// Helper functions
export function parseShippingName(fullName: string) {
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

/** The customer sending the parcel back, as checked and frozen (F4-1 T9.5, `return_shipments.booking`). */
export type CorreosSender = {
  name: string;
  firstSurname: string;
  address1: string;
  city: string;
  province: string;
  zip: string;
  phone: string;
  email: string;
};

/** One line of the parcel: a `submission_lines` row at its AGREED quantity (never the order's products). */
export type CorreosParcelLine = { productsorderId: number; quantity: number; title: string; unitPrice: number };

/**
 * Correos requires CN23 customs data when a parcel crosses the EU customs
 * boundary. Our senders ship to a mainland warehouse, so this is needed only
 * when the SENDER is in the Canary Islands (35xxx / 38xxx), Ceuta (51xxx) or
 * Melilla (52xxx). Balearic Islands and the mainland are inside the EU customs
 * territory and must NOT include customs data. The one rule both the agreement
 * check and the envelope apply, to the same frozen sender.
 */
export function requiresCustomsData(sender: Pick<CorreosSender, "zip">): boolean {
  const zip = String(sender.zip ?? "").trim();
  return /^(35|38|51|52)/.test(zip);
}

/**
 * Builds the <Aduana> CN23 block injected inside <Envio>. Empty string when
 * customs data is not required. Verified against the Correos preregistro API:
 * TipoEnvio=4 (returned goods) + one <DATOSADUANA> line per parcel line.
 * Never truncates: the agreement check refused any customs parcel with more
 * than 5 lines (Correos' limit) before anything was booked.
 */
function generateCustomsBlock(sender: CorreosSender, parcel: readonly CorreosParcelLine[]): string {
  if (!requiresCustomsData(sender)) return "";

  const lines = parcel
    .map(
      (p) => `
              <DATOSADUANA>
                <Cantidad>${p.quantity}</Cantidad>
                <Descripcion>${escapeXml(String(p.title ?? "").slice(0, 100))}</Descripcion>
                <Pesoneto>500</Pesoneto>
                <Valorneto>${Math.max(1, Math.round(Number(p.unitPrice) || 0))}</Valorneto>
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
 * The pre-registration payload, built from the checked booking only (F4-1
 * T9.5/T9.6): the frozen sender and this submission's parcel lines.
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
export function generateSoapBody(sender: CorreosSender, parcel: readonly CorreosParcelLine[], labellerCode: string) {
  const number = extractAddressNumber(sender.address1);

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
              <Nombre>${sender.name}</Nombre>
              <Apellido1>${sender.firstSurname}</Apellido1>
            </Identificacion>
            <DatosDireccion>
              <Direccion>${sender.address1}</Direccion>
              <Numero>${number}</Numero>
              <Localidad>${sender.city}</Localidad>
              <Provincia>${sender.province}</Provincia>
            </DatosDireccion>
            <CP>${sender.zip}</CP>
            <Telefonocontacto>${sender.phone}</Telefonocontacto>
            <Email>${sender.email}</Email>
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
            <CP>${WAREHOUSE_POSTCODE}</CP>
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
            <Ancho>20</Ancho>${generateCustomsBlock(sender, parcel)}
          </Envio>
        </PreregistroEnvio>
      </soapenv:Body>
    </soapenv:Envelope>`;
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
 * Send a customer the stored label of one parcel REGISTRATION again — no new
 * parcel (F4-2 §4: `--registration <id>`).
 *
 * The point of storing the PDF. Before this, "re-send the label" meant
 * registering a SECOND Correos parcel: a real shipment that can never be
 * cancelled, a second charge, and — because an Amphora EXTERNAL return pins its
 * `carrier_number` at approval and refuses a new one — a warehouse permanently
 * expecting a tracking number the customer no longer holds.
 *
 * Safe to run twice — the worst case is a duplicate email about a parcel that
 * does exist. 409 when we hold no PDF for that registration (anything
 * registered before 2026-08-17, or a response that carried no `<Fichero>`):
 * then a new registration really is the only option, a deliberate choice.
 */
export async function resendReturnLabel(id: VerifiedOrderId, registrationId: string): Promise<number> {
  const order = await getOrderByIdFresh(id);
  if (!order) return 404;

  // Bound to the order: another order's registration has no label here.
  const label = await latestRegistrationLabel(id, registrationId);
  if (!label) {
    console.error(
      `No stored label PDF for registration ${registrationId} of order ${id} — it predates label storage, or Correos sent no <Fichero>. Re-sending requires registering a new parcel.`
    );
    return 409;
  }

  // D11-A (drizzle/0030): the parcel's own language, decided when it was
  // created — the label is the parcel's, and a parcel may carry several
  // submissions. Never the order's current language.
  const locale = await registrationEmailLocale(id, registrationId);
  if (!locale) {
    console.error(`Registration ${registrationId} is not order ${id}'s — nothing re-sent.`);
    return 404;
  }

  const { name } = parseShippingName(order.shippingName);
  const response = await sendEmail(
    label.pdfBase64,
    order.email,
    name,
    locale,
    exchangeFromProducts((order as any).products)
  );

  if (response.status !== 200) {
    console.error(
      `Re-send failed for order ${id}, registration ${registrationId} (label ${label.trackingNumber}): ${response.error ?? response.status}`
    );
    return response.status;
  }

  console.log(
    `[labels] re-sent stored label ${label.trackingNumber} (registration ${registrationId}) for order ${id} to ${order.email}`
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
/** The one authenticated GET of the Correos localizador (read-only). */
function correosGet(
  credentials: { username: string; password: string },
  number: string,
  opts: { lastOnly: boolean; timeoutMs?: number }
) {
  const authToken = Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64");
  const url = `https://localizador.correos.es/canonico/eventos_envio_servicio_auth/${encodeURIComponent(
    number
  )}?codIdioma=ES&indUltEvento=${opts.lastOnly ? "S" : "N"}`;
  return axios.get(url, {
    headers: { Authorization: `Basic ${authToken}`, "Content-Type": "application/json" },
    ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
  });
}

/**
 * F-R4-1: the localizador's whole answer for a number (every event), as
 * evidence for the cutover's carrier observations — never interpreted here.
 * A transport failure is an error, not an answer.
 */
export async function readCorreosEvidence(number: string): Promise<{ ok: true; payload: unknown } | { ok: false; error: string }> {
  const credentials = correosCredentials();
  if (!credentials) return { ok: false, error: "no Correos credentials (USERNAME_CORREOS / PASSWORD_CORREOS)" };
  try {
    const response = await correosGet(credentials, number, { lastOnly: false, timeoutMs: 10_000 });
    return { ok: true, payload: response.data };
  } catch (error) {
    return { ok: false, error: describeErrorWithStack(error).split("\n")[0] };
  }
}

export async function obtainLastStatus(
  trackingNumber: string | null
): Promise<TrackingStatus> {
  if (!trackingNumber) return UNKNOWN_TRACKING;
  const credentials = correosCredentials();
  if (!credentials) return UNKNOWN_TRACKING;

  try {
    // Axios has NO default timeout. The hourly tracking sweep calls this
    // sequentially inside a 300-second function, so one socket the
    // localizador never closes stalls every parcel behind it and the run
    // dies mid-list. A timeout reads as "unknown", which is already the
    // honest answer for a lookup that told us nothing.
    const response = await correosGet(credentials, trackingNumber, { lastOnly: true, timeoutMs: 10_000 });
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

  try {
    const response = await correosGet(credentials, locator, { lastOnly: true });
    return carrierMovement(response.data);
  } catch (error) {
    console.error(`Could not read movement for ${locator}:`, describeErrorWithStack(error));
    return "unreadable";
  }
}
