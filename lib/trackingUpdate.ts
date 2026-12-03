/**
 * Which Correos phase is a milestone worth an email (F4-3 Q4: the parcel's
 * effect key it records is lib/parcels/correosTracking.ts; whether it is
 * still news is decided at dispatch, providers/parcelNotify.ts).
 *
 * The rule the whole feature turns on: Correos answers HTTP 200 with
 * `error.codError = "3"` and every field null for a parcel it cannot trace —
 * 82 of 415 live locators were in that state at one point. `parseCorreosTracking`
 * already collapses that to `sin_informacion`. Treating it as a STATE rather
 * than as ABSENCE would email the customer that we had lost their return, then
 * email again when it reappeared.
 */
import type { TrackingPhase } from "@/lib/trackingStatus";

export type TrackingKey = "accepted" | "in_transit" | "received" | "problem";

/**
 * Which notification a carrier phase deserves, if any.
 *
 * `en_transito` and `en_reparto` deliberately share one key. Otherwise a parcel
 * moving depot -> depot -> out-for-delivery emails three times, and "out for
 * delivery" is a strange thing to tell someone about a parcel travelling AWAY
 * from them.
 *
 * `prerregistrado` and `sin_informacion` have no key: neither is news.
 */
export function keyForPhase(phase: TrackingPhase): TrackingKey | null {
  switch (phase) {
    case "admitido":
      return "accepted";
    case "en_transito":
    case "en_reparto":
      return "in_transit";
    case "entregado":
      return "received";
    case "incidencia":
      return "problem";
    default:
      return null;
  }
}
