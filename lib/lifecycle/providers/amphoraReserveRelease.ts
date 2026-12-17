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
//
// Identity (F4 cutover B4, D6-A): the release acts only on a PROVEN owner —
// the hold is bound (only ever from one agreeing read, or an operator's attach
// checked the same way) and no identity conflict is recorded against it
// (`provider_identity_conflicts`). Its read-back by our name is a correlation
// against that stored id: CANCELLED confirms only on one(stored id); several
// orders under our name, or one with another id, is a conflict recorded on the
// hold (the effect unknown, never confirmed); an incomplete read decides nothing.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import { cancelAmphoraOrder } from "@/lib/server/amphora";
import { describeConflict, describeIncomplete, holdUncontested, type IdentityConflict } from "@/lib/server/amphoraIdentity";
import { CANCELLED_STATUS } from "@/lib/stockHolds/status";
import { classifyAmphoraError } from "./amphoraCreate";
import { holdBinding, holdConflictRecord, holdOfEffect, observeHoldOrder, type AmphoraOrderEvidence } from "./amphoraReserve";
import { providerConfig } from "./config";
import { classifyTransportError, httpAnswerOf, PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

export type AmphoraReleaseRequest = { holdId: string; amphoraName: string; amphoraOrderId: string };

/**
 * The hold's Amphora order id is known and is the PROVEN owner: no identity
 * conflict recorded against the hold (D6-A). Over the claim's `e`.
 */
export const releasePrerequisite = (e: ReturnType<typeof sql>) => sql`EXISTS (
  SELECT 1 FROM amphora_stock_holds pg WHERE pg.id = ${e}.stock_hold_id AND pg.amphora_order_id IS NOT NULL
     AND ${holdUncontested(sql`pg`)})`;

/** What a read of our order shows, for the stored id. */
type ReadBack =
  | { kind: "status"; status: string | null }
  | { kind: "none" }
  | { kind: "conflict"; conflict: IdentityConflict; reason: string }
  | { kind: "incomplete"; reason: string };

export function amphoraReserveReleaseEffect(
  scope: LifecycleScope,
  shipmentId: string,
  commandKey: string
): ProviderEffect<AmphoraReleaseRequest> {
  /** Our order as Amphora holds it now: a complete read by OUR name, correlated against the stored id. */
  async function readOrder(request: AmphoraReleaseRequest): Promise<ReadBack> {
    const seen = await observeHoldOrder(request.holdId, request.amphoraName, request.amphoraOrderId, "lifecycle-amphora-reserve-release");
    switch (seen.kind) {
      case "agrees":
        return { kind: "status", status: seen.record.internal_status ? String(seen.record.internal_status).toUpperCase() : null };
      case "none":
        return { kind: "none" };
      case "conflict":
        return { kind: "conflict", conflict: seen.conflict, reason: describeConflict(seen.conflict, request.amphoraName) };
      case "incomplete":
        return { kind: "incomplete", reason: describeIncomplete(seen.failure) };
    }
  }
  const statusOf = (r: ReadBack) => (r.kind === "status" ? r.status : null);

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
      // The claim re-checks it (prerequisite.holds); refusing here sends nothing either.
      return { holdId: String(hold.id), amphoraName: String(hold.amphora_name), amphoraOrderId: String(hold.amphora_order_id) };
    },

    async dispatch(request) {
      try {
        await cancelAmphoraOrder(request.amphoraOrderId, { timeout: PROVIDER_TIMEOUT_MS });
      } catch (error) {
        const answer = httpAnswerOf(error);
        // 400: "already cancelled or not cancellable" — Amphora's read decides which.
        if (answer?.status === 400) {
          let now: ReadBack;
          try {
            now = await readOrder(request);
          } catch (readError) {
            return { kind: "ambiguous", reason: `Amphora refused the cancel and could not be read: ${classifyTransportError(readError).reason}` };
          }
          // R1-A4: a contradicted identity is the outcome, recorded as read; an
          // unreadable one decides nothing (the engine's reconcile reads again).
          if (now.kind === "conflict") return { kind: "conflict", conflict: now.conflict, reason: `Amphora refused the cancel; its read-back: ${now.reason}` };
          if (now.kind === "incomplete") return { kind: "ambiguous", reason: `Amphora refused the cancel; its read-back: ${now.reason}` };
          if (statusOf(now) === CANCELLED_STATUS) return cancelled(request, CANCELLED_STATUS);
          return { kind: "rejected", reason: `Amphora refused the cancel (status ${statusOf(now) ?? "not found"})`, evidence: { status: statusOf(now) } };
        }
        return classifyAmphoraError(error);
      }
      // Live check L2: a 200 is NOT the release — the order stays reserved for
      // up to ~60 s after it. Confirmed only when a GET reads CANCELLED; until
      // then the effect stays dispatched and the observer reads it again.
      let now: ReadBack;
      try {
        now = await readOrder(request);
      } catch (readError) {
        return { kind: "awaiting-confirmation", reason: `Amphora accepted the cancel; the read-back failed: ${classifyTransportError(readError).reason}` };
      }
      if (now.kind === "conflict") return { kind: "conflict", conflict: now.conflict, reason: `Amphora accepted the cancel; its read-back: ${now.reason}` };
      if (now.kind === "incomplete") return { kind: "awaiting-confirmation", reason: `Amphora accepted the cancel; ${now.reason}` };
      if (statusOf(now) === CANCELLED_STATUS) return cancelled(request, CANCELLED_STATUS);
      return {
        kind: "awaiting-confirmation",
        reason: `Amphora accepted the cancel; the order reads ${statusOf(now) ?? "not found"}, not CANCELLED yet`,
        evidence: { status: statusOf(now) },
      };
    },

    async reconcile(row) {
      const request = row.request as AmphoraReleaseRequest;
      const now = await readOrder(request);
      if (now.kind === "conflict") return { kind: "conflict", conflict: now.conflict, reason: now.reason };
      if (now.kind === "incomplete") return { kind: "incomplete", reason: now.reason };
      return statusOf(now) === CANCELLED_STATUS
        ? { kind: "confirmed", externalId: request.amphoraOrderId, evidence: { status: CANCELLED_STATUS } satisfies AmphoraOrderEvidence }
        : { kind: "absent" };
    },

    async adopt(externalId, request) {
      if (externalId !== request.amphoraOrderId) {
        throw new FatalError(`the release cancels Amphora order ${request.amphoraOrderId}, not ${externalId}`);
      }
      const now = await readOrder(request);
      if (now.kind === "incomplete") throw new Error(now.reason);
      if (now.kind === "conflict") throw new FatalError(now.reason);
      if (statusOf(now) !== CANCELLED_STATUS) throw new FatalError(`Amphora order ${externalId} reads ${statusOf(now) ?? "not found"}, not CANCELLED`);
      return { externalId, evidence: { status: CANCELLED_STATUS } satisfies AmphoraOrderEvidence };
    },

    // D6-A: the release confirms only for the hold's stored, uncontested id.
    binding: (externalId, request) => holdBinding(request.holdId, request.amphoraName, externalId, "amphora-reserve-release"),
    identityConflict: holdConflictRecord("amphora-reserve-release"),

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
