import "server-only";
// SELF tracking on attempts (F4-2 §3, rev 2 R3, rev 3 Q6). NOT "use server".
//
// The customer's tracking number, and ops' decision on it, are rows of
// `tracking_attempts` — never `orders.*`. Every writer here is ONE transaction
// under the R3-5 lock order (submission → its shipment → its registration),
// then ONE statement that decides from the rows it locked:
//
//   customer submit  → an attempt `verified` (the carrier said so) with its
//                      `amphora_approve` effect keyed by the attempt id, or
//                      `submitted` with an outbox alert for ops to confirm;
//   ops confirm      → `submitted → verified` (CAS) with the approve effect;
//   ops reject       → `submitted → rejected` (CAS) with the durable
//                      `notify:tracking-rejected:<attempt id>` email effect.
//
// After the commit the caller starts the unplanned-effect executor
// (lib/lifecycle/run.ts startEffectDispatch) and wakes the SELF run; a crash in
// between is lifecycle recovery's (R7). The approve effect's claim guard is the
// ONLY path to Amphora's approve (lib/lifecycle/providers/amphoraApprove.ts).
//
// Q6: a carrier number is claimed by the attempt that verified it — partial
// UNIQUE (carrier, number_key) over `verified|superseded` not released
// (drizzle/0020). A number another attempt holds is never verified again: the
// new attempt stays `submitted` and ops is told (`tracking-in-use`).
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { VerifiedOrderId, VerifiedSubmission } from "@/lib/server/identity";
import type { OpsAlert } from "@/db/opsAlertInsert";
import { noteQueued, opsAlertStatement } from "@/lib/server/opsAlertOutbox";
import { lifecycleMayDispatch } from "@/lib/submissionStates";
import { claimsNumber, everVerified } from "@/lib/trackingAttemptStates";
import { acceptTrackingNumber, canonicalTrackingNumber } from "@/lib/trackingNumber";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/**
 * Another attempt holds this carrier number (Q6). `number` is a LOCATOR
 * (lib/trackingNumber, R4-9); it is compared by its canonical key, exactly
 * what drizzle/0021's generated `number_key` stores — one identity on both sides.
 */
const numberHeld = (carrier: string, number: string, except: SQL = sql`true`) => sql`EXISTS (
  SELECT 1 FROM tracking_attempts held
   WHERE held.carrier = ${carrier} AND held.number_key = ${canonicalTrackingNumber(number)}::text
     AND ${claimsNumber(sql`held`)}
     AND ${except})`;

/** The R3-5 prefix for one submission's SELF shipment and its parcel. */
function selfLocks(orderId: string, submissionId: string): SQL[] {
  return [
    sql`SELECT id FROM return_submissions WHERE id = ${submissionId} AND order_id = ${orderId} FOR UPDATE`,
    sql`SELECT id FROM return_shipments WHERE submission_id = ${submissionId} AND order_id = ${orderId} ORDER BY id FOR UPDATE`,
    sql`SELECT r.id FROM parcel_registrations r
         WHERE r.order_id = ${orderId}
           AND r.id IN (SELECT registration_id FROM return_shipments WHERE submission_id = ${submissionId} AND order_id = ${orderId})
         ORDER BY r.id FOR UPDATE`,
  ];
}

/** A unique index decided a race this transaction lost; nothing was written. */
function lostRace(error: any): "one-open" | "number-claim" | null {
  const code = error?.code ?? error?.cause?.code;
  const constraint = error?.constraint ?? error?.cause?.constraint;
  if (code !== "23505") return null;
  if (constraint === "tracking_attempts_one_open") return "one-open";
  if (constraint === "tracking_attempts_number_claim_uq") return "number-claim";
  return null;
}

/** What an ops alert about one attempt names (17track R4-2: the submit, the cron and the handoffs share the texts). */
export type AttemptFacts = {
  orderId: string;
  submissionId: string;
  attemptId: string;
  orderNumber: string;
  email: string | null;
  carrier: string;
  number: string;
  carrierUrl: string;
  dashboardLink: string;
};

