import "server-only";
// The `amphora_create` effect (F4 plan rev 3 §A step 3, R3; F4-1 B1, T4): the
// Amphora return of ONE submission, in its lane's variant:
//   AMPHORA  international collection, `auto_approve: true` (one call, as today)
//   CORREOS  domestic pre-registration, PENDING (approved by `amphora_approve`)
//   SELF     PENDING until the customer's tracking is verified (R4)
// The lane is the shipment's own `method` column, never inferred.
//
// `external_id` is the SUBMISSION id: Amphora's correlation key back to us, so
// a dispatch with no recorded outcome is read back (all pages) — the one
// provider where re-entry can reconcile (R3).
//
// Identity (F4 cutover B4, D6-A; lib/server/amphoraIdentity.ts): the read-back
// is a correlation — none | one(id) | ambiguous(ids) | incomplete, never the
// first match — checked against the PARCEL's binding (`amphora_return_id`,
// UNIQUE since drizzle/0018). Bound once: the confirmation binds only while the
// parcel is unbound or bound to that very id, and the id is no other parcel's;
// otherwise the conflict is recorded on the parcel and the effect is unknown.
// An operator's adoption goes through the same read.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import { Budget } from "@/lib/budget";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import {
  amphoraOrderIdFromShopifyId,
  buildCreateReturnBody,
  getAmphoraReturnsByOrderName,
  postAmphoraReturnBody,
  type AmphoraReturn,
} from "@/lib/server/amphora";
import { ServiceNotConfigured } from "@/lib/server/serviceEnv";
import { planCollectionStatement } from "@/lib/collection/plan";
import { collectible } from "@/lib/collection/predicates";
import { opsAlertRowsInsert } from "@/db/opsAlertInsert";
import { againstBinding, bindingConflictInsert, conflictInsert, correlate, describeConflict, describeIncomplete } from "@/lib/server/amphoraIdentity";
import { providerConfig } from "./config";
import { classifyTransportError, describeBody, httpAnswerOf, PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

export type ShipmentMethod = "AMPHORA" | "CORREOS" | "SELF";

/** Each read-back is one complete listing read within one provider call's time (a failed read throws its typed failure). */
const readContext = () => ({ caller: "lifecycle-amphora-create" as const, budget: Budget.of(PROVIDER_TIMEOUT_MS) });

/** The frozen request: the lane, the order name the read-back searches by, the body as sent. */
export type AmphoraCreateRequest = {
  method: ShipmentMethod;
  orderName: string;
  body: ReturnType<typeof buildCreateReturnBody>;
};

export type AmphoraReturnEvidence = {
  carrier: string | null;
  carrier_number: string | null;
  carrier_url: string | null;
  status: string | null;
  /** cm-plan N1 R2-1: the return's own explicit order id ("SHP <n>"), when the read-back carries one. */
  order_id?: string | null;
};

/** The fields the evidence reads: from a write's answer (`AmphoraReturn`) or a validated listing read (`ListedReturn`). */
type EvidenceFields = Pick<AmphoraReturn, "carrier" | "carrier_number" | "carrier_url" | "internal_status" | "order_id">;

export const amphoraEvidence = (ret: EvidenceFields): AmphoraReturnEvidence => ({
  carrier: ret.carrier ?? null,
  carrier_number: ret.carrier_number ?? null,
  carrier_url: ret.carrier_url ?? null,
  status: ret.internal_status ?? null,
  order_id: ret.order_id ?? null,
});

/**
 * An Amphora call that threw: the provider's answer when there was one
 * (4xx refused, 429 not executed, 5xx ambiguous), else the transport.
 */
export function classifyAmphoraError(error: unknown): DispatchOutcome {
  if (error instanceof ServiceNotConfigured) return { kind: "not-sent", reason: error.message };
  const answer = httpAnswerOf(error);
  if (!answer) return classifyTransportError(error);
  const detail = `Amphora ${answer.status}: ${describeBody(answer.data)}`;
  if (answer.status === 429) return { kind: "not-sent", reason: detail };
  if (answer.status >= 500) return { kind: "ambiguous", reason: detail, evidence: { status: answer.status } };
  return { kind: "rejected", reason: detail, evidence: { status: answer.status, body: answer.data ?? null } };
}

export function amphoraCreateEffect(scope: LifecycleScope, shipmentId: string): ProviderEffect<AmphoraCreateRequest> {
  const { submissionId, orderId } = scope;
  /** The parcel this shipment travels in: the owner of the Amphora return's binding. */
  const registration = sql`SELECT sh.registration_id FROM return_shipments sh
                            WHERE sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`;

  /**
   * Our return at Amphora, by OUR key (external_id = the submission id) on a
   * complete read of the order's returns, against the parcel's binding.
   */
  async function observe(request: AmphoraCreateRequest) {
    const c = await correlate(
      () => getAmphoraReturnsByOrderName(request.orderName, readContext()),
      (r) => r.external_id === submissionId,
      (r) => String(r.id)
    );
    const [bound] = rowsOf(
      await readQuery(sql`
        SELECT r.amphora_return_id,
               ${c.kind === "one" ? sql`EXISTS (SELECT 1 FROM parcel_registrations o WHERE o.amphora_return_id = ${c.providerId} AND o.id <> r.id)` : sql`false`} AS taken
          FROM parcel_registrations r WHERE r.id = (${registration})`)
    );
    return againstBinding(bound?.amphora_return_id ? String(bound.amphora_return_id) : null, c, () => bound?.taken === true);
  }

  return {
    async prepare() {
      const cfg = providerConfig("amphora_create"); // D3: refuses before anything is claimed
      const [shipment] = rowsOf(
        await readQuery(sql`
          SELECT sh.method FROM return_shipments sh
           WHERE sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`)
      );
      if (!shipment) throw new FatalError(`shipment ${shipmentId} is not submission ${submissionId}'s`);
      const method = String(shipment.method) as ShipmentMethod;

      const [order] = rowsOf(await readQuery(sql`SELECT o.order_number, o.email FROM orders o WHERE o.id = ${orderId}`));
      if (!order) throw new FatalError(`order ${orderId} does not exist`);

      // The garments going back: each agreed line's SKU as checked and frozen
      // with the Shopify return (T9.5, D-T9a) and the AGREED quantity. Rows by
      // id, never by variant; never a second SKU lookup.
      const lines = rowsOf(
        await readQuery(sql`
          SELECT sl.productsorder_id, sl.quantity, sl.sku
            FROM submission_lines sl
            JOIN return_submissions s ON s.id = sl.submission_id AND s.order_id = ${orderId}
           WHERE sl.submission_id = ${submissionId}
           ORDER BY sl.productsorder_id`)
      );
      if (lines.length === 0) throw new FatalError(`submission ${submissionId} has no lines`);
      const unchecked = lines.filter((l) => !l.sku);
      if (unchecked.length > 0) {
        throw new FatalError(
          `submission ${submissionId}: rows ${unchecked.map((l) => l.productsorder_id).join(", ")} carry no checked SKU`
        );
      }
      const items = lines.map((l) => ({ sku: String(l.sku), quantity: Number(l.quantity) }));

      const body = buildCreateReturnBody(
        {
          orderId: amphoraOrderIdFromShopifyId(orderId),
          items,
          externalId: submissionId,
          time: new Date().toISOString(),
          name: String(order.order_number),
          customerEmail: String(order.email),
          // Only the international collection is approved in the create;
          // CORREOS and SELF stay PENDING (no courier) until carrier data exists.
          autoApprove: method === "AMPHORA",
        },
        cfg.shopName
      );
      return { method, orderName: String(order.order_number), body };
    },

    async dispatch(request) {
      try {
        const ret = await postAmphoraReturnBody(request.body, { timeout: PROVIDER_TIMEOUT_MS });
        if (!ret?.id) return { kind: "ambiguous", reason: "Amphora answered 2xx with no return id" };
        return { kind: "confirmed", externalId: String(ret.id), evidence: amphoraEvidence(ret) };
      } catch (error) {
        return classifyAmphoraError(error);
      }
    },

    async reconcile(row) {
      const seen = await observe(row.request as AmphoraCreateRequest);
      switch (seen.kind) {
        case "none":
          return { kind: "absent" };
        case "agrees":
          return { kind: "confirmed", externalId: seen.providerId, evidence: amphoraEvidence(seen.record) };
        case "conflict":
          return { kind: "conflict", conflict: seen.conflict, reason: describeConflict(seen.conflict, submissionId) };
        case "incomplete":
          return { kind: "incomplete", reason: describeIncomplete(seen.failure) };
      }
    },

    /**
     * An operator's `--confirmed <id>`: the SAME correlation read must show
     * exactly that id under our key, agreeing with the parcel's binding — else
     * the adoption is refused (a FatalError: the effect is unknown again). A
     * failed read throws (Workflow retries the read).
     */
    async adopt(returnId, request) {
      const seen = await observe(request);
      if (seen.kind === "incomplete") throw new Error(describeIncomplete(seen.failure));
      if (seen.kind === "none") throw new FatalError(`Amphora holds no return carrying external_id ${submissionId}`);
      if (seen.kind === "conflict") throw new FatalError(describeConflict(seen.conflict, submissionId));
      if (seen.providerId !== returnId) {
        throw new FatalError(`Amphora's return carrying external_id ${submissionId} is ${seen.providerId}, not ${returnId}`);
      }
      return { externalId: seen.providerId, evidence: amphoraEvidence(seen.record) };
    },

    // D6-A: the parcel is unbound or bound to exactly this id, and no other parcel holds it.
    binding(externalId) {
      const mismatch = sql`EXISTS (SELECT 1 FROM parcel_registrations b
                                    WHERE b.id = (${registration}) AND b.amphora_return_id IS NOT NULL
                                      AND b.amphora_return_id IS DISTINCT FROM ${externalId}::text)`;
      const taken = sql`EXISTS (SELECT 1 FROM parcel_registrations b
                                 WHERE b.amphora_return_id = ${externalId}::text AND b.id <> (${registration}))`;
      return {
        agrees: sql`(${externalId}::text IS NOT NULL AND NOT ${mismatch} AND NOT ${taken})`,
        conflict: (when, effectId) =>
          bindingConflictInsert({
            subject: { registrationId: registration },
            resource: "returns",
            correlationKey: submissionId,
            observedId: externalId ?? "(none)",
            mismatch,
            source: "amphora-create",
            effectId,
            when,
          }),
      };
    },

    identityConflict: (conflict, _request, effectId, when) =>
      conflictInsert({
        subject: { registrationId: registration },
        resource: "returns",
        correlationKey: submissionId,
        conflict,
        source: "amphora-create",
        effectId,
        when,
      }),

    onConfirmed(outcome, guard) {
      const evidence = outcome.evidence as AmphoraReturnEvidence;
      // F4-4a: the Amphora record is the PARCEL's — the registration this
      // shipment travels in (a lifecycle shipment is its parcel's only member).
      const parcel = sql`r.id = sh.registration_id AND r.order_id = sh.order_id
                         AND sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`;
      const orderRef = evidence?.order_id ? String(evidence.order_id) : null;
      const status = evidence?.status ? String(evidence.status).toUpperCase() : null;
      const registration = sql`(SELECT sh.registration_id FROM return_shipments sh
                                  WHERE sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId})`;
      const amphoraLane = sql`EXISTS (SELECT 1 FROM return_shipments sh
                                       WHERE sh.id = ${shipmentId} AND sh.submission_id = ${submissionId}
                                         AND sh.order_id = ${orderId} AND sh.method = 'AMPHORA')`;
      return [
        // cm-plan N1 R2-1: the read-back's explicit order id and status are
        // recorded with the return id (the status only as the parcel's first
        // one: the refresh owns it after; fact_version moves so a refresh that
        // read before this write loses its CAS).
        sql`
          UPDATE parcel_registrations r
             SET amphora_return_id = ${outcome.externalId}, amphora_external_id = ${submissionId},
                 amphora_order_id = COALESCE(${orderRef}::text, r.amphora_order_id),
                 status = COALESCE(r.status, ${status}::text),
                 fact_version = r.fact_version + CASE WHEN r.status IS NULL AND ${status}::text IS NOT NULL THEN 1 ELSE 0 END
            FROM return_shipments sh
           WHERE ${parcel} AND ${guard}`,
        // Amphora owns the carrier data of an AMPHORA shipment (plan §D); a
        // fresh create may not have it yet (the status sync fills it later).
        ...(evidence?.carrier_number
          ? [
              sql`
                UPDATE parcel_registrations r
                   SET locator = ${evidence.carrier_number}, carrier = ${evidence.carrier},
                       carrier_url = ${evidence.carrier_url}
                  FROM return_shipments sh
                 WHERE ${parcel} AND sh.method = 'AMPHORA' AND ${guard}`,
            ]
          : []),
        // cm-plan N1 R2-1 + R3-c: the AMPHORA lane was approved in the create
        // (auto_approve): its collection request — the ask and the parcel's one
        // booked notice — is planned in the same transaction, only while the
        // parcel is collectible (status exactly APROVED, no movement: a delayed
        // reconcile or adoption of a parcel already moving plans nothing).
        // CORREOS and SELF are PENDING here and never plan one.
        planCollectionStatement({ owner: "normal", registration, orderId }, sql`(${amphoraLane} AND ${guard})`),
        // No explicit order id in the read-back: no request (never derived
        // from an order name, the return id or a member shipment) — ops ask by hand.
        ...(orderRef === null
          ? [
              opsAlertRowsInsert(sql`
                SELECT 'collection-order-unknown:' || sh.registration_id::text,
                       '[returns] COLLECTION NOT ASKED — Amphora named no order (order ' || sh.order_id || ')',
                       concat_ws(E'\n',
                         'Amphora approved an international return collection, but its answer did not',
                         'name the Amphora order the return belongs to, so the portal cannot ask Amphora',
                         'for the collection date on the order''s ticket. The customer has not been told one.',
                         '',
                         'Order:          ' || sh.order_id,
                         'Parcel:         ' || sh.registration_id::text || ' (registration)',
                         'Submission:     ' || sh.submission_id::text,
                         'Amphora return: ' || ${outcome.externalId ?? "(none)"}::text,
                         '',
                         'Ask Amphora for the collection date by hand, on the order''s ticket.')
                  FROM return_shipments sh
                 WHERE sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}
                   AND sh.method = 'AMPHORA' AND ${guard}
                   AND EXISTS (SELECT 1 FROM parcel_registrations r
                                WHERE r.id = sh.registration_id AND r.order_id = sh.order_id AND ${collectible(sql`r`)})`),
            ]
          : []),
      ];
    },
  };
}
