// Pure — the carriers a customer may pick when shipping a return themselves.
import type { Verifier } from "@/lib/trackingVerification";
import { acceptTrackingNumber, canonicalTrackingNumber } from "@/lib/trackingNumber";
//
// A fixed list rather than free text, for two reasons: it gives us a real
// tracking URL to store, and it gives `tracksWithCorreos` a value it can reason
// about. "corros" in the warehouse's records helps nobody.

/**
 * Where a carrier's tracking link comes from. Amphora's approve requires a
 * `carrier_url`, and it is pinned write-once with the tracking number, so
 * every carrier must have a real answer:
 *  - "built": we build it from the tracking number. `build` returns null when
 *    the number cannot be one of this carrier's (NACEX numbers are
 *    agency/delivery-note pairs, and the link needs both halves);
 *  - "customer": we cannot, so the customer must give it ("Other").
 * "Other" used to build `""`, a required field left empty, and the approvals
 * for #312783 / #312737 (2026-11-23) and #311595 failed.
 *
 * Every built link below was opened in a browser on 2026-11-24, with a real
 * parcel where one existed (Correos, DHL, CTT, NACEX, Royal Mail, bpost) and a
 * made-up number otherwise, and it lands on that number's tracking. Links that
 * did not (the old CTT, GLS and An Post ones 404'd or dropped the number; DHL
 * lost it on the way to DHL Paket) were replaced; MRW only offers tracking to
 * account holders, so the customer gives its link.
 */
export type CarrierLink =
  | { readonly kind: "built"; readonly build: (trackingNumber: string) => string | null }
  | { readonly kind: "customer" };

export type CarrierOption = {
  /**
   * The portal option's identity (17track R4-1): what the customer picked,
   * stored on the attempt as `carrier_option`. Separate from `code` because
   * one Amphora carrier can have several options whose 17track key differs by
   * service ("DHL Parcel (Spain)" and "DHL" are both Amphora's DHL).
   */
  readonly id: string;
  /** Stored as the attempt's `carrier` and sent to Amphora as carrier_data.carrier. UNCHANGED by `id`. */
  readonly code: string;
  readonly label: string;
  readonly link: CarrierLink;
  /** A number in this carrier's format, shown as the input's placeholder. */
  readonly example?: string;
  /**
   * How we can ask the carrier whether a number is real (lib/carrierLookup).
   * Absent: it cannot be read from a server (bot protection, captcha, or an
   * API that needs an account), so ops confirms the number instead.
   */
  readonly verify?: Verifier;
  /**
   * `verify: "track17"`: the carrier key in 17track's official carrier list,
   * PROVEN against the live API with a real parcel of this service (fixtures
   * in tests/fixtures/track17). Never auto-detected.
   */
  readonly track17Key?: number;
  /** 17track refuses to register this key without `destination_postal_code` (-18010019): we send the warehouse's. */
  readonly track17Postcode?: true;
};

const built = (build: (trackingNumber: string) => string | null): CarrierLink => ({
  kind: "built",
  build,
});

const q = encodeURIComponent;

/**
 * A NACEX reference is the origin agency (4 digits) and the delivery note,
 * written "7280/13972666". Both halves are needed for its tracking page, so a
 * number that does not split into them cannot be a NACEX one we can link.
 *
 * The separator marks where the agency ends, so "72/13972666" is refused
 * rather than re-read as 7213/972666. The locator keeps it (17track R4-9):
 * NACEX's own form is what is stored, verified and pinned at Amphora.
 */
export function nacexParts(n: string): { agency: string; note: string } | null {
  const m = /^(\d{4})\s*[/-]\s*(\d{5,10})$/.exec(n.trim());
  return m ? { agency: m[1], note: m[2] } : null;
}