/** Ops must confirm or reject the attempt: the human queue (`self-tracking-to-confirm:<attempt>`). */
export function toConfirmAlert(f: AttemptFacts, why: string): OpsAlert {
  return {
    dedupeKey: `self-tracking-to-confirm:${f.attemptId}`,
    subject: `[returns] SELF TRACKING TO CONFIRM — ${f.orderNumber}`,
    body: [
      `A customer submitted tracking we have not verified with the carrier.`,
      `It is saved but NOT sent to the warehouse until someone confirms it.`,
      ``,
      `Order:      ${f.orderNumber} (id ${f.orderId})`,
      `Submission: ${f.submissionId}`,
      `Attempt:    ${f.attemptId}`,
      `Customer:   ${f.email ?? "(no email)"}`,
      `Carrier:    ${f.carrier}`,
      `Tracking:   ${f.number}`,
      `Link:       ${f.carrierUrl}`,
      `Why:        ${why}`,
      ``,
      `Open the link. If the parcel is real, Confirm it in the dashboard;`,
      `otherwise Reject it and the customer is asked for the right number:`,
      f.dashboardLink,
    ].join("\n"),
  };
}

/** Another attempt holds the number (Q6): `tracking-in-use:<attempt>`. */
export function inUseAlert(f: AttemptFacts): OpsAlert {
  return {
    dedupeKey: `tracking-in-use:${f.attemptId}`,
    subject: `[returns] TRACKING NUMBER ALREADY CLAIMED — ${f.orderNumber}`,
    body: [
      `A customer gave a carrier number another return already holds. It was`,
      `NOT verified; the attempt waits for a human in "Tracking to confirm".`,
      ``,
      `Order:      ${f.orderNumber} (id ${f.orderId})`,
      `Attempt:    ${f.attemptId}`,
      `Carrier:    ${f.carrier}`,
      `Tracking:   ${f.number}`,
    ].join("\n"),
  };
}

/** How long the 17track cron owns an attempt before ops is asked (R2/T2: 72 h, checked every 2 h). */
export const AUTO_CHECK_WINDOW = "72 hours";

export type SubmitAttempt = {
  /** The Amphora carrier code (lib/carriers `code`). */
  carrier: string;
  /** The portal option the customer picked (lib/carriers `id`, 17track R4-1), stored as `carrier_option`. */
  carrierOption: string;
  /** The LOCATOR (lib/trackingNumber `acceptTrackingNumber`, R4-9): stored and pinned as is; its key is the identity. */
  number: string;
  carrierUrl: string;
  /** `carrier:<verifier>` when the carrier itself confirmed the number; null when it did not. */
  verifiedBy: string | null;
  /**
   * 17track R4-2: the option has a proven 17track key, the token is
   * configured, and the submit-time verdict was neither verified nor unknown.
   * Then the attempt is the cron's (`auto_check`, for AUTO_CHECK_WINDOW) and
   * ops is NOT alerted now — the cron's expiry alert replaces it. Ignored when
   * the number is held by another attempt (ops is told that at once).
   */
  autoCheck: boolean;
  /** For ops' alert: why the carrier could not verify it (null when it did). */
  why: string | null;
  orderNumber: string;
  email: string | null;
  dashboardLink: string;
};

export type SubmitOutcome =
  | { kind: "verified"; attemptId: string; approveEffectId: string }
  | { kind: "submitted"; attemptId: string; autoCheck: boolean }
  | { kind: "refused"; reason: "no-active-self-return" | "already-submitted" | "tracking-in-use" | "invalid-tracking" };

/**
 * The customer's tracking for THIS submission (R3: the portal names it, bound
 * by `submissionOf`). Refused, writing nothing, when the submission has no live
 * SELF shipment it may still dispatch for, or that shipment already has an
 * attempt `submitted|verified`.
 */
