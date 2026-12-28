import "server-only";
// Correos tracking on PARCELS (F4-3 §7, rev 3 Q4; T7b): the daily
// tracking-sync reads Correos for every live registration that travels with
// Correos and records the milestone it reached as the SAME registration-owned
// effect key the Amphora refresh inserts (`milestone:collection | in_transit |
// received`, `incident:<fact_version>`), so one parcel gets one email per
// milestone whichever source saw it first: UNIQUE (registration_id,
// command_key). Backwards news (Correos flapping) is suppressed where every
// parcel email is — at dispatch, by the claim (providers/parcelNotify.ts).
//
// `orders.locator / last_tracking_key / last_tracking_locator` are no longer
// read or written: the parcel holds its locator, its effects hold what was
// said.
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import { effectNotSuperseded } from "@/lib/lifecycle/effectStates";
import { milestoneKey } from "@/lib/registrationFacts";
import { collectionClaimable } from "./collectionFact";
import type { VerifiedOrderId } from "@/lib/server/identity";
import type { TrackingKey } from "@/lib/trackingUpdate";
import { tracksWithCorreos } from "@/lib/trackingStatus";
import { MEMBERSHIP_CHANGED, registrationLocks, registrationMembers, withFrozenMembers } from "./locks";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type CorreosParcel = { registrationId: string; orderId: string; locator: string; carrier: string | null };

/**
 * Live parcels with a tracking number Correos can answer for, that have not
 * reached `received` yet (a parcel past its final milestone has no news left),
 * oldest first.
 */
export async function correosParcelsToTrack(): Promise<CorreosParcel[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT r.id, r.order_id, r.locator, r.carrier
        FROM parcel_registrations r
       WHERE r.state = 'live' AND r.locator IS NOT NULL AND btrim(r.locator) <> ''
         AND NOT EXISTS (SELECT 1 FROM shipment_effects e
                          WHERE e.registration_id = r.id AND e.command_key = ${milestoneKey("received")}
                            AND ${effectNotSuperseded(sql`e`)})
       ORDER BY r.created_at, r.id`)
  );
  return rows
    .map((r) => ({ registrationId: String(r.id), orderId: String(r.order_id), locator: String(r.locator), carrier: r.carrier ?? null }))
    .filter((p) => tracksWithCorreos(p.carrier));
}

/** The parcel effect key a Correos tracking key records; `problem` is the parcel's incident at its current fact version. */
export function correosEffectKey(key: TrackingKey): { journey: string } | { incident: true } {
  switch (key) {
    case "accepted":
      return { journey: milestoneKey("collection") };
    case "in_transit":
      return { journey: milestoneKey("in_transit") };
    case "received":
      return { journey: milestoneKey("received") };
    case "problem":
      return { incident: true };
  }
}

export type CorreosRecord =
  | { kind: "inserted"; effectId: string; commandKey: string }
  | { kind: "exists"; commandKey: string }
  | { kind: "not-live" }
  /** K3: a non-CORREOS parcel's collection email claims a booking; it is not recorded, so nothing is planned. */
  | { kind: "booking-not-recorded" }
  | { kind: typeof MEMBERSHIP_CHANGED };

/**
 * Record ONE parcel's Correos milestone: under the observer's locks (R3-5:
 * frozen members → their shipments → the registration), insert the parcel's
 * effect for it — only while the parcel is live and still carries the locator
 * Correos was asked about. Nothing is sent here: the caller starts the
 * executor after this commit (lib/lifecycle/dispatch.ts startParcelEffects).
 */
export async function recordCorreosMilestone(job: VerifiedOrderId, parcel: CorreosParcel, key: TrackingKey): Promise<CorreosRecord> {
  const target = correosEffectKey(key);
  const commandKey = "journey" in target ? sql`${target.journey}::text` : sql`'incident:' || r.fact_version::text`;
  const result = await withFrozenMembers(
    () => registrationMembers(parcel.registrationId),
    (members) =>
      writeDb(job).transact([
        ...registrationLocks(parcel.registrationId, members),
        sql`
          WITH live AS (
            SELECT r.id, r.order_id, ${commandKey} AS command_key, ${collectionClaimable(sql`r`)} AS claimable
              FROM parcel_registrations r
             WHERE r.id = ${parcel.registrationId} AND r.order_id = ${parcel.orderId}
               AND r.state = 'live' AND r.locator = ${parcel.locator}
          ),
          ins AS (
            INSERT INTO shipment_effects (registration_id, order_id, kind, command_key)
            SELECT id, order_id, 'notify', command_key FROM live
             -- K3: the collection email of a non-CORREOS parcel claims a booking (lib/parcels/collectionFact.ts).
             WHERE live.command_key <> ${milestoneKey("collection")} OR live.claimable
            ON CONFLICT (registration_id, command_key) WHERE registration_id IS NOT NULL DO NOTHING
            RETURNING id, command_key
          )
          SELECT (SELECT count(*) FROM live)::int AS live, (SELECT command_key FROM live) AS command_key,
                 (SELECT claimable FROM live) AS claimable, (SELECT id FROM ins) AS inserted`,
      ])
  );
  if (!result.ok) return { kind: MEMBERSHIP_CHANGED };
  const [row] = result.value[result.value.length - 1] ?? [];
  if (!row || Number(row.live) === 0) return { kind: "not-live" };
  if (row.inserted) return { kind: "inserted", effectId: String(row.inserted), commandKey: String(row.command_key) };
  if (String(row.command_key) === milestoneKey("collection") && row.claimable !== true) return { kind: "booking-not-recorded" };
  return { kind: "exists", commandKey: String(row.command_key) };
}
