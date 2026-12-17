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
import { Budget } from "@/lib/budget";
import { approveAmphoraReturn, getAmphoraReturnsByIds, type AmphoraCarrierData, type AmphoraReturn } from "@/lib/server/amphora";
import { STATUS_RANK } from "@/lib/registrationFacts";
import { changeKey, collectionApproveKey } from "@/lib/methodChange/keys";
import { approveConfirmedStatement } from "@/lib/methodChange/outcomes";
import { DOMESTIC_APPROVAL_KEY } from "@/lib/lifecycle/lanes";
import { sameTrackingNumber } from "@/lib/trackingNumber";
import { amphoraEvidence, classifyAmphoraError } from "./amphoraCreate";
import { correlate, describeIncomplete } from "@/lib/server/amphoraIdentity";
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
  /** Null only for a method change's collection (C4): Amphora assigns the carrier and collects. */
  carrierData: AmphoraCarrierData | null;
  /** The parcel prepared for: the claim approves only while it is still this shipment's (Codex F9). */
  registrationId: string;
  /** SELF only: the verified tracking attempt the carrier data came from. */
  trackingAttemptId?: string;
  /** Change-method C4: the change whose collection this approves (`collection:<id>`), frozen with its target. */
  methodChangeId?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Amphora holds this return approved: pinned to OUR carrier number, or — for a
 * method change's collection, which sends none (R2-8) — approved at all
 * (`internal_status` ranked APROVED or later on the frozen id).
 */
async function approvedWithOurs(request: AmphoraApproveRequest) {
  const ret = (await readReturn(request.returnId)) ?? undefined;
  return { ret, ours: !!ret && approvedAsRequested(ret, request) };
}

/**
 * The return Amphora holds under this id, by one complete by-id read (unique
 * by id), or null when the complete read does not list it. A failed read
 * throws its typed failure (lib/server/amphoraListing.ts).
 */
async function readReturn(returnId: string) {
  const read = await getAmphoraReturnsByIds([returnId], { caller: "lifecycle-amphora-approve", budget: Budget.of(PROVIDER_TIMEOUT_MS) });
  return read.find((r) => r.id === returnId) ?? null;
}

function approvedAsRequested(ret: Pick<AmphoraReturn, "id" | "internal_status" | "carrier_number">, request: AmphoraApproveRequest): boolean {
  if (ret.id !== request.returnId) return false;
  if (request.carrierData === null) return (STATUS_RANK[String(ret.internal_status).toUpperCase()] ?? 0) >= STATUS_RANK.APROVED;
  return ret.internal_status !== "PENDING" && sameTrackingNumber(ret.carrier_number, request.carrierData.carrier_number);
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
  if (request?.methodChangeId !== undefined) return collectionClaimGuard(commandKey, request);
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
 * Change-method C4 / R2-8: a change's physical send (its collection approve,
 * its pickup ticket) goes only while the change that owns it (the effect's
 * `method_change_id`) is in `state` and its frozen target still stands: this
 * AMPHORA shipment is the sole live member of the frozen parcel, which is
 * live and still holds the frozen Amphora return. Over the claim's `sh` and `e`.
 */
export function changeTargetHolds(request: { methodChangeId?: string; registrationId: string; returnId: string }, state: string): SQL {
  const changeId = request.methodChangeId ?? "";
  if (!UUID.test(changeId) || !UUID.test(request.registrationId ?? "")) return sql`false`;
  const reg = request.registrationId;
  return sql`e.method_change_id = ${changeId}::uuid
             AND sh.method = 'AMPHORA' AND sh.cancelled_at IS NULL AND sh.registration_id = ${reg}::uuid
             AND EXISTS (SELECT 1 FROM method_changes mc
                          WHERE mc.id = ${changeId}::uuid AND mc.state = ${state} AND mc.shipment_id = sh.id
                            AND mc.registration_id = ${reg}::uuid AND mc.amphora_return_id = ${request.returnId})
             AND EXISTS (SELECT 1 FROM parcel_registrations r
                          WHERE r.id = ${reg}::uuid AND r.order_id = sh.order_id AND r.state = 'live'
                            AND r.amphora_return_id = ${request.returnId})
             AND NOT EXISTS (SELECT 1 FROM return_shipments o
                              WHERE o.registration_id = ${reg}::uuid AND o.id <> sh.id AND o.cancelled_at IS NULL)`;
}

