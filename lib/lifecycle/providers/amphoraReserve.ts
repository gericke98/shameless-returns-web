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
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import type { LifecycleScope } from "@/lib/lifecycle/effects";
import { Budget } from "@/lib/budget";
import { buildReserveOrderBody, getAmphoraOrdersByNames, postAmphoraOrderBody } from "@/lib/server/amphora";
import type { ListedOrder } from "@/lib/server/amphoraListing";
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

/** Each read-back is one complete `/orders` read within one provider call's time (a failed read throws its typed failure). */
const readContext = () => ({ caller: "lifecycle-amphora-reserve" as const, budget: Budget.of(PROVIDER_TIMEOUT_MS) });

/** Our order, by OUR name, among what Amphora answered (never by position). */
export const orderNamed = (orders: readonly ListedOrder[], name: string) => orders.filter((o) => o.name === name);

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
      // 201 `{}`: created. Amphora's id is read back later (by our name).
      return { kind: "confirmed", externalId: null, evidence: { created: true } };
    },

    async reconcile(row) {
      const request = row.request as AmphoraReserveRequest;
      const [found] = orderNamed(await getAmphoraOrdersByNames([request.amphoraName], readContext()), request.amphoraName);
      return found
        ? { kind: "confirmed", externalId: String(found.id), evidence: { status: found.internal_status ?? null } satisfies AmphoraOrderEvidence }
        : { kind: "absent" };
    },

    async adopt(externalId, request) {
      const named = orderNamed(await getAmphoraOrdersByNames([request.amphoraName], readContext()), request.amphoraName);
      const found = named.find((o) => String(o.id) === externalId);
      if (!found) throw new FatalError(`Amphora has no order ${externalId} named ${request.amphoraName}`);
      return { externalId: String(found.id), evidence: { status: found.internal_status ?? null } satisfies AmphoraOrderEvidence };
    },

    onConfirmed(outcome, guard, request) {
      return [
        sql`
          UPDATE amphora_stock_holds h
             SET amphora_order_id = COALESCE(h.amphora_order_id, ${outcome.externalId}::text)
           WHERE h.id = ${request.holdId} AND h.submission_id = ${scope.submissionId} AND h.order_id = ${scope.orderId}
             AND ${guard}`,
      ];
    },
  };
}