export const CARRIERS: readonly CarrierOption[] = Object.freeze([
  {
    id: "CORREOS",
    code: "CORREOS",
    label: "Correos",
    verify: "correos",
    // Picking Correos is legitimate and works: tracksWithCorreos matches this
    // code, so the dashboard shows real phases exactly as it does for a label
    // we booked ourselves.
    link: built((n) =>
      `https://www.correos.es/es/es/herramientas/localizador/envios/detalle?tracking-number=${q(n)}`),
  },
  {
    id: "SEUR",
    code: "SEUR",
    label: "SEUR",
    link: built((n) => `https://www.seur.com/livetracking/?segOnlineIdentificador=${q(n)}`),
  },
  {
    id: "NACEX",
    code: "NACEX",
    label: "NACEX",
    verify: "nacex",
    example: "7280/13972666",
    link: built((n) => {
      const parts = nacexParts(n);
      return parts
        ? `https://www.nacex.es/seguimientoDetalle.do?agencia_origen=${q(parts.agency)}&numero_albaran=${q(parts.note)}&externo=N`
        : null;
    }),
  },
  {
    id: "MRW",
    code: "MRW",
    label: "MRW",
    // MRW's tracking page is for account holders; there is no public link to
    // build, so the customer gives the one MRW sent them.
    link: { kind: "customer" },
  },
  {
    // 17track R3-6/R4-1: GLS Spain (national) is its own 17track key; the
    // Amphora code stays "GLS". 100189, proven 3 Dec 2026 on 610003228800080017
    // (delivered, 12 events) — registering it requires the destination postcode.
    id: "GLS_ES",
    code: "GLS",
    label: "GLS Spain",
    verify: "track17",
    track17Key: 100189,
    track17Postcode: true,
    link: built((n) => `https://gls-group.com/ES/es/seguimiento-envio?match=${q(n)}`),
  },
  {
    id: "GLS",
    code: "GLS",
    label: "GLS",
    link: built((n) => `https://gls-group.com/ES/es/seguimiento-envio?match=${q(n)}`),
  },
  {
    // DHL Parcel Spain is its own 17track key (100392, proven 3 Dec 2026 on
    // JJD00026866038333887001, 11 events); other DHL services (Express, Paket)
    // stay human-confirmed under "DHL". Amphora's code stays "DHL".
    id: "DHL_PARCEL_ES",
    code: "DHL",
    label: "DHL Parcel (Spain)",
    verify: "track17",
    track17Key: 100392,
    link: built((n) => `https://www.dhl.com/global-en/home/tracking.html?tracking-id=${q(n)}&submit=1`),
  },
  {
    id: "DHL",
    code: "DHL",
    label: "DHL",
    // The global page with submit=1 follows the number into DHL Paket and
    // DHL Express alike; the es-es page lost it on the way to DHL Paket.
    link: built((n) => `https://www.dhl.com/global-en/home/tracking.html?tracking-id=${q(n)}&submit=1`),
  },
  {
    id: "UPS",
    code: "UPS",
    label: "UPS",
    // 100002, proven 3 Dec 2026 on 1Z3EF3226828092006 (delivered, 15 events).
    verify: "track17",
    track17Key: 100002,
    link: built((n) => `https://www.ups.com/track?tracknum=${q(n)}`),
  },
  {
    id: "FEDEX",
    code: "FEDEX",
    label: "FedEx",
    link: built((n) => `https://www.fedex.com/fedextrack/?trknbr=${q(n)}`),
  },
  {
    id: "CTT",
    code: "CTT",
    label: "CTT",
    // Opens with the number filled in; CTT itself asks for a captcha before
    // showing results.
    link: built((n) => `https://appserver2.ctt.pt/feapl_2/app/open/objectSearch/objectSearch.jspx?objects=${q(n)}`),
  },
  {
    id: "ROYALMAIL",
    code: "ROYALMAIL",
    label: "Royal Mail",
    link: built((n) => `https://www.royalmail.com/track-your-item#/tracking-results/${q(n)}`),
  },
  {
    id: "BPOST",
    code: "BPOST",
    label: "bpost",
    verify: "bpost",
    link: built((n) => `https://track.bpost.cloud/btr/web/#/search?itemCode=${q(n)}&lang=en`),
  },
  {
    id: "ANPOST",
    code: "ANPOST",
    label: "An Post",
    link: built((n) => `https://www.anpost.com/Post-Parcels/Track/History?item=${q(n)}`),
  },
  {
    id: "OTHER",
    code: "OTHER",
    label: "Other",
    // No link we can build, so the customer gives it (TrackingCapture
    // requires it; submitReturnTracking validates it). The dashboard still
    // reads `sin_informacion` for this carrier — never invent a status.
    link: { kind: "customer" },
  },
]);