function collectionClaimGuard(commandKey: string, request: AmphoraApproveRequest): { holds: SQL; reason: string } {
  const reason = "the method change is no longer committed, or its frozen parcel or Amphora return changed";
  if (request.carrierData !== null || commandKey !== collectionApproveKey(request.methodChangeId ?? "")) return { holds: sql`false`, reason };
  return { holds: changeTargetHolds(request, "committed"), reason };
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

  /**
   * C4 / R2-8: the frozen request of change `changeId`'s collection approve —
   * its frozen parcel and Amphora return, no carrier data. Refused (never
   * sent) unless the change is `committed` and Amphora's record of that id is
   * still PENDING.
   */
  async function prepareCollection(changeId: string): Promise<AmphoraApproveRequest> {
    if (commandKey !== collectionApproveKey(changeId)) throw new FatalError(`${commandKey} is not change ${changeId}'s approve`);
    const [change] = rowsOf(
      await readQuery(sql`
        SELECT mc.state, mc.shipment_id, mc.registration_id, mc.amphora_return_id FROM method_changes mc
         WHERE mc.id = ${changeId}::uuid AND mc.submission_id = ${submissionId} AND mc.order_id = ${orderId}`)
    );
    if (!change) throw new FatalError(`method change ${changeId} is not submission ${submissionId}'s`);
    if (String(change.shipment_id) !== shipmentId) throw new FatalError(`method change ${changeId} froze another shipment`);
    if (change.state !== "committed") throw new FatalError(`method change ${changeId} is ${change.state}, not committed`);
    const returnId = String(change.amphora_return_id);
    const held = await readReturn(returnId);
    if (!held || String(held.internal_status).toUpperCase() !== "PENDING") {
      throw new FatalError(`Amphora holds ${returnId} as ${held?.internal_status ?? "nothing"}, not PENDING: no collection approve`);
    }
    return { returnId, registrationId: String(change.registration_id), methodChangeId: changeId, carrierData: null };
  }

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
      // Change-method C4: the effect's OWN row says whether a change owns it.
      const [owner] = rowsOf(
        await readQuery(sql`
          SELECT e.method_change_id FROM shipment_effects e
            JOIN return_shipments sh ON sh.id = e.shipment_id
           WHERE e.shipment_id = ${shipmentId} AND e.kind = 'amphora_approve' AND e.command_key = ${commandKey}
             AND sh.submission_id = ${submissionId} AND sh.order_id = ${orderId}`)
      );
      if (owner?.method_change_id) return prepareCollection(String(owner.method_change_id));
      if (changeKey(commandKey)) throw new FatalError(`${commandKey} is a method change's key on an effect no change owns`);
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
    onConfirmed: (outcome, guard, request) =>
      request?.methodChangeId
        ? [
            approveConfirmedStatement(request.methodChangeId, guard),
            // cm-plan N1 R3-c: the approve's read-back is the parcel's recorded
            // Amphora status (first ranked step only: the refresh owns it after),
            // which the change's collection ask reads (`collectible`).
            sql`UPDATE parcel_registrations r
                   SET status = 'APROVED', fact_version = r.fact_version + 1
                 WHERE r.id = ${request.registrationId}::uuid AND r.amphora_return_id = ${request.returnId}
                   AND (r.status IS NULL OR r.status = 'PENDING')
                   AND ${String((outcome.evidence as any)?.status ?? "").toUpperCase() === "APROVED"}::boolean
                   AND ${guard}`,
          ]
        : request?.trackingAttemptId
        ? [
            sql`INSERT INTO shipment_effects (shipment_id, kind, command_key)
                SELECT ${shipmentId}, 'notify', ${attemptNotifyKey("tracking-confirmed", request.trackingAttemptId)}
                 WHERE ${guard}
                ON CONFLICT (shipment_id, kind, command_key) DO NOTHING`,
          ]
        : [],

    async dispatch(request): Promise<DispatchOutcome> {
      try {
        const ret = await approveAmphoraReturn(request.returnId, request.carrierData ?? undefined, { timeout: PROVIDER_TIMEOUT_MS });
        // R1-A5 / R2-8: a 2xx is confirmed only by evidence of THE requested
        // approval — Amphora's record of the frozen id, approved, pinned to
        // our carrier number (or, for a change's collection, ranked APROVED or
        // later): the one validator `approvedAsRequested`. An answer without
        // it (another id, PENDING, another number, no record) decides nothing:
        // the engine's reconcile reads the return back by id, same validator.
        if (ret && approvedAsRequested(ret, request)) {
          return { kind: "confirmed", externalId: request.returnId, evidence: amphoraEvidence(ret) };
        }
        return {
          kind: "ambiguous",
          reason: `Amphora answered the approve of ${request.returnId} without evidence of it (${ret ? `${ret.id ?? "no id"}, ${ret.internal_status ?? "no status"}, carrier_number ${ret.carrier_number ?? "none"}` : "no record"})`,
          evidence: ret ? amphoraEvidence(ret) : null,
        };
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

    /**
     * R1-A5: an operator's `--confirmed <id>` is checked against the FROZEN
     * request — the same return id, and Amphora's record of it approved as
     * requested (our carrier number for this attempt; ranked APROVED or later
     * for a change's collection) by a read, never a send. Anything else is
     * refused (a FatalError: the effect is unknown again). A failed read
     * throws (Workflow retries the read).
     */
    async adopt(returnId, request) {
      if (returnId !== request.returnId) {
        throw new FatalError(`the approval is of Amphora return ${request.returnId}, not ${returnId}`);
      }
      const ret = await readReturn(request.returnId);
      if (!ret) throw new FatalError(`Amphora holds no return ${request.returnId}`);
      if (!approvedAsRequested(ret, request)) {
        throw new FatalError(
          `Amphora's return ${request.returnId} is not approved as requested (${ret.internal_status ?? "no status"}, carrier_number ${ret.carrier_number ?? "none"}${request.carrierData ? `, requested ${request.carrierData.carrier_number}` : ""})`
        );
      }
      return { externalId: request.returnId, evidence: { ...amphoraEvidence(ret), readBack: true } };
    },

    // B4 (D6-A): the read by the FROZEN id is typed — exactly that record
    // (the reader refuses two records sharing an id), nothing, or incomplete —
    // and the approval state is still checked on it (pinned to OUR number, or
    // ranked APROVED or later for a change's collection).
    async reconcile(row): Promise<ReconcileOutcome> {
      const request = row.request as AmphoraApproveRequest;
      const c = await correlate(
        () => getAmphoraReturnsByIds([request.returnId], { caller: "lifecycle-amphora-approve", budget: Budget.of(PROVIDER_TIMEOUT_MS) }),
        (r) => r.id === request.returnId,
        (r) => String(r.id)
      );
      if (c.kind === "incomplete") return { kind: "incomplete", reason: describeIncomplete(c.failure) };
      if (c.kind === "ambiguous") throw new Error(`a by-id read listed ${c.providerIds.length} records for ${request.returnId}`); // the reader forbids it
      if (c.kind === "one" && approvedAsRequested(c.record, request)) {
        return { kind: "confirmed", externalId: c.record.id, evidence: { ...amphoraEvidence(c.record), readBack: true } };
      }
      return { kind: "absent" };
    },
  };
}
