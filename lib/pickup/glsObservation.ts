// What GLS Spain says about one parcel, reduced to the fields we are allowed
// to keep, and the one decision we take from it (plan 2026-12-20-pickup-point-
// mac-reader.md, rev 2 + round-2 fixes §1–2).
//
// Source: the response of `POST api.consignee.gls-spain.es/api/v5/expeditions/find`,
// which GLS's own tracking page loads (captured with Playwright response
// observation on Santi's Mac). That response also carries the consignee's
// phones and emails and the collection QR; none of it survives `allowListGls`:
// the schema below is the whole of what is kept, nested level by nested level.
//
// The decision reads GLS's CURRENT state (`state.code`), never the order of the
// event history and never a description: Codex round 2 showed the event codes
// are overloaded (`incidence` is both "absent" and "redirected to a shop";
// `receivedOnParcel` comes before `deliveredOnParcel` on one parcel and after
// it on another). A `delivered` state is recorded as what it is, a carrier
// report, and claims nothing about who received the parcel.
import { createHash } from "node:crypto";
import { z } from "zod";

const Address = z.object({
  street: z.string().nullish(),
  locality: z.string().nullish(),
  postalCode: z.string().nullish(),
  country: z.string().nullish(),
});

const ParcelShop = z.object({
  id: z.number().int(),
  active: z.boolean().nullish(),
  type: z.string().nullish(),
  name: z.string(),
  address: Address.nullish(),
  schedules: z.array(z.string()).nullish(),
});

// Code and time only: GLS's free-text description could carry anything (a
// name, a phone) and no decision reads it (Codex code review M8).
const Event = z.object({
  code: z.string(),
  at: z.string().datetime({ offset: true }),
});

const Found = z.object({
  expeditionCode: z.number().int(),
  state: z.object({
    code: z.string(),
    steps: z.object({ current: z.number().int(), last: z.number().int() }).nullish(),
    parcelShopExpirationDate: z.string().nullish(),
  }),
  parcelShop: ParcelShop.nullish(),
  tracking: z.array(Event),
});

/** The kept copy of one GLS answer. Nothing else from the response is ever stored or sent. */
export type GlsObservation = {
  expeditionCode: number;
  stateCode: string;
  steps: { current: number; last: number } | null;
  expirationDate: string | null;
  parcelShop: {
    id: number;
    name: string;
    type: string | null;
    street: string | null;
    postalCode: string | null;
    locality: string | null;
    country: string | null;
    schedules: string[];
  } | null;
  events: { code: string; at: string }[];
};

export type AllowListResult = { ok: true; observation: GlsObservation } | { ok: false; detail: string };

/** Keep exactly the allow-listed fields of a GLS `expeditions/find` body; refuse anything that does not fit. */
export function allowListGls(body: unknown): AllowListResult {
  const found = (body as { found?: unknown } | null)?.found;
  const parsed = Found.safeParse(found);
  if (!parsed.success) {
    return { ok: false, detail: `GLS shape: ${parsed.error.issues.map((i) => i.path.join(".") || "(found)").join(", ")}` };
  }
  const f = parsed.data;
  const ps = f.parcelShop;
  return {
    ok: true,
    observation: {
      expeditionCode: f.expeditionCode,
      stateCode: f.state.code,
      steps: f.state.steps ?? null,
      expirationDate: f.state.parcelShopExpirationDate ?? null,
      parcelShop: ps
        ? {
            id: ps.id,
            name: ps.name,
            type: ps.type ?? null,
            street: ps.address?.street ?? null,
            postalCode: ps.address?.postalCode ?? null,
            locality: ps.address?.locality ?? null,
            country: ps.address?.country ?? null,
            schedules: ps.schedules ?? [],
          }
        : null,
      events: f.tracking.map((e) => ({ code: e.code, at: e.at })),
    },
  };
}

/** GLS states that mean the parcel is still travelling to the customer. */
const IN_TRANSIT = new Set(["dataReceived", "picked", "onTransit", "onDelivery"]);
/**
 * The one current state that means "waiting at a Parcel Shop": both waiting
 * fixtures carry `receivedOnParcel` as `state.code` with a shop and an expiry
 * (round-2 fix §1). `deliveredOnParcel` was only ever seen in event HISTORY,
 * so as a current state it is unknown and goes to a person (Codex code review B7).
 */
const AT_POINT = "receivedOnParcel";

export type PickupPoint = {
  shopId: number;
  name: string;
  street: string | null;
  postalCode: string | null;
  locality: string | null;
  country: string | null;
  schedules: string[];
};

export type ParcelReading =
  | { kind: "in_transit" }
  | { kind: "incidence" }
  | { kind: "at_point"; point: PickupPoint; deadline: string }
  | { kind: "carrier_reported_delivered" }
  | { kind: "unknown"; reason: string };

/** A real calendar date in YYYY-MM-DD (2026-02-31 is refused, not cast later). */
function isCalendarDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** The one decision taken from a GLS answer, from its current state only. */
export function readGls(o: GlsObservation): ParcelReading {
  if (IN_TRANSIT.has(o.stateCode)) return { kind: "in_transit" };
  if (o.stateCode === "incidence") return { kind: "incidence" };
  if (o.stateCode === "delivered") return { kind: "carrier_reported_delivered" };
  if (o.stateCode === AT_POINT) {
    if (!o.parcelShop) return { kind: "unknown", reason: `${o.stateCode} without a parcelShop` };
    if (!o.expirationDate || !isCalendarDate(o.expirationDate)) {
      return { kind: "unknown", reason: `${o.stateCode} without a parcelShopExpirationDate` };
    }
    const s = o.parcelShop;
    return {
      kind: "at_point",
      point: {
        shopId: s.id,
        name: s.name,
        street: s.street,
        postalCode: s.postalCode,
        locality: s.locality,
        country: s.country,
        schedules: s.schedules,
      },
      deadline: o.expirationDate,
    };
  }
  return { kind: "unknown", reason: `GLS state ${o.stateCode} is not mapped` };
}

/** The newest event time GLS reports, or null when it reports none. Used to order observations, never to decide. */
export function newestEventAt(o: GlsObservation): string | null {
  let best: number | null = null;
  let out: string | null = null;
  for (const e of o.events) {
    const t = Date.parse(e.at);
    if (best === null || t > best) {
      best = t;
      out = new Date(t).toISOString();
    }
  }
  return out;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value as object).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((value as any)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** A stable hash of anything an email could depend on. Any change moves the parcel's evidence version. */
export function evidenceHash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

/** The kept copy back in GLS's own field names, for the reader to send: the server allow-lists it again. */
export function toFoundShape(o: GlsObservation): unknown {
  return {
    expeditionCode: o.expeditionCode,
    state: { code: o.stateCode, steps: o.steps, parcelShopExpirationDate: o.expirationDate },
    parcelShop: o.parcelShop
      ? {
          id: o.parcelShop.id,
          name: o.parcelShop.name,
          type: o.parcelShop.type,
          address: {
            street: o.parcelShop.street,
            postalCode: o.parcelShop.postalCode,
            locality: o.parcelShop.locality,
            country: o.parcelShop.country,
          },
          schedules: o.parcelShop.schedules,
        }
      : null,
    tracking: o.events,
  };
}
