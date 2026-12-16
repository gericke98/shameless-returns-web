import "server-only";
// The `amphora_reserve` effect (exchange reservation plan D2, R2-3): ONE
// accepted exchange line's replacement held at Amphora by a reserve_stock
// order, modelled on providers/amphoraCreate.ts.
//
// The hold is explicit data (drizzle/0029 `amphora_stock_holds`), named by the
// effect row's own `stock_hold_id` — never parsed from the command key. Our
// identity for the Amphora order is the hold's `amphora_name` (`#RSV-<id>`):
// Amphora picks its own id, so a dispatch with no recorded outcome is read
// back by that name (the provider has a correlation key, R3).
//
// Effect confirmation is NOT allocation (R2-3): the effect confirms on the
// 201 (or on the read-back), and stores Amphora's id when it has one; whether
// Amphora actually allocated the unit is the observer's to read
// (lib/stockHolds/observe.ts).
//
// Identity (F4 cutover B4, D6-A; lib/server/amphoraIdentity.ts):
//   - a `201 {}` names no order: the hold is ACKNOWLEDGED-UNBOUND
//     (`reserve_acknowledged_at`, drizzle/0032), never proven ownership;
//   - the read-back by our name is a correlation — none | one(id) |
//     ambiguous(ids) | incomplete, never the first match — against the hold's
//     binding (`amphora_order_id`, unique per Amphora order since drizzle/0032);
//   - Amphora's id is bound once, only while the hold is unbound (or bound to
//     that very id) and no other hold has it; otherwise the conflict is
//     recorded on the hold and the effect is unknown. Adoption reads the same way.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import type { LifecycleScope } from "@/lib/lifecycle/effects";
import { Budget } from "@/lib/budget";
import { buildReserveOrderBody, getAmphoraOrdersByNames, postAmphoraOrderBody } from "@/lib/server/amphora";
import type { ListedOrder } from "@/lib/server/amphoraListing";
import { againstBinding, bindingConflictInsert, conflictInsert, correlate, describeConflict, describeIncomplete, type Observation } from "@/lib/server/amphoraIdentity";
import { classifyAmphoraError } from "./amphoraCreate";
import { providerConfig } from "./config";
import { PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

/** The frozen request: the hold, our name for its Amphora order, the body as sent. */
export type AmphoraReserveRequest = {
  holdId: string;
  amphoraName: string;
  body: ReturnType<typeof buildReserveOrderBody>;
};

export type AmphoraOrderEvidence = { status: string | null };

/** Our order, by OUR name, among what Amphora answered (never by position). */
export const orderNamed = (orders: readonly ListedOrder[], name: string) => orders.filter((o) => o.name === name);

/**
 * The hold's Amphora order as a complete `/orders` read by OUR name shows it,
 * against `boundId` (the hold's binding, or the id a release acts on).
 * `holdId`: the hold, so an id already bound to ANOTHER hold is `taken`.
 */
export async function observeHoldOrder(
  holdId: string,
  amphoraName: string,
  boundId: string | null,
  caller: "lifecycle-amphora-reserve" | "lifecycle-amphora-reserve-release"
): Promise<Observation<ListedOrder>> {
  const c = await correlate(
    () => getAmphoraOrdersByNames([amphoraName], { caller, budget: Budget.of(PROVIDER_TIMEOUT_MS) }),
    (o) => o.name === amphoraName,
    (o) => String(o.id)
  );
  let taken = false;
  if (c.kind === "one") {
    const [row] = rowsOf(
      await readQuery(sql`SELECT EXISTS (SELECT 1 FROM amphora_stock_holds o WHERE o.amphora_order_id = ${c.providerId} AND o.id <> ${holdId}::uuid) AS taken`)
    );
    taken = row?.taken === true;
  }
  return againstBinding(boundId, c, () => taken);
}

/** The hold's binding agrees with `externalId` (over no alias): unbound or that id, and no other hold has it. */
export function holdBinding(holdId: string, amphoraName: string, externalId: string | null, source: "amphora-reserve" | "amphora-reserve-release") {
  const mismatch = sql`EXISTS (SELECT 1 FROM amphora_stock_holds b
                                WHERE b.id = ${holdId}::uuid AND b.amphora_order_id IS NOT NULL
                                  AND b.amphora_order_id IS DISTINCT FROM ${externalId}::text)`;
  const taken = sql`EXISTS (SELECT 1 FROM amphora_stock_holds b WHERE b.amphora_order_id = ${externalId}::text AND b.id <> ${holdId}::uuid)`;
  return {
    agrees: sql`(NOT ${mismatch} AND NOT ${taken})`,
    conflict: (when: ReturnType<typeof sql>, effectId: string) =>
      bindingConflictInsert({
        subject: { stockHoldId: holdId },
        resource: "orders",
        correlationKey: amphoraName,
        observedId: externalId ?? "(none)",
        mismatch,
        source,
        effectId,
        when,
      }),
  };
}

/** A conflict a hold's read found, recorded on the hold. */
export const holdConflictRecord =
  (source: "amphora-reserve" | "amphora-reserve-release") =>
  (conflict: Parameters<typeof conflictInsert>[0]["conflict"], request: { holdId: string; amphoraName: string }, effectId: string, when: ReturnType<typeof sql>) =>
    conflictInsert({
      subject: { stockHoldId: request.holdId },
      resource: "orders",
      correlationKey: request.amphoraName,
      conflict,
      source,
      effectId,
      when,
    });

/**
 * The hold this effect row names, scoped to the run's submission and order:
 * the effect's explicit `stock_hold_id` (drizzle/0029).
 */
export const holdOfEffect = (scope: LifecycleScope, shipmentId: string, kind: string, commandKey: string) => sql`
  SELECT h.id, h.amphora_name, h.amphora_order_id, h.replacement_sku, h.units, h.unblock_at, h.state,
         h.release_requested_at, o.order_number
    FROM shipment_effects e
    JOIN return_shipments sh ON sh.id = e.shipment_id
    JOIN amphora_stock_holds h ON h.id = e.stock_hold_id AND h.submission_id = sh.submission_id AND h.order_id = sh.order_id
    JOIN orders o ON o.id = h.order_id
   WHERE e.shipment_id = ${shipmentId} AND e.kind = ${kind} AND e.command_key = ${commandKey}
     AND sh.submission_id = ${scope.submissionId} AND sh.order_id = ${scope.orderId}`;

export function amphoraReserveEffect(scope: LifecycleScope, shipmentId: string, commandKey: string): ProviderEffect<AmphoraReserveRequest> {
  return {
    async prepare() {
      providerConfig("amphora_reserve"); // D3: refuses before anything is claimed
      const [hold] = rowsOf(await readQuery(holdOfEffect(scope, shipmentId, "amphora_reserve", commandKey)));
      if (!hold) throw new FatalError(`amphora_reserve ${commandKey} names no hold of submission ${scope.submissionId}`);
      const holdId = String(hold.id);
      const amphoraName = String(hold.amphora_name);
      return {
        holdId,
        amphoraName,
        body: buildReserveOrderBody({
          id: `RSV-${holdId}`,
          name: amphoraName,
          sku: String(hold.replacement_sku),
          units: Number(hold.units),
          time: new Date().toISOString(),
          unblockTime: new Date(hold.unblock_at).toISOString(),
          orderNumber: String(hold.order_number ?? scope.orderId),
        }),
      };
    },

    /**
     * §1d: sent only while its hold is still `requested` and no release was
     * decided. A release decided first (the line ended) takes the same
     * submission → shipment locks, so the claim's commit is the boundary.
     */
    claimGuard: () => ({
      holds: sql`EXISTS (SELECT 1 FROM amphora_stock_holds g
                          WHERE g.id = e.stock_hold_id AND g.state = 'requested' AND g.release_requested_at IS NULL)`,
      reason: "the hold ended before its reservation was sent",
    }),

    async dispatch(request) {
      try {
        await postAmphoraOrderBody(request.body, { timeout: PROVIDER_TIMEOUT_MS });
      } catch (error) {
        return classifyAmphoraError(error);
      }
      // 201 `{}`: ACKNOWLEDGED, unbound — Amphora named no order. Its id is
      // bound later only from a read of exactly one order under our name.
      return { kind: "confirmed", externalId: null, evidence: { acknowledged: true, bound: false } };
    },

    async reconcile(row) {
      const request = row.request as AmphoraReserveRequest;
      const [hold] = rowsOf(await readQuery(sql`SELECT amphora_order_id FROM amphora_stock_holds WHERE id = ${request.holdId}::uuid`));
      const seen = await observeHoldOrder(request.holdId, request.amphoraName, hold?.amphora_order_id ? String(hold.amphora_order_id) : null, "lifecycle-amphora-reserve");
      switch (seen.kind) {
        case "none":
          return { kind: "absent" };
        case "agrees":
          return { kind: "confirmed", externalId: seen.providerId, evidence: { status: seen.record.internal_status ?? null } satisfies AmphoraOrderEvidence };
        case "conflict":
          return { kind: "conflict", conflict: seen.conflict, reason: describeConflict(seen.conflict, request.amphoraName) };
        case "incomplete":
          return { kind: "incomplete", reason: describeIncomplete(seen.failure) };
      }
    },

    /** An operator's `--confirmed <id>`: the same read must show exactly that id under our name, agreeing with the hold. */
    async adopt(externalId, request) {
      const [hold] = rowsOf(await readQuery(sql`SELECT amphora_order_id FROM amphora_stock_holds WHERE id = ${request.holdId}::uuid`));
      const seen = await observeHoldOrder(request.holdId, request.amphoraName, hold?.amphora_order_id ? String(hold.amphora_order_id) : null, "lifecycle-amphora-reserve");
      if (seen.kind === "incomplete") throw new Error(describeIncomplete(seen.failure));
      if (seen.kind === "none") throw new FatalError(`Amphora has no order named ${request.amphoraName}`);
      if (seen.kind === "conflict") throw new FatalError(describeConflict(seen.conflict, request.amphoraName));
      if (seen.providerId !== externalId) throw new FatalError(`Amphora's order named ${request.amphoraName} is ${seen.providerId}, not ${externalId}`);
      return { externalId: seen.providerId, evidence: { status: seen.record.internal_status ?? null } satisfies AmphoraOrderEvidence };
    },

    // D6-A: an id binds only where it agrees; a null id (`201 {}`) binds nothing.
    binding(externalId, request) {
      if (externalId === null) return { agrees: sql`true`, conflict: () => sql`SELECT NULL::uuid AS id WHERE false` };
      return holdBinding(request.holdId, request.amphoraName, externalId, "amphora-reserve");
    },
    identityConflict: holdConflictRecord("amphora-reserve"),

    onConfirmed(outcome, guard, request) {
      const own = sql`h.id = ${request.holdId} AND h.submission_id = ${scope.submissionId} AND h.order_id = ${scope.orderId}`;
      return [
        outcome.externalId === null
          ? // Acknowledged-unbound: a fact of its own, never an id.
            sql`
              UPDATE amphora_stock_holds h SET reserve_acknowledged_at = COALESCE(h.reserve_acknowledged_at, now())
               WHERE ${own} AND ${guard}`
          : // Bound once (the guard carries the binding check: unbound or this very id).
            sql`
              UPDATE amphora_stock_holds h SET amphora_order_id = ${outcome.externalId}::text
               WHERE ${own} AND (h.amphora_order_id IS NULL OR h.amphora_order_id = ${outcome.externalId}::text) AND ${guard}`,
      ];
    },
  };
}
