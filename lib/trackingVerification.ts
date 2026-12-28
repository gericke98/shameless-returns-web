// Does the carrier know this exact tracking number? Pure verdicts over what
// each carrier answers, so the rules are pinned by tests against real
// responses (captured 2026-11-24, see tests/trackingVerification.test.ts).
//
// Why: Amphora pins `carrier_number` WRITE-ONCE at approve, and the warehouse
// matches parcels by it. #311595 and #313127 sent their order number and
// Amphora pinned it. A number reaches Amphora only once it is verified
// (docs/superpowers/plans/2026-11-24-verify-tracking-before-pin.md).
//
// A verdict can only CONFIRM a number:
//  - "verified":   the carrier answered about THIS number, and it exists;
//  - "unknown":    the carrier answered, and says it has no such number;
//  - "unreadable": anything else (an error, a layout or shape we do not
//                  recognise). Never read as either of the above: the caller
//                  sends it to ops, it neither refuses nor approves.

import { sameTrackingNumber } from "@/lib/trackingNumber";

export type Verdict = "verified" | "unknown" | "unreadable";

/**
 * Which carriers we can ask. Named on the carrier (lib/carriers `verify`).
 * "track17": 17track's official API (v2.4), with the carrier option's proven
 * carrier key (lib/carriers `track17Key`), never auto-detection.
 */
export type Verifier = "correos" | "nacex" | "bpost" | "track17";

/** R4-7: one identity for a number — its canonical form (lib/trackingNumber). */
const same = (a: unknown, b: string) => sameTrackingNumber(a, b);

/**
 * Correos localizador (`eventos_envio_servicio_auth`). It answers for any
 * Correos parcel, including ones customers post themselves.
 *
 * ⚠️ It also matches REFERENCES: asked for `313127` it returns a different
 * parcel (`codEnvio 6330003413121560`, `numReferencia1 "313127"`). So the
 * answer counts only when `codEnvio` is the number we asked about.
 */
export function correosVerdict(payload: unknown, trackingNumber: string): Verdict {
  const first = Array.isArray(payload) ? payload[0] : null;
  if (!first || typeof first !== "object") return "unreadable";
  const record = first as Record<string, any>;
  // Every answer carries `error`; success is `{"codError":"0","desError":""}`.
  const code = record.error == null ? "0" : String(record.error.codError);
  // "3": "Sin Trazabilidad en Minerva" — Correos has no such parcel.
  if (code === "3") return "unknown";
  if (code !== "0") return "unreadable";
  if (!same(record.codEnvio, trackingNumber)) return "unknown";
  return Array.isArray(record.eventos) && record.eventos.length > 0 ? "verified" : "unreadable";
}

/**
 * NACEX `seguimientoDetalle.do`: server-rendered HTML, served as ISO-8859-1.
 * Matched on ASCII-only markers so the encoding cannot move them.
 */
export function nacexVerdict(
  html: string,
  parts: { agency: string; note: string }
): Verdict {
  const refused = /No existe ning/.test(html);
  const table = /<table[^>]*id="tabla_estado"[^>]*>([\s\S]*?)<\/table>/i.exec(html)?.[1];
  // A page that both shows a shipment and says there is none proves nothing.
  if (table && refused) return "unreadable";
  if (refused) return "unknown";
  if (!table) return "unreadable";
  const shown = /<b>\s*([^<]+?)\s*<\/b>/i.exec(table)?.[1];
  const status = /class="fuente_titulo[^"]*"[^>]*>\s*([^<]+?)\s*</i.exec(table)?.[1];
  // Layout drift lands here as "unreadable", which sends the number to ops:
  // it can cost a manual check, never a wrong pin.
  return shown === `${parts.agency}/${parts.note}` && status ? "verified" : "unreadable";
}

/** bpost public tracking JSON (`track.bpost.cloud/track/items`). */
export function bpostVerdict(payload: unknown, trackingNumber: string): Verdict {
  if (!payload || typeof payload !== "object") return "unreadable";
  const body = payload as Record<string, any>;
  if (body.error === "NO_DATA_FOUND") return "unknown";
  if (!Array.isArray(body.items)) return "unreadable";
  // `itemCode` is the shipment's own code. NOT `searchCode`: that echoes what
  // was searched for, which can be a reference belonging to another parcel
  // (Codex review: "313127" with a foreign itemCode verified).
  return body.items.some((i: any) => same(i?.itemCode, trackingNumber)) ? "verified" : "unreadable";
}

