import "server-only";
// The `amphora_approve` effect (F4 plan rev 3 §A step 3, R4; F4-1 B1, T4):
// `PATCH /returns/{id}/approve` with the carrier data of a parcel WE arranged:
//   CORREOS  the shipment's Correos CodEnvio (command key DOMESTIC_APPROVAL_KEY)
//   SELF     the customer's VERIFIED tracking attempt (command key = attempt id)
//
// `carrier_number` is pinned write-once at approval (memory:
// amphora-pins-carrier-number): a second approve 422s and nothing can repoint
// it. So a 422 is decided by reading the return back — never by the words of
// the error — and so is a dispatch with no recorded outcome.
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import { correosTrackingUrl } from "@/lib/correosLabel";
import type { DispatchOutcome, LifecycleScope, ReconcileOutcome } from "@/lib/lifecycle/effects";
import { approveAmphoraReturn, getAmphoraReturnsByIds, type AmphoraCarrierData } from "@/lib/server/amphora";
import { DOMESTIC_APPROVAL_KEY } from "@/lib/lifecycle/lanes";
import { amphoraEvidence, classifyAmphoraError } from "./amphoraCreate";
import { providerConfig } from "./config";
import { describeBody, httpAnswerOf, PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

export type AmphoraApproveRequest = { returnId: string; carrierData: AmphoraCarrierData };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Amphora holds this return approved, pinned to OUR carrier number. */
async function approvedWithOurs(request: AmphoraApproveRequest) {
  const ret = (await getAmphoraReturnsByIds([request.returnId])).find((r) => r.id === request.returnId);
  const ours = !!ret && ret.internal_status !== "PENDING" && ret.carrier_number === request.carrierData.carrier_number;
  return { ret, ours };
}

export function amphoraApproveEffect(
  scope: LifecycleScope,
  shipmentId: string,
  commandKey: string
): ProviderEffect<AmphoraApproveRequest> {
  const { submissionId, orderId } = scope;
  return {
    async prepare() {
      providerConfig("amphora_approve"); // D3: refuses before anything is claimed
      const [shipment] = rowsOf(
        await readQuery(sql`
          SELECT sh.method, sh.amphora_return_id, sh.locator FROM return_shipments sh
           WHERE sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`)
      );
      if (!shipment) throw new FatalError(`shipment ${shipmentId} is not submission ${submissionId}'s`);
      if (!shipment.amphora_return_id) {
        throw new FatalError(`shipment ${shipmentId} has no Amphora return yet: amphora_create comes first`);
      }
      const returnId = String(shipment.amphora_return_id);

      if (shipment.method === "CORREOS") {
        // The key the lane plan froze at intent (lanes.ts) — one identity for it.
        if (commandKey !== DOMESTIC_APPROVAL_KEY) {
          throw new FatalError(`a CORREOS approval is keyed "${DOMESTIC_APPROVAL_KEY}" (got ${commandKey})`);
        }
        if (!shipment.locator) throw new FatalError(`shipment ${shipmentId} has no Correos label yet: correos_label comes first`);
        const locator = String(shipment.locator);
        return { returnId, carrierData: { carrier: "CORREOS", carrier_number: locator, carrier_url: correosTrackingUrl(locator) } };
      }
      if (shipment.method === "SELF") {
        if (!UUID.test(commandKey)) throw new FatalError(`a SELF approval is keyed by its tracking attempt id (got ${commandKey})`);
        const [attempt] = rowsOf(
          await readQuery(sql`
            SELECT t.state, t.locator, t.carrier, t.carrier_url FROM tracking_attempts t
             WHERE t.id = ${commandKey} AND t.shipment_id = ${shipmentId}`)
        );
        if (!attempt) throw new FatalError(`tracking attempt ${commandKey} is not shipment ${shipmentId}'s`);
        if (attempt.state !== "verified") throw new FatalError(`tracking attempt ${commandKey} is ${attempt.state}, not verified`);
        return {
          returnId,
          carrierData: { carrier: String(attempt.carrier), carrier_number: String(attempt.locator), carrier_url: String(attempt.carrier_url) },
        };
      }
      throw new FatalError(`a ${shipment.method} shipment is not approved separately (auto_approve at create)`);
    },

    async dispatch(request): Promise<DispatchOutcome> {
      try {
        const ret = await approveAmphoraReturn(request.returnId, request.carrierData, { timeout: PROVIDER_TIMEOUT_MS });
        return { kind: "confirmed", externalId: request.returnId, evidence: ret ? amphoraEvidence(ret) : null };
      } catch (error) {
        const answer = httpAnswerOf(error);
        if (answer?.status !== 422) return classifyAmphoraError(error);
        // Not approvable now: already approved (by an earlier send, or by
        // hand), or never approvable. Only the return itself can say which.
        let read;
        try {
          read = await approvedWithOurs(request);
        } catch (readError) {
          return { kind: "ambiguous", reason: `Amphora 422 and the read-back failed: ${String((readError as any)?.message ?? readError)}` };
        }
        if (read.ours) {
          return { kind: "confirmed", externalId: request.returnId, evidence: { ...amphoraEvidence(read.ret!), readBack: true } };
        }
        return {
          kind: "rejected",
          reason: `Amphora 422: ${describeBody(answer.data)} (holds ${read.ret?.internal_status ?? "no such return"}, carrier_number ${read.ret?.carrier_number ?? "none"})`,
          evidence: { status: 422, body: answer.data ?? null, held: read.ret ? amphoraEvidence(read.ret) : null },
        };
      }
    },

    async reconcile(row): Promise<ReconcileOutcome> {
      const read = await approvedWithOurs(row.request as AmphoraApproveRequest);
      return read.ours
        ? { kind: "confirmed", externalId: read.ret!.id, evidence: { ...amphoraEvidence(read.ret!), readBack: true } }
        : { kind: "absent" };
    },
  };
}