export async function submitTrackingAttempt(sub: VerifiedSubmission, a: SubmitAttempt): Promise<SubmitOutcome> {
  // R4-9: the writer stores only a locator (acceptTrackingNumber's form); anything else is the
  // caller's bug, refused before a row exists.
  if (acceptTrackingNumber(a.number) !== a.number) return { kind: "refused", reason: "invalid-tracking" };
  const attemptId = crypto.randomUUID();
  const facts: AttemptFacts = {
    orderId: sub.orderId,
    submissionId: sub.id,
    attemptId,
    orderNumber: a.orderNumber,
    email: a.email,
    carrier: a.carrier,
    number: a.number,
    carrierUrl: a.carrierUrl,
    dashboardLink: a.dashboardLink,
  };
  const toConfirm = toConfirmAlert(facts, a.why ?? "the number is held by another return");
  const inUse = inUseAlert(facts);
  const verified = a.verifiedBy !== null;
  // R4-2: the cron's only when it may verify the number at all (not held).
  const auto = sql`(${a.autoCheck && !verified}::boolean AND NOT (SELECT yes FROM held))`;
  const statement = sql`
    WITH target AS (
      SELECT sh.id AS shipment_id
        FROM return_shipments sh
        JOIN return_submissions s ON s.id = sh.submission_id AND s.order_id = sh.order_id
       WHERE sh.submission_id = ${sub.id} AND sh.order_id = ${sub.orderId}
         AND sh.method = 'SELF' AND sh.cancelled_at IS NULL
         AND ${lifecycleMayDispatch(sql`s`)}
    ),
    busy AS (
      SELECT 1 FROM tracking_attempts t JOIN target ON t.shipment_id = target.shipment_id
       WHERE t.state IN ('submitted', 'verified')
    ),
    held AS (SELECT ${numberHeld(a.carrier, a.number)} AS yes),
    ins AS (
      INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_option, carrier_url, source, state, decided_by, decided_at,
                                     auto_check, auto_until)
      SELECT ${attemptId}::uuid, target.shipment_id, ${a.number}, ${a.carrier}, ${a.carrierOption}, ${a.carrierUrl}, 'portal',
             CASE WHEN ${verified} AND NOT (SELECT yes FROM held) THEN 'verified' ELSE 'submitted' END,
             CASE WHEN ${verified} AND NOT (SELECT yes FROM held) THEN ${a.verifiedBy}::text END,
             CASE WHEN ${verified} AND NOT (SELECT yes FROM held) THEN now() END,
             ${auto},
             CASE WHEN ${auto} THEN now() + ${AUTO_CHECK_WINDOW}::interval END
        FROM target
       WHERE NOT EXISTS (SELECT 1 FROM busy)
      RETURNING id, state, shipment_id, auto_check
    ),
    eff AS (
      INSERT INTO shipment_effects (shipment_id, kind, command_key)
      SELECT ins.shipment_id, 'amphora_approve', ins.id::text FROM ins WHERE ins.state = 'verified'
      RETURNING id
    ),
    q1 AS (${opsAlertStatement(toConfirm, sql`EXISTS (SELECT 1 FROM ins WHERE ins.state = 'submitted' AND NOT ins.auto_check)`)}),
    q2 AS (${opsAlertStatement(inUse, sql`EXISTS (SELECT 1 FROM ins WHERE ins.state = 'submitted') AND (SELECT yes FROM held)`)})
    SELECT (SELECT state FROM ins) AS state, (SELECT auto_check FROM ins) AS auto_check, (SELECT id FROM eff) AS effect_id,
           EXISTS (SELECT 1 FROM target) AS active, (SELECT yes FROM held) AS held,
           (SELECT count(*) FROM q1)::int AS q1, (SELECT count(*) FROM q2)::int AS q2`;
  let row: any;
  try {
    const results = await writeDb(sub).transact([...selfLocks(sub.orderId, sub.id), statement]);
    row = (results[results.length - 1] ?? [])[0];
  } catch (error) {
    const lost = lostRace(error);
    if (lost === "one-open") return { kind: "refused", reason: "already-submitted" };
    if (lost === "number-claim") return { kind: "refused", reason: "tracking-in-use" };
    throw error;
  }
  if (Number(row?.q1) > 0) noteQueued(toConfirm);
  if (Number(row?.q2) > 0) noteQueued(inUse);
  if (!row?.state) return { kind: "refused", reason: row?.active ? "already-submitted" : "no-active-self-return" };
  if (row.state === "verified") return { kind: "verified", attemptId, approveEffectId: String(row.effect_id) };
  // Q6: another attempt holds this number — the verification is refused; the
  // attempt stays `submitted` for ops (alerted), never verified twice.
  if (row.held) return { kind: "refused", reason: "tracking-in-use" };
  return { kind: "submitted", attemptId, autoCheck: row.auto_check === true };
}