/** The portal option the customer picked, by its id (17track R4-1). */
export function carrierById(id: string): CarrierOption | null {
  return CARRIERS.find((c) => c.id === id) ?? null;
}

/**
 * Whether a "tracking number" is really the customer's own order reference.
 * Customers type the number they have to hand: #311595 (Oct) and #313127
 * (Nov) sent their order number. Compared on letters and digits only
 * (lib/trackingNumber `canonicalTrackingNumber`), so "#313127", "313127" and
 * " 313-127" all match: punctuation and spacing do not make it a different
 * number. Compared against explicit data (the order's own stored references),
 * never against words a customer might type around it.
 *
 * INPUT VALIDATION, not the pin's guard (17track plan R4-11). It was a
 * stopgap (Santi, 2026-11-24) while Amphora pinned whatever was typed; its
 * root fix now exists: no number reaches Amphora's write-once carrier_number
 * unless the carrier verified it (lib/trackingVerification: Correos, NACEX,
 * bpost, 17track) or ops confirmed it (lib/selfTracking). What this check
 * still gives is the customer an immediate, specific message ("that is your
 * order number") instead of a number left waiting for a verification that
 * will never come.
 */
export function isOrderReference(
  trackingNumber: string,
  order: { orderNumber?: string | null; id?: string | null }
): boolean {
  const typed = canonicalTrackingNumber(trackingNumber);
  if (typed === "") return false;
  return [order.orderNumber, order.id].some((ref) => !!ref && canonicalTrackingNumber(ref) === typed);
}

/**
 * Bounded because Amphora pins the value WRITE-ONCE: an unbounded string on an
 * uncorrectable field is not a minor concern. The longest real reference is
 * ~35 characters (UPS 18, DHL 20, Correos 23).
 */
export const MAX_TRACKING_NUMBER_LENGTH = 64;

export type TrackingNumberProblem = "empty-tracking" | "too-long" | "invalid-tracking" | "wrong-format" | "order-number";

export type TrackingNumberCheck =
  | {
      ok: true;
      /** The LOCATOR (lib/trackingNumber `acceptTrackingNumber`, R4-9): stored, linked and pinned; its canonical key is the claim. */
      number: string;
      /** The link we build for this carrier, or null where the customer gives it. */
      link: string | null;
    }
  | { ok: false; reason: TrackingNumberProblem };

/**
 * Everything we can know about a tracking number before it is pinned, in one
 * place: the portal runs it as the customer types, and submitReturnTracking
 * runs it again before the write-once claim, so the two cannot disagree about
 * what is refused or why.
 */
export function checkTrackingNumber(
  carrier: CarrierOption,
  raw: unknown,
  order: { orderNumber?: string | null; id?: string | null }
): TrackingNumberCheck {
  // A server action receives whatever the caller sent: never coerce an object
  // or an array into a number that gets pinned.
  if (typeof raw !== "string") return { ok: false, reason: "empty-tracking" };
  const typed = raw.trim();
  if (typed === "") return { ok: false, reason: "empty-tracking" };
  if (typed.length > MAX_TRACKING_NUMBER_LENGTH) return { ok: false, reason: "too-long" };
  // The order's own reference first: "#311595" is the more useful answer
  // (isOrderReference compares canonical forms, so the "#" does not hide it).
  if (isOrderReference(typed, order)) return { ok: false, reason: "order-number" };
  // R4-7/R4-9: refused when it holds a character a tracking number cannot;
  // otherwise its LOCATOR goes on (the carrier's form, separators kept —
  // what is stored, linked and pinned); identity is its canonical key.
  const number = acceptTrackingNumber(typed);
  if (number === null) return { ok: false, reason: "invalid-tracking" };
  if (carrier.link.kind === "customer") return { ok: true, number, link: null };
  // Shape and link from the locator (a separator can carry structure:
  // NACEX's agency/note).
  const link = carrier.link.build(number);
  return link === null ? { ok: false, reason: "wrong-format" } : { ok: true, number, link };
}