/**
 * 17track v2.4 `gettrackinfo` (17track plan R3-1, decided by Santi: existence
 * at the carrier, the same bar Correos/NACEX/bpost pin on). Pure, over ONE
 * accepted item, already correlated by number AND our carrier key
 * (`track17Item`):
 *  - "verified":   `latest_status.status` present and not `NotFound`, and at
 *                  least one event with a parseable `time_iso`;
 *  - "unknown":    `NotFound` / `NotFound_InvalidCode` — 17track says the
 *                  carrier has no such number;
 *  - "unreadable": everything else (`NotFound_Other`, no events yet, missing
 *                  or malformed fields).
 * `register` and its `origin` are never evidence: 17track accepts any string
 * (a made-up number, an order number) — tests/track17Verdict.test.ts.
 */
export function track17Verdict(item: unknown, trackingNumber: string, key: number): Verdict {
  if (!item || typeof item !== "object") return "unreadable";
  const it = item as Record<string, any>;
  if (!same(it.number, trackingNumber) || it.carrier !== key) return "unreadable";
  const latest = it.track_info?.latest_status;
  const status = latest?.status;
  if (typeof status !== "string" || status === "") return "unreadable";
  if (status === "NotFound") return latest?.sub_status === "NotFound_InvalidCode" ? "unknown" : "unreadable";
  const providers = it.track_info?.tracking?.providers;
  if (!Array.isArray(providers)) return "unreadable";
  const dated = providers.some(
    (p: any) =>
      Array.isArray(p?.events) &&
      p.events.some((e: any) => typeof e?.time_iso === "string" && !Number.isNaN(Date.parse(e.time_iso)))
  );
  return dated ? "verified" : "unreadable";
}

/**
 * The ONE accepted item of a 17track answer that is about this number at
 * this carrier key — matched on both, never on position. Null when 17track
 * did not accept it (rejected, absent, or a body we do not recognise).
 */
export function track17Item(payload: unknown, trackingNumber: string, key: number): Record<string, any> | null {
  const accepted = (payload as any)?.data?.accepted;
  if ((payload as any)?.code !== 0 || !Array.isArray(accepted)) return null;
  const matches = accepted.filter((a: any) => same(a?.number, trackingNumber) && a?.carrier === key);
  return matches.length === 1 ? matches[0] : null;
}

/** 17track's own codes we act on (v2.4). */
export const TRACK17_ALREADY_REGISTERED = -18019901;
export const TRACK17_POSTCODE_REQUIRED = -18010019;

/**
 * What a 17track `register` answer says about this number at this key (R4-4):
 * registered (accepted, or -18019901 "already registered" — registration is
 * free to repeat), or refused with the provider's own code. `origin` is
 * ignored (never evidence).
 */
export type Track17Registration = { registered: true } | { registered: false; failure: string };

export function track17Registration(payload: unknown, trackingNumber: string, key: number): Track17Registration {
  const body = payload as any;
  if (body?.code !== 0 || !Array.isArray(body?.data?.accepted) || !Array.isArray(body?.data?.rejected)) {
    return { registered: false, failure: "malformed" };
  }
  if (track17Item(payload, trackingNumber, key)) return { registered: true };
  // A rejected item names the number (and, when 17track echoes it, the key).
  const rejected = body.data.rejected.filter(
    (r: any) => same(r?.number, trackingNumber) && (r?.carrier === undefined || r?.carrier === key)
  );
  if (rejected.length !== 1) return { registered: false, failure: "malformed" };
  const code = rejected[0]?.error?.code;
  if (code === TRACK17_ALREADY_REGISTERED) return { registered: true };
  if (code === TRACK17_POSTCODE_REQUIRED) return { registered: false, failure: "postcode-required" };
  return { registered: false, failure: typeof code === "number" ? `code:${code}` : "malformed" };
}
