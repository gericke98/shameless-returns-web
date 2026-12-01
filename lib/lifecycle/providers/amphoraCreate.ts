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
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import { getVariantSkusByIds } from "@/db/queries";
import type { DispatchOutcome, LifecycleScope } from "@/lib/lifecycle/effects";
import {
  amphoraOrderIdFromShopifyId,
  buildCreateReturnBody,
  getAmphoraReturnsByIds,
  getAmphoraReturnsByOrderName,
  postAmphoraReturnBody,
  type AmphoraReturn,
} from "@/lib/server/amphora";
import { ServiceNotConfigured } from "@/lib/server/serviceEnv";
import { providerConfig } from "./config";
import { classifyTransportError, describeBody, httpAnswerOf, PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

export type ShipmentMethod = "AMPHORA" | "CORREOS" | "SELF";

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
};

export const amphoraEvidence = (ret: AmphoraReturn): AmphoraReturnEvidence => ({
  carrier: ret.carrier ?? null,
  carrier_number: ret.carrier_number ?? null,
  carrier_url: ret.carrier_url ?? null,
  status: ret.internal_status ?? null,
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

      // The garments going back: each agreed line's ORIGINAL variant (the
      // productsorder row's — `submission_lines.new_variant_id` is the
      // replacement) and the AGREED quantity. Rows by id, never by variant.
      const lines = rowsOf(
        await readQuery(sql`
          SELECT sl.productsorder_id, sl.quantity, p.variant_id
            FROM submission_lines sl
            JOIN return_submissions s ON s.id = sl.submission_id AND s.order_id = ${orderId}
            LEFT JOIN productsorder p ON p.id = sl.productsorder_id AND p.order_id = ${orderId}
           WHERE sl.submission_id = ${submissionId}
           ORDER BY sl.productsorder_id`)
      );
      if (lines.length === 0) throw new Error(`submission ${submissionId} has no lines`);
      const orphan = lines.find((l) => l.variant_id === null || l.variant_id === undefined);
      if (orphan) throw new FatalError(`line ${orphan.productsorder_id} of submission ${submissionId} has no row on order ${orderId}`);

      // SKUs as today: Amphora's SKU is the Shopify variant SKU; a line whose
      // SKU does not resolve is left out (logged). None resolving is a
      // permanent refusal of this effect (T7 §1b): `refused`, alerted, never
      // retried until someone fixes the SKUs and redispatches it.
      const skus = await getVariantSkusByIds(lines.map((l) => String(l.variant_id)));
      const items = lines
        .map((l) => ({ sku: skus[String(l.variant_id)], quantity: Number(l.quantity) }))
        .filter((i) => i.sku);
      if (items.length === 0) throw new FatalError(`submission ${submissionId}: no SKUs resolved for its lines`);
      if (items.length !== lines.length) {
        console.error(`Amphora return: resolved ${items.length}/${lines.length} SKUs for submission ${submissionId}`);
      }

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
      const request = row.request as AmphoraCreateRequest;
      const all = await getAmphoraReturnsByOrderName(request.orderName);
      const found = all.find((r) => r.external_id === submissionId);
      return found ? { kind: "confirmed", externalId: String(found.id), evidence: amphoraEvidence(found) } : { kind: "absent" };
    },

    async adopt(returnId) {
      const found = (await getAmphoraReturnsByIds([returnId])).find((r) => r.id === returnId);
      if (!found) throw new FatalError(`Amphora has no return ${returnId}`);
      if (found.external_id !== submissionId) {
        throw new FatalError(`Amphora return ${returnId} carries external_id ${found.external_id}, not submission ${submissionId}`);
      }
      return { externalId: String(found.id), evidence: amphoraEvidence(found) };
    },

    onConfirmed(outcome, guard) {
      const evidence = outcome.evidence as AmphoraReturnEvidence;
      const shipment = sql`id = ${shipmentId} AND submission_id = ${submissionId} AND order_id = ${orderId}`;
      return [
        sql`
          UPDATE return_shipments
             SET amphora_return_id = ${outcome.externalId}, amphora_external_id = ${submissionId}
           WHERE ${shipment} AND ${guard}`,
        // Amphora owns the carrier data of an AMPHORA shipment (plan §D); a
        // fresh create may not have it yet (the status sync fills it later).
        ...(evidence?.carrier_number
          ? [
              sql`
                UPDATE return_shipments
                   SET locator = ${evidence.carrier_number}, carrier = ${evidence.carrier},
                       carrier_url = ${evidence.carrier_url}
                 WHERE ${shipment} AND method = 'AMPHORA' AND ${guard}`,
            ]
          : []),
      ];
    },
  };
}
