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
import { sql, type SQL } from "drizzle-orm";
import { FatalError } from "workflow";
import { readQuery } from "@/db/drizzle";
import { correosTrackingUrl } from "@/lib/correosLabel";
import type { DispatchOutcome, LifecycleScope, ReconcileOutcome } from "@/lib/lifecycle/effects";
import { approveAmphoraReturn, getAmphoraReturnsByIds, type AmphoraCarrierData } from "@/lib/server/amphora";
import { DOMESTIC_APPROVAL_KEY } from "@/lib/lifecycle/lanes";
import { sameTrackingNumber } from "@/lib/trackingNumber";
import { amphoraEvidence, classifyAmphoraError } from "./amphoraCreate";
import { attemptNotifyKey } from "./notify";
import { providerConfig } from "./config";
import { describeBody, httpAnswerOf, PROVIDER_TIMEOUT_MS, rowsOf, type ProviderEffect } from "./common";

/**
 * The frozen request. `registrationId` is the parcel it approves; a SELF
 * approval also carries the tracking attempt it was prepared from, which the
 * claim guard re-checks under the parcel lock (F4-4a R3-5).
 */
export type AmphoraApproveRequest = {
  returnId: string;
  carrierData: AmphoraCarrierData;
  /** The parcel prepared for: the claim approves only while it is still this shipment's (Codex F9). */
  registrationId: string;
  /** SELF only: the verified tracking attempt the carrier data came from. */
  trackingAttemptId?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Amphora holds this return approved, pinned to OUR carrier number. */
async function approvedWithOurs(request: AmphoraApproveRequest) {
  const ret = (await getAmphoraReturnsByIds([request.returnId])).find((r) => r.id === request.returnId);
  const ours = !!ret && ret.internal_status !== "PENDING" && sameTrackingNumber(ret.carrier_number, request.carrierData.carrier_number);
  return { ret, ours };
}

/**
 * F4-4a R3-5 / K6, bound to the FROZEN request (Codex F9): evaluated by the
 * claim AFTER the submission, shipment and registration locks
 * (`lifecycleLockPrefix`), over the claim's `sh` (this shipment). An approval
 * pins the PARCEL's carrier number write-once, so it is sent only while
 *   - this shipment is still in the parcel the request was prepared for (a
 *     reissue moves it to a new parcel: the old request is withheld), that
 *     parcel is live, still holds the Amphora record the request approves,
 *     and this shipment is its ONLY live shipment (a shared legacy parcel's
 *     physical commands are an operator's, R3-9);
 *   - for SELF: the request's tracking attempt is the command's, still
 *     `verified`, and of a shipment of THAT parcel.
 */
export function approveClaimGuard(commandKey: string, request: AmphoraApproveRequest): { holds: SQL; reason: string } {
  const reason = "the parcel is not the prepared one, is not live, is shared, or the tracking attempt is no longer the verified one";
  if (!request?.registrationId || !UUID.test(request.registrationId)) return { holds: sql`false`, reason };
  const reg = request.registrationId;
  const attemptId = request.trackingAttemptId;
  const attempt =
    attemptId && UUID.test(attemptId) && attemptId === commandKey
      ? sql`AND (sh.method <> 'SELF' OR EXISTS (
              SELECT 1 FROM tracking_attempts t JOIN return_shipments ash ON ash.id = t.shipment_id
               WHERE t.id = ${attemptId}::uuid AND t.state = 'verified' AND ash.registration_id = ${reg}::uuid))`
      : sql`AND sh.method <> 'SELF'`;
  return {
    holds: sql`sh.registration_id = ${reg}::uuid
               AND EXISTS (SELECT 1 FROM parcel_registrations r
                            WHERE r.id = ${reg}::uuid AND r.order_id = sh.order_id AND r.state = 'live'
                              AND r.amphora_return_id = ${request.returnId})
               AND sh.cancelled_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM return_shipments o
                                WHERE o.registration_id = ${reg}::uuid AND o.id <> sh.id AND o.cancelled_at IS NULL)
               ${attempt}`,
    reason,
  };
}

/**
 * F4-2 Q3: an approval may be prepared only once its PARCEL holds the Amphora
 * record it approves, written by its authority:
 *   - a lifecycle parcel (its shipments carry an `amphora_create` effect):
 *     that create is confirmed — by the provider, or by an operator's
 *     resolution already applied — and the id is stored;
 *   - a legacy parcel (no create effect anywhere on it): the id stored by the
 *     cutover backfill (H1 evidence) or an operator's `link`.
 * Over a `return_shipments` alias `sh` (the claim's, or a reader's).
 */
export function approvePrerequisite(sh: SQL): SQL {
  return sql`(EXISTS (SELECT 1 FROM parcel_registrations pr
                       WHERE pr.id = ${sh}.registration_id AND pr.order_id = ${sh}.order_id
                         AND pr.amphora_return_id IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM shipment_effects ce
                                JOIN return_shipments csh ON csh.id = ce.shipment_id
                               WHERE csh.registration_id = ${sh}.registration_id
                                 AND ce.kind = 'amphora_create'
                                 AND NOT (ce.state = 'confirmed'
                                          OR (ce.state = 'resolved' AND ce.resolution = 'confirmed'
                                              AND ce.applied_at IS NOT NULL))))`;
}

const PREREQUISITE_REASON = "the parcel has no confirmed Amphora record yet (amphora_create, or an operator link)";

export function amphoraApproveEffect(
  scope: LifecycleScope,
  shipmentId: string,
  commandKey: string
): ProviderEffect<AmphoraApproveRequest> {
  const { submissionId, orderId } = scope;
  return {
    claimGuard: (request) => approveClaimGuard(commandKey, request),
    prerequisite: {
      async ready() {
        const rows = rowsOf(
          await readQuery(sql`
            SELECT 1 FROM return_shipments sh
             WHERE sh.id = ${shipmentId} AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}
               AND ${approvePrerequisite(sql`sh`)}`)
        );
        return rows.length === 1;
      },
      holds: approvePrerequisite(sql`sh`),
      reason: PREREQUISITE_REASON,
    },
    async prepare() {
      providerConfig("amphora_approve"); // D3: refuses before anything is claimed
      // F4-4a: the Amphora record and the locator are the PARCEL's.
      const [shipment] = rowsOf(
        await readQuery(sql`
          SELECT sh.method, sh.registration_id, r.amphora_return_id, r.locator
            FROM return_shipments sh
            JOIN parcel_registrations r ON r.id = sh.registration_id AND r.order_id = sh.order_id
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
        return {
          returnId,
          registrationId: String(shipment.registration_id),
          carrierData: { carrier: "CORREOS", carrier_number: locator, carrier_url: correosTrackingUrl(locator) },
        };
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
          registrationId: String(shipment.registration_id),
          trackingAttemptId: commandKey,
          carrierData: { carrier: String(attempt.carrier), carrier_number: String(attempt.locator), carrier_url: String(attempt.carrier_url) },
        };
      }
      throw new FatalError(`a ${shipment.method} shipment is not approved separately (auto_approve at create)`);
    },

    // F4-2 A2: the number is pinned at Amphora — the customer's
    // "tracking confirmed" email, once per attempt, in the SAME transaction as
    // the confirmation (or an operator's adoption of it). The executor that ran
    // this approval starts it after the commit (lib/lifecycle/dispatch.ts);
    // recovery covers a crash in between.
    onConfirmed: (_outcome, guard, request) =>
      request?.trackingAttemptId
        ? [
            sql`INSERT INTO shipment_effects (shipment_id, kind, command_key)
                SELECT ${shipmentId}, 'notify', ${attemptNotifyKey("tracking-confirmed", request.trackingAttemptId)}
                 WHERE ${guard}
                ON CONFLICT (shipment_id, kind, command_key) DO NOTHING`,
          ]
        : [],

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