/** The attempt's submission and shipment, by its id, within the order the caller holds. */
async function attemptOf(orderId: VerifiedOrderId, attemptId: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(attemptId)) return null;
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT t.id, sh.submission_id, sh.id AS shipment_id FROM tracking_attempts t
        JOIN return_shipments sh ON sh.id = t.shipment_id
       WHERE t.id = ${attemptId} AND sh.order_id = ${orderId}`)
  );
  return row ? { submissionId: String(row.submission_id), shipmentId: String(row.shipment_id) } : null;
}

export type ConfirmOutcome =
  | { kind: "confirmed"; submissionId: string; approveEffectId: string }
  | { kind: "refused"; reason: "not-pending" | "tracking-in-use" };
/** The cron's confirmation may also find its deadline passed (R4-10): handed to ops, never verified. */
export type AutomaticConfirmOutcome = ConfirmOutcome | { kind: "refused"; reason: "expired" };

/**
 * 17track R4-2: the cron's confirmation. The CAS also requires `auto_check`
 * (an operator who already decided, or took it over, wins: the cron never
 * re-decides) AND `auto_until > now()` (R4-10: the cron's ownership ends at
 * its deadline, whenever the lookup ran); the correlated 17track item is
 * frozen as `evidence` in the same statement. In the SAME statement, an attempt
 * the cron may no longer decide is handed to ops instead:
 *   - its deadline passed (R4-10): `auto_check = false`, `last_verdict =
 *     'expired'`, alert `self-tracking-unverified:<attempt>` (`expired`) —
 *     never verified, never given an approval;
 *   - its number is held (R4-3): `auto_check = false`, `last_verdict =
 *     'in-use'`, alert `tracking-in-use:<attempt>` (`inUse`).
 */
export type AutomaticConfirm = { evidence: unknown; inUse: OpsAlert; expired: OpsAlert };

/**
 * Ops opened the link and the parcel is real — or the 17track cron saw it at
 * the carrier (`automatic`, decided_by `carrier:track17`): `submitted →
 * verified` by attempt id, with its approve effect — only while it is still
 * `submitted`, its submission may still dispatch, and no other attempt holds
 * the number. Every confirmation ends the cron's ownership (`auto_check = false`).
 */
export async function confirmTrackingAttempt(orderId: VerifiedOrderId, attemptId: string, by: string): Promise<ConfirmOutcome>;
export async function confirmTrackingAttempt(
  orderId: VerifiedOrderId,
  attemptId: string,
  by: string,
  automatic: AutomaticConfirm
): Promise<AutomaticConfirmOutcome>;
export async function confirmTrackingAttempt(
  orderId: VerifiedOrderId,
  attemptId: string,
  by: string,
  automatic?: AutomaticConfirm
): Promise<AutomaticConfirmOutcome> {
  const found = await attemptOf(orderId, attemptId);
  if (!found) return { kind: "refused", reason: "not-pending" };
  const isAuto = automatic !== undefined;
  const evidence = isAuto ? JSON.stringify(automatic.evidence ?? null) : null;
  const statement = sql`
    WITH me AS (SELECT carrier, number_key FROM tracking_attempts WHERE id = ${attemptId}),
    held AS (
      SELECT EXISTS (SELECT 1 FROM tracking_attempts h, me
                      WHERE h.carrier = me.carrier AND h.number_key = me.number_key
                        AND ${claimsNumber(sql`h`)}
                        AND h.id <> ${attemptId}) AS yes
    ),
    upd AS (
      UPDATE tracking_attempts t
         SET state = 'verified', decided_by = ${by}, decided_at = now(), auto_check = false,
             evidence = CASE WHEN ${isAuto} THEN ${evidence}::jsonb ELSE t.evidence END,
             last_check_at = CASE WHEN ${isAuto} THEN now() ELSE t.last_check_at END,
             last_verdict = CASE WHEN ${isAuto} THEN 'verified' ELSE t.last_verdict END
        FROM return_shipments sh, return_submissions s
       WHERE t.id = ${attemptId} AND t.state = 'submitted' AND (NOT ${isAuto} OR (t.auto_check AND t.auto_until > now()))
         AND sh.id = t.shipment_id AND sh.order_id = ${orderId} AND sh.cancelled_at IS NULL
         AND s.id = sh.submission_id AND s.order_id = sh.order_id AND ${lifecycleMayDispatch(sql`s`)}
         AND NOT (SELECT yes FROM held)
      RETURNING t.id, t.shipment_id
    ),
    eff AS (
      INSERT INTO shipment_effects (shipment_id, kind, command_key)
      SELECT upd.shipment_id, 'amphora_approve', upd.id::text FROM upd
      RETURNING id
    ),
    expire AS (
      UPDATE tracking_attempts t
         SET auto_check = false, last_verdict = 'expired'
       WHERE t.id = ${attemptId} AND ${isAuto} AND t.state = 'submitted' AND t.auto_check
         AND t.auto_until <= now()
      RETURNING t.id
    ),
    inuse AS (
      UPDATE tracking_attempts t
         SET auto_check = false, last_check_at = now(), last_verdict = 'in-use'
       WHERE t.id = ${attemptId} AND ${isAuto} AND t.state = 'submitted' AND t.auto_check
         AND t.auto_until > now() AND (SELECT yes FROM held)
      RETURNING t.id
    ),
    al AS (${isAuto ? opsAlertStatement(automatic.inUse, sql`EXISTS (SELECT 1 FROM inuse)`) : sql`SELECT NULL::uuid AS id WHERE false`}),
    ex AS (${isAuto ? opsAlertStatement(automatic.expired, sql`EXISTS (SELECT 1 FROM expire)`) : sql`SELECT NULL::uuid AS id WHERE false`})
    SELECT (SELECT id FROM eff) AS effect_id, (SELECT yes FROM held) AS held, EXISTS (SELECT 1 FROM expire) AS expired,
           (SELECT count(*) FROM al)::int AS alerted, (SELECT count(*) FROM ex)::int AS expiry_alerted`;
  let row: any;
  try {
    const results = await writeDb(orderId).transact([...selfLocks(orderId, found.submissionId), statement]);
    row = (results[results.length - 1] ?? [])[0];
  } catch (error) {
    if (lostRace(error) !== "number-claim") throw error;
    // The claim index decided a race this confirmation lost (another attempt
    // verified the number first): nothing was written. The cron's attempt is
    // ops' now — one statement, with its alert (R4-3).
    if (isAuto) await handOffAttempt(orderId, attemptId, "in-use", automatic.inUse);
    return { kind: "refused", reason: "tracking-in-use" };
  }
  if (isAuto && Number(row?.alerted) > 0) noteQueued(automatic.inUse);
  if (isAuto && Number(row?.expiry_alerted) > 0) noteQueued(automatic.expired);
  if (row?.effect_id) return { kind: "confirmed", submissionId: found.submissionId, approveEffectId: String(row.effect_id) };
  if (row?.expired === true || row?.expired === "t") return { kind: "refused", reason: "expired" };
  return { kind: "refused", reason: row?.held ? "tracking-in-use" : "not-pending" };
}

/**
 * 17track R4-4/R4-5/R4-8: the cron gives an attempt it owns to ops — one
 * statement under the R3-5 locks: `auto_check = false`, `last_verdict`, and
 * the alert that puts it in ops' queue, only if the cron still owned it
 * (`auto_check AND state = 'submitted'`). True when this call handed it off.
 */
export async function handOffAttempt(
  orderId: VerifiedOrderId,
  attemptId: string,
  verdict: string,
  alert: OpsAlert,
  checked = true
): Promise<boolean> {
  const found = await attemptOf(orderId, attemptId);
  if (!found) return false;
  const results = await writeDb(orderId).transact([
    ...selfLocks(orderId, found.submissionId),
    sql`
      WITH upd AS (
        UPDATE tracking_attempts t
           SET auto_check = false, last_verdict = ${verdict},
               last_check_at = CASE WHEN ${checked} THEN now() ELSE t.last_check_at END
         WHERE t.id = ${attemptId} AND t.state = 'submitted' AND t.auto_check
        RETURNING t.id
      ),
      al AS (${opsAlertStatement(alert, sql`EXISTS (SELECT 1 FROM upd)`)})
      SELECT (SELECT count(*) FROM upd)::int AS handed, (SELECT count(*) FROM al)::int AS alerted`,
  ]);
  const row = (results[results.length - 1] ?? [])[0];
  if (Number(row?.alerted) > 0) noteQueued(alert);
  return Number(row?.handed) === 1;
}

/** 17track R4-5: an unreadable check — stamped, nothing else (the cron keeps it). */
export async function stampAttemptCheck(orderId: VerifiedOrderId, attemptId: string, verdict: string): Promise<boolean> {
  const rows = rowsOf(
    await writeDb(orderId).execute(sql`
      UPDATE tracking_attempts SET last_check_at = now(), last_verdict = ${verdict}
       WHERE id = ${attemptId} AND state = 'submitted' AND auto_check
      RETURNING id`)
  );
  return rows.length === 1;
}

/** 17track R4-4: 17track holds the number (accepted, or already registered). */
export async function markAttemptRegistered(orderId: VerifiedOrderId, attemptId: string): Promise<boolean> {
  const rows = rowsOf(
    await writeDb(orderId).execute(sql`
      UPDATE tracking_attempts SET registered_at = now()
       WHERE id = ${attemptId} AND state = 'submitted' AND auto_check AND registered_at IS NULL
      RETURNING id`)
  );
  return rows.length === 1;
}

export type RejectOutcome = { kind: "rejected"; notifyEffectId: string } | { kind: "refused"; reason: "not-pending" };

/**
 * Ops says the number is not a real parcel: `submitted → rejected` by attempt
 * id, with the customer's email as a durable effect (`tracking-rejected:<id>`).
 * The customer may then submit a new attempt. Amphora was never told.
 */
export async function rejectTrackingAttempt(orderId: VerifiedOrderId, attemptId: string, admin: string): Promise<RejectOutcome> {
  const found = await attemptOf(orderId, attemptId);
  if (!found) return { kind: "refused", reason: "not-pending" };
  const statement = sql`
    WITH upd AS (
      UPDATE tracking_attempts t
         SET state = 'rejected', decided_by = ${admin}, decided_at = now(), auto_check = false
        FROM return_shipments sh
       WHERE t.id = ${attemptId} AND t.state = 'submitted'
         AND sh.id = t.shipment_id AND sh.order_id = ${orderId}
      RETURNING t.id, t.shipment_id
    ),
    eff AS (
      INSERT INTO shipment_effects (shipment_id, kind, command_key)
      SELECT upd.shipment_id, 'notify', 'tracking-rejected:' || upd.id::text FROM upd
      RETURNING id
    )
    SELECT (SELECT id FROM eff) AS effect_id`;
  const results = await writeDb(orderId).transact([...selfLocks(orderId, found.submissionId), statement]);
  const row = (results[results.length - 1] ?? [])[0];
  return row?.effect_id ? { kind: "rejected", notifyEffectId: String(row.effect_id) } : { kind: "refused", reason: "not-pending" };
}

/**
 * Release a carrier number's claim (Q6), audited: only by
 * `registration-ops release-number`. The attempt's state is unchanged.
 */
export async function releaseTrackingNumber(
  orderId: VerifiedOrderId,
  attemptId: string,
  by: string,
  evidence: string
): Promise<boolean> {
  const found = await attemptOf(orderId, attemptId);
  if (!found) return false;
  const results = await writeDb(orderId).transact([
    ...selfLocks(orderId, found.submissionId),
    sql`
      UPDATE tracking_attempts SET number_released_at = now(), number_released_by = ${by}, number_release_evidence = ${evidence}
       WHERE id = ${attemptId} AND number_released_at IS NULL AND ${everVerified(sql`tracking_attempts`)}
      RETURNING id`,
  ]);
  return (results[results.length - 1] ?? []).length === 1;
}

/** What the order page shows for a SELF submission's tracking (§3, R3). */
export type SelfTrackingState = { submissionId: string; state: "awaiting" | "pending" | "verified" };

/**
 * The order's live SELF submissions and where their tracking stands, from the
 * attempts — never `orders.*`: `awaiting` (no attempt `submitted|verified`),
 * `pending` (one `submitted`, ops to confirm), `verified`.
 */
export async function selfTrackingStates(orderId: string): Promise<SelfTrackingState[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT s.id,
             CASE WHEN EXISTS (SELECT 1 FROM tracking_attempts t WHERE t.shipment_id = sh.id AND t.state = 'verified') THEN 'verified'
                  WHEN EXISTS (SELECT 1 FROM tracking_attempts t WHERE t.shipment_id = sh.id AND t.state = 'submitted') THEN 'pending'
                  ELSE 'awaiting' END AS state
        FROM return_submissions s
        JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
       WHERE s.order_id = ${orderId} AND sh.method = 'SELF' AND sh.cancelled_at IS NULL
         AND ${lifecycleMayDispatch(sql`s`)}
       ORDER BY s.created_at, s.id`)
  ).map((r) => ({ submissionId: String(r.id), state: r.state as SelfTrackingState["state"] }));
}

/** Ops' panel: attempts `submitted`, with their shipment, parcel and order for display. */
export async function selfTrackingToConfirm() {
  return rowsOf(
    await readQuery(sql`
      SELECT t.id AS attempt_id, t.locator, t.carrier, t.carrier_url, t.submitted_at, t.auto_check, t.auto_until,
             sh.submission_id, sh.registration_id, o.id AS order_id, o.order_number, o.email
        FROM tracking_attempts t
        JOIN return_shipments sh ON sh.id = t.shipment_id
        JOIN orders o ON o.id = sh.order_id
       WHERE t.state = 'submitted'
       ORDER BY t.submitted_at, t.id`)
  ).map((r) => ({
    attemptId: String(r.attempt_id),
    orderId: String(r.order_id),
    orderNumber: String(r.order_number),
    email: r.email ?? null,
    carrier: String(r.carrier),
    locator: String(r.locator),
    carrierUrl: String(r.carrier_url),
    submissionId: String(r.submission_id),
    /** 17track R4-5: the cron still owns it — checking automatically until then (ops may still decide early). */
    autoUntil: r.auto_check === true && r.auto_until ? new Date(r.auto_until).toISOString() : null,
  }));
}
