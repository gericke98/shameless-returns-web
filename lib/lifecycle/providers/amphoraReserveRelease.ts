import "server-only";
// The `amphora_reserve_release` effect (exchange reservation plan R2-5):
// cancel the reserve_stock order that holds one exchange line's replacement,
// so the unit goes back to Amphora's `available`.
//
// It confirms ONLY on the order's status CANCELLED read by GET (never on a 200,
// never on inventory counts — live check L2: the order stays reserved for up to
// ~60 s after the 200; CANCELLED was never seen while the stock was held). A
// cancel Amphora accepted whose order does not read CANCELLED yet stays
// `dispatched` (awaiting-confirmation) and the observer reads it again; past
// the send fence it is re-entered as ever (read, else unknown → an operator;
// a cancel that did not land is safe to re-send: resolve-effect --redispatch). Amphora refusing the cancel (400: the order
// moved past reservation) is read first — an order someone already cancelled
// is confirmed — else rejected, and its consequence holds settlement
// (lib/lifecycle/effects.ts refusalConsequence).
//
// Prerequisite (Q3): the hold's Amphora order id is known — written by the
// reserve's confirmation or the observer's read-back; until then it waits.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import { Budget } from "@/lib/budget";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import { cancelAmphoraOrder, getAmphoraOrdersByNames } from "@/lib/server/amphora";
import { CANCELLED_STATUS } from "@/lib/stockHolds/status";
import { classifyAmphoraError } from "./amphoraCreate";
import { holdOfEffect, orderNamed, type AmphoraOrderEvidence } from "./amphoraReserve";
import { providerConfig } from "./config";
import { classifyTransportError, httpAnswerOf, PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

export type AmphoraReleaseRequest = { holdId: string; amphoraName: string; amphoraOrderId: string };

/** The hold's Amphora order id is known (over the claim's `e`). */
export const releasePrerequisite = (e: ReturnType<typeof sql>) => sql`EXISTS (
  SELECT 1 FROM amphora_stock_holds pg WHERE pg.id = ${e}.stock_hold_id AND pg.amphora_order_id IS NOT NULL)`;

export function amphoraReserveReleaseEffect(
  scope: LifecycleScope,
  shipmentId: string,
  commandKey: string
): ProviderEffect<AmphoraReleaseRequest> {
  /** Our order as Amphora holds it now, read by OUR name and matched on its id. */
  async function readOrder(request: AmphoraReleaseRequest): Promise<{ status: string | null } | null> {
    const read = await getAmphoraOrdersByNames([request.amphoraName], {
      caller: "lifecycle-amphora-reserve-release",
      budget: Budget.of(PROVIDER_TIMEOUT_MS),
    });
    const found = orderNamed(read, request.amphoraName).find(
      (o) => String(o.id) === request.amphoraOrderId
    );
    return found ? { status: found.internal_status ? String(found.internal_status).toUpperCase() : null } : null;
  }

  const cancelled = (request: AmphoraReleaseRequest, status: string | null): DispatchOutcome => ({
    kind: "confirmed",
    externalId: request.amphoraOrderId,
    evidence: { status } satisfies AmphoraOrderEvidence,
  });

  return {
    prerequisite: {
      async ready() {
        const [hold] = rowsOf(await readQuery(holdOfEffect(scope, shipmentId, "amphora_reserve_release", commandKey)));
        return !!hold?.amphora_order_id;
      },
      holds: releasePrerequisite(sql`e`),
      reason: "the reservation's Amphora order id is not known yet",
    },

    async prepare() {
      providerConfig("amphora_reserve_release"); // D3: refuses before anything is claimed
      const [hold] = rowsOf(await readQuery(holdOfEffect(scope, shipmentId, "amphora_reserve_release", commandKey)));
      if (!hold) throw new FatalError(`amphora_reserve_release ${commandKey} names no hold of submission ${scope.submissionId}`);
      if (!hold.amphora_order_id) throw new Error(`hold ${hold.id}: its Amphora order id is not known yet`);
      return { holdId: String(hold.id), amphoraName: String(hold.amphora_name), amphoraOrderId: String(hold.amphora_order_id) };
    },

    async dispatch(request) {
      try {
        await cancelAmphoraOrder(request.amphoraOrderId, { timeout: PROVIDER_TIMEOUT_MS });
      } catch (error) {
        const answer = httpAnswerOf(error);
        // 400: "already cancelled or not cancellable" — Amphora's read decides which.
        if (answer?.status === 400) {
          try {
            const now = await readOrder(request);
            if (now?.status === CANCELLED_STATUS) return cancelled(request, now.status);
            return { kind: "rejected", reason: `Amphora refused the cancel (status ${now?.status ?? "not found"})`, evidence: { status: now?.status ?? null } };
          } catch (readError) {
            return { kind: "ambiguous", reason: `Amphora refused the cancel and could not be read: ${classifyTransportError(readError).reason}` };
          }
        }
        return classifyAmphoraError(error);
      }
      // Live check L2: a 200 is NOT the release — the order stays reserved for
      // up to ~60 s after it. Confirmed only when a GET reads CANCELLED; until
      // then the effect stays dispatched and the observer reads it again.
      try {
        const now = await readOrder(request);
        if (now?.status === CANCELLED_STATUS) return cancelled(request, now.status);
        return { kind: "awaiting-confirmation", reason: `Amphora accepted the cancel; the order reads ${now?.status ?? "not found"}, not CANCELLED yet`, evidence: { status: now?.status ?? null } };
      } catch (readError) {
        return { kind: "awaiting-confirmation", reason: `Amphora accepted the cancel; the read-back failed: ${classifyTransportError(readError).reason}` };
      }
    },

    async reconcile(row) {
      const request = row.request as AmphoraReleaseRequest;
      const now = await readOrder(request);
      return now?.status === CANCELLED_STATUS
        ? { kind: "confirmed", externalId: request.amphoraOrderId, evidence: { status: now.status } satisfies AmphoraOrderEvidence }
        : { kind: "absent" };
    },

    async adopt(externalId, request) {
      if (externalId !== request.amphoraOrderId) {
        throw new FatalError(`the release cancels Amphora order ${request.amphoraOrderId}, not ${externalId}`);
      }
      const now = await readOrder(request);
      if (now?.status !== CANCELLED_STATUS) throw new FatalError(`Amphora order ${externalId} reads ${now?.status ?? "not found"}, not CANCELLED`);
      return { externalId, evidence: { status: now.status } satisfies AmphoraOrderEvidence };
    },

    onConfirmed(outcome, guard, request) {
      const status = (outcome.evidence as AmphoraOrderEvidence | null)?.status ?? null;
      return [
        sql`
          UPDATE amphora_stock_holds h
             SET state = 'released', released_at = now(), amphora_status = COALESCE(${status}::text, h.amphora_status),
                 observed_at = now()
           WHERE h.id = ${request.holdId} AND h.submission_id = ${scope.submissionId} AND h.order_id = ${scope.orderId}
             AND h.state <> 'released' AND h.release_reason IS NOT NULL
             AND ${guard}`,
      ];
    },
  };
}
