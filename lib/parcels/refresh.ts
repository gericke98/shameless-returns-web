import "server-only";
// The ONE writer of a parcel registration's Amphora facts (F4-3 §7; rev 2 R1,
// R8; rev 3 Q4): status, exception, tracking, the received count, and the
// milestone emails those facts first reach.
//
// Primitive: optimistic concurrency control on `fact_version` — not a lock
// held across the provider call (Neon HTTP cannot hold one, and a row lock
// held for up to 10 s would block cancellation and admission):
//   (1) read the registration's facts and `fact_version` = v;
//   (2) GET /returns?ids=<stored amphora_return_id> under the caller's budget;
//   (3) ONE statement, under the observer locks (R3-5: frozen member
//       submissions → their shipments → the registration), writes the facts
//       only WHERE fact_version = v, setting v + 1, and inserts — in the same
//       statement, so only if the write landed — the milestone effects, the
//       terminal-conflict investigation and the incident alert.
// A lost CAS is `stale-observation`: nothing written, no retry — whoever
// committed between our read of v and our write fetched after we started,
// so stored facts never move to an older fetch.
//
// Every runtime path that learns Amphora facts is a TRIGGER for this: the
// webhook (its payload ignored but for the id), amphora-sync, the receipt
// shortfall sweep and auto-approve's observation. `orders.*` is never written.
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import { Budget } from "@/lib/budget";
import { describeError } from "@/lib/describeError";
import { parseAmphoraStamp } from "@/lib/autoApproveGate";
import { decideFacts, UNKNOWN_CARRIER, type FactDecision } from "@/lib/registrationFacts";
import { collectionClaimable } from "@/lib/parcels/collectionFact";
import { getAmphoraReturnsByIds } from "@/lib/server/amphora";
import { registrationUncontested } from "@/lib/server/amphoraIdentity";
import { AmphoraReadFailed, type ListedReturn, type ListingFailure } from "@/lib/server/amphoraListing";
import type { WriteCapability } from "@/lib/server/identity";
import { noteQueued, opsAlertStatement } from "@/lib/server/opsAlertOutbox";
import { claimsNumber } from "@/lib/trackingAttemptStates";
import { acceptTrackingNumber, canonicalTrackingNumber, sameTrackingNumber } from "@/lib/trackingNumber";
import { MEMBERSHIP_CHANGED, registrationLocks, registrationMembers, withFrozenMembers } from "./locks";
import { countAuthority, investigationStatement, observeCount, type CountObservation, type InvestigationCause } from "./receipt";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type RefreshOutcome =
  | {
      kind: "refreshed";
      registrationId: string;
      orderId: string;
      /** The read the facts were written from (callers decide from the same read). */
      record: ListedReturn;
      observation: CountObservation;
      decision: FactDecision;
      /** Effect rows this refresh inserted (milestones, incident) — to dispatch after commit. */
      effects: string[];
      /** T8: the verified SELF attempt Amphora's number superseded in this write, if any. */
      superseded: { attemptId: string; by: string; byState: "verified" | "submitted" } | null;
    }
  | { kind: "stale-observation"; registrationId: string; orderId: string }
  /**
   * T8 / Q6: the override's number was claimed by another attempt that
   * committed while this write waited on the claim index — nothing written,
   * no retry; the next refresh decides against the committed claim.
   */
  | { kind: "number-claim-lost"; registrationId: string; orderId: string }
  | { kind: typeof MEMBERSHIP_CHANGED; registrationId: string; orderId: string }
  /**
   * R1-A4 (D6-A): an undecided provider identity conflict is recorded against
   * the parcel — the read may be another record's, so no fact, status,
   * milestone or count of it is written. Decided under the parcel's locks, in
   * the write's own statement. The conflict row is the disposition; an
   * operator decides it (scripts/resolve-identity-conflict.ts).
   */
  | { kind: "contested"; registrationId: string; orderId: string }
  | { kind: "absent"; registrationId: string; orderId: string; amphoraReturnId: string }
  /**
   * The by-id read failed, so nothing is known about the record — never
   * `absent`, which only a COMPLETE read can prove. `failure` is the reader's
   * typed failure (budget-exhausted or provider-unreadable); null when the
   * read threw anything else.
   */
  | { kind: "unreadable"; registrationId: string; orderId: string; error: string; failure: ListingFailure | null }
  /**
   * Nothing to read: `missing` (no such registration), `not-live` (cancelled
   * or superseded since the caller chose it), `no-amphora-id` (live, but no
   * Amphora return stored — F2: an investigation for a payer, never a basis).
   */
  | { kind: "not-refreshable"; registrationId: string; reason: "missing" | "not-live" | "no-amphora-id"; why: string };

/** A registration's stored facts, read before the provider call (the CAS's `fact_version`). */
export type Stored = {
  id: string;
  orderId: string;
  amphoraReturnId: string | null;
  state: string;
  factVersion: number;
  status: string | null;
  statusException: string | null;
  providerStatus: string | null;
  locator: string | null;
  /** K3: lib/parcels/collectionFact.ts, read with the facts. */
  collectionClaimable: boolean;
  /**
   * T8: the verified tracking attempt of the parcel's live SELF shipment, as
   * read before the provider call. The supersession is decided again under
   * the locks, bound to THIS attempt id (still verified, number still
   * different); `liveShipments` > 1 is a shared parcel (K6).
   */
  verifiedAttempt: { id: string; locator: string; carrier: string } | null;
  liveShipments: number;
};

async function storedFacts(ids: readonly string[]): Promise<Map<string, Stored>> {
  if (ids.length === 0) return new Map();
  const list = sql`${`{${ids.join(",")}}`}::uuid[]`;
  const rows = rowsOf(
    await readQuery(sql`
      SELECT r.id, r.order_id, r.amphora_return_id, r.state, r.fact_version, r.status, r.status_exception, r.provider_status,
             r.locator, ${collectionClaimable(sql`r`)} AS collection_claimable, va.id AS attempt_id, va.locator AS attempt_locator, va.carrier AS attempt_carrier,
             (SELECT count(*) FROM return_shipments x
               WHERE x.registration_id = r.id AND x.order_id = r.order_id AND x.cancelled_at IS NULL)::int AS live_shipments
        FROM parcel_registrations r
        LEFT JOIN LATERAL (
          SELECT t.id, t.locator, t.carrier FROM tracking_attempts t
            JOIN return_shipments sh ON sh.id = t.shipment_id
           WHERE sh.registration_id = r.id AND sh.order_id = r.order_id AND sh.cancelled_at IS NULL
             AND sh.method = 'SELF' AND t.state = 'verified'
           ORDER BY t.id LIMIT 1
        ) va ON true
       WHERE r.id = ANY (${list})`)
  );
  return new Map(
    rows.map((r) => [
      String(r.id),
      {
        id: String(r.id),
        orderId: String(r.order_id),
        amphoraReturnId: r.amphora_return_id ? String(r.amphora_return_id) : null,
        state: String(r.state),
        factVersion: Number(r.fact_version),
        status: r.status ?? null,
        statusException: r.status_exception ?? null,
        providerStatus: r.provider_status ?? null,
        locator: r.locator ?? null,
        collectionClaimable: r.collection_claimable === true,
        verifiedAttempt: r.attempt_id
          ? { id: String(r.attempt_id), locator: String(r.attempt_locator), carrier: String(r.attempt_carrier) }
          : null,
        liveShipments: Number(r.live_shipments ?? 0),
      },
    ])
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * F4 cutover R2-3 / D3-A: what one by-id Amphora read says about one
 * registration, BEFORE anything is decided or written. `read` carries the
 * stored facts (and their `fact_version`) read before the call and the
 * record; every other kind is already the registration's refresh outcome.
 */
export type Evidence =
  | { kind: "read"; registrationId: string; orderId: string; stored: Stored; record: ListedReturn }
  | Extract<RefreshOutcome, { kind: "absent" | "unreadable" | "not-refreshable" }>;

/**
 * Fetch the evidence for these registrations: one complete by-id read per
 * 50 under the caller's budget. READ ONLY — a manual dry run calls this and
 * nothing else of the observer. Every id gets an evidence, in input order.
 */
export async function fetchEvidence(ids: readonly string[], budget: Budget): Promise<Evidence[]> {
  const valid = ids.filter((id) => UUID.test(id));
  const stored = await storedFacts(valid);
  const out = new Map<string, Evidence>();
  const readable: Stored[] = [];
  for (const id of ids) {
    const s = stored.get(id);
    if (!s) out.set(id, { kind: "not-refreshable", registrationId: id, reason: "missing", why: "no such registration" });
    else if (s.state !== "live") out.set(id, { kind: "not-refreshable", registrationId: id, reason: "not-live", why: `registration is ${s.state}` });
    else if (!s.amphoraReturnId) out.set(id, { kind: "not-refreshable", registrationId: id, reason: "no-amphora-id", why: "no Amphora return stored" });
    else readable.push(s);
  }

  for (let i = 0; i < readable.length; i += 50) {
    const page = readable.slice(i, i + 50);
    let records: Map<string, ListedReturn>;
    try {
      // One complete by-id read under the caller's total budget: every page,
      // or a thrown typed failure. Records are unique by id.
      const read = await getAmphoraReturnsByIds(
        page.map((s) => s.amphoraReturnId!),
        { caller: "parcel-refresh", budget }
      );
      records = new Map(read.map((r) => [r.id, r]));
    } catch (error) {
      const failure = error instanceof AmphoraReadFailed ? error.failure : null;
      for (const s of page) out.set(s.id, { kind: "unreadable", registrationId: s.id, orderId: s.orderId, error: describeError(error), failure });
      continue;
    }
    for (const s of page) {
      const record = records.get(s.amphoraReturnId!);
      if (!record) {
        out.set(s.id, { kind: "absent", registrationId: s.id, orderId: s.orderId, amphoraReturnId: s.amphoraReturnId! });
        continue;
      }
      out.set(s.id, { kind: "read", registrationId: s.id, orderId: s.orderId, stored: s, record });
    }
  }
  return ids.map((id) => out.get(id)!);
}

/**
 * Refresh these registrations from Amphora: fetch the evidence, observe each
 * read, persist each decision by its own CAS. Never throws for one parcel's
 * failure — every id gets an outcome, in input order.
 */
export async function refreshRegistrations(
  job: WriteCapability,
  ids: readonly string[],
  budget: Budget
): Promise<RefreshOutcome[]> {
  const evidence = await fetchEvidence(ids, budget);
  const out: RefreshOutcome[] = [];
  for (const e of evidence) out.push(e.kind === "read" ? await persistObservation(job, observe(e.stored, e.record)) : e);
  return out;
}

/**
 * cm-plan Q4: an Amphora read made EARLIER (the collection cutover's census),
 * written through the same CAS as any refresh: `observed.factVersion` is the
 * version read BEFORE that Amphora call, so a refresh that committed since
 * (it fetched later) wins — `stale-observation`, nothing written. The
 * observation must be of the return the parcel still stores.
 */
export async function writeObservedFacts(
  job: WriteCapability,
  registrationId: string,
  observed: { factVersion: number; record: ListedReturn }
): Promise<RefreshOutcome> {
  const s = (await storedFacts([registrationId])).get(registrationId);
  if (!s) return { kind: "not-refreshable", registrationId, reason: "missing", why: "no such registration" };
  if (s.state !== "live") return { kind: "not-refreshable", registrationId, reason: "not-live", why: `registration is ${s.state}` };
  if (!s.amphoraReturnId) return { kind: "not-refreshable", registrationId, reason: "no-amphora-id", why: "no Amphora return stored" };
  if (s.amphoraReturnId !== String(observed.record.id ?? "") || s.factVersion !== observed.factVersion) {
    return { kind: "stale-observation", registrationId, orderId: s.orderId };
  }
  return persistObservation(job, observe(s, observed.record));
}

/** The read-back's explicit order id ("SHP <n>"), trimmed; null when it names none. */
const orderIdOf = (record: ListedReturn): string | null => String(record.order_id ?? "").trim() || null;

/** One registration (the webhook's trigger). */
export async function refreshRegistration(job: WriteCapability, id: string, budget: Budget): Promise<RefreshOutcome> {
  const [outcome] = await refreshRegistrations(job, [id], budget);
  return outcome;
}

/**
 * F4 cutover R2-3 / D3-A: everything one read decides about a registration —
 * pure (no db, no network; the new attempt id and the clock are passed in).
 * `persistObservation` writes exactly this; a dry run projects `projection`
 * (the eligibility-relevant facts) without writing (lib/parcels/receipt.ts
 * projectStoredFacts / projectedCoverage).
 */
export type Observation = ReturnType<typeof observe>;

export function observe(
  s: Stored,
  record: ListedReturn,
  ctx: { newId?: () => string; now?: () => Date } = {}
) {
  const newId = ctx.newId ?? (() => crypto.randomUUID());
  const now = ctx.now ?? (() => new Date());
  const decision = decideFacts(
    {
      status: s.status,
      statusException: s.statusException,
      providerStatus: s.providerStatus,
      locator: s.locator,
      factVersion: s.factVersion,
      collectionClaimable: s.collectionClaimable,
    },
    { status: record.internal_status, carrier: record.carrier, carrierNumber: record.carrier_number, carrierUrl: record.carrier_url }
  );
  const observation = observeCount(record);
  // D6: a read whose status was refused (stale, conflicting) stores no count
  // and no receipt time — the stored facts never mix two reads' answers.
  const items = decision.countWritable && observation.kind === "counted" ? JSON.stringify(observation.items) : null;
  // R1-A1: what this read says about the count NOW — recorded whenever the
  // read is authoritative (D6), counted or not, so an older count never
  // stands in for a read that carried none.
  const count = decision.countWritable ? countAuthority(observation) : null;
  const receivedMs = decision.countWritable ? parseAmphoraStamp(record.time_received) : null;
  const receivedAt = receivedMs === null ? null : new Date(receivedMs).toISOString();
  const exceptionWrite = decision.exception !== undefined;
  const providerStatusWrite = decision.providerStatus !== undefined;
  const t = decision.tracking;
  const keys = `{${decision.notify.map((k) => `"${k}"`).join(",")}}`;

  const incidentAlert = decision.incident
    ? {
        dedupeKey: `registration-incident:${s.id}:${s.factVersion + 1}`,
        subject: `[returns] TRACKING INCIDENT — parcel ${s.id}`,
        body: [
          `Amphora reports ${decision.incident} for parcel ${s.id} (order ${s.orderId}, Amphora ${s.amphoraReturnId}).`,
          `Parcel: ${s.locator ?? t?.locator ?? "(no tracking number on file)"}`,
          s.locator ?? t?.locator
            ? `The customer is emailed by the parcel's incident effect. Someone needs to find out what happened to the parcel.`
            : `The customer has NOT been emailed — there is no tracking number to tell them about. Chase Amphora, then tell the customer yourself.`,
        ].join("\n"),
      }
    : null;
  const conflictDetail = decision.conflict ? `${s.amphoraReturnId}: ${decision.conflict}` : null;

  // D1: an out-of-rank status is a human's, in the same statement as the write.
  const providerStatusDetail = decision.unranked
    ? `${s.amphoraReturnId}: Amphora status ${decision.unranked} is outside the status rank`
    : null;
  // D7: no statement alert of its own — `provider_status` is an immediate
  // cause, so the investigation's stage-1 alert is the one email.

  // T8 (§8, F4-3 R2-7, Q6): Amphora holds a different carrier number than the
  // parcel's verified SELF attempt. Amphora's is the parcel's number now (it
  // pins write-once at approve; nothing repoints it), so in THIS statement:
  // the old attempt → `superseded` (superseded_by = a new `amphora_override`
  // attempt with Amphora's number), its undispatched approval → `superseded`
  // (terminal, never a stop), the parcel's tracking → Amphora's, an alert
  // naming both numbers. The old attempt KEEPS its number's claim (Q6) until
  // an audited release. A dispatched/unknown approval is untouched: the
  // engine's read-back reconciles it. The new attempt is `verified` unless
  // another attempt already holds Amphora's number — then `submitted` for a
  // human, as any held number is (Q6). Decided only from a read whose status
  // was written (D6), and only for a parcel's SOLE live shipment: a shared
  // parcel's physical facts are an operator's (F4-4a K6) — alerted, nothing
  // changed.
  //
  // R4-7: Amphora's number is input like a customer's — refused (nothing
  // written, an operator is told) when it holds a character a tracking number
  // cannot; otherwise its LOCATOR is stored and its canonical key compared and claimed (R4-9).
  const amphoraRaw = String(record.carrier_number ?? "").trim();
  const amphoraNumber = amphoraRaw === "" ? "" : acceptTrackingNumber(amphoraRaw) ?? "";
  const refusedNumber = decision.countWritable && amphoraRaw !== "" && amphoraNumber === "" && s.verifiedAttempt !== null;
  const mismatch =
    decision.countWritable && amphoraNumber !== "" && s.verifiedAttempt !== null && !sameTrackingNumber(s.verifiedAttempt.locator, amphoraNumber);
  const override = mismatch && s.liveShipments === 1 ? s.verifiedAttempt : null;
  const overrideId = override ? newId() : null;
  const overrideCarrier = String(record.carrier ?? "").trim() || UNKNOWN_CARRIER;
  const overrideUrl = String(record.carrier_url ?? "").trim();
  const supersededAlert = override
    ? {
        dedupeKey: `self-tracking-superseded:${override.id}`,
        subject: `[returns] SELF TRACKING OVERRIDDEN BY AMPHORA — parcel ${s.id}`,
        body: [
          `Amphora holds a different carrier number for this SELF parcel than the one we verified.`,
          `Amphora's number is the parcel's number from now on; ours is kept as history and stays`,
          `claimed (no other return can use it) until someone releases it.`,
          ``,
          `Order:        ${s.orderId}`,
          `Parcel:       ${s.id} (Amphora ${s.amphoraReturnId})`,
          `Ours (old):   ${override.carrier} ${override.locator} (attempt ${override.id}, now superseded)`,
          `Amphora's:    ${overrideCarrier} ${amphoraNumber} (attempt ${overrideId})`,
          ``,
          `An approval of the old number that was not sent yet will never be sent. If one was`,
          `already sent, its outcome is decided by reading Amphora back.`,
          `If our old number is free for another parcel, release it:`,
          `  registration-ops release-number --attempt ${override.id} --by <you> --evidence "<why>"`,
        ].join("\n"),
      }
    : null;
  const overrideInUse = override
    ? {
        dedupeKey: `tracking-in-use:${overrideId}`,
        subject: `[returns] TRACKING NUMBER ALREADY CLAIMED — parcel ${s.id}`,
        body: [
          `Amphora overrode a SELF parcel's number with one another return already holds. The new`,
          `attempt was NOT verified; it waits for a human in "Tracking to confirm".`,
          ``,
          `Order:      ${s.orderId}`,
          `Parcel:     ${s.id}`,
          `Attempt:    ${overrideId}`,
          `Carrier:    ${overrideCarrier}`,
          `Tracking:   ${amphoraNumber}`,
        ].join("\n"),
      }
    : null;
  const sharedAlert =
    mismatch && !override
      ? {
          dedupeKey: `self-tracking-override-shared:${s.id}:${amphoraNumber}`,
          subject: `[returns] SELF TRACKING OVERRIDE ON A SHARED PARCEL — parcel ${s.id}`,
          body: [
            `Amphora holds carrier number ${amphoraNumber} for parcel ${s.id} (order ${s.orderId}),`,
            `which has more than one live shipment and a verified SELF number ${s.verifiedAttempt!.locator}`,
            `(attempt ${s.verifiedAttempt!.id}). A shared parcel's physical facts are an operator's:`,
            `nothing was changed. Decide which number is the parcel's.`,
          ].join("\n"),
        }
      : null;

  const refusedAlert = refusedNumber
    ? {
        dedupeKey: `self-tracking-override-refused:${s.id}`,
        subject: `[returns] AMPHORA CARRIER NUMBER NOT ACCEPTED — parcel ${s.id}`,
        body: [
          `Amphora holds a carrier number for this SELF parcel that is not a tracking number we can`,
          `accept (a character other than letters, digits, spaces or - . /). Nothing was changed:`,
          `the parcel keeps our verified number ${s.verifiedAttempt!.locator} (attempt ${s.verifiedAttempt!.id}).`,
          ``,
          `Order:      ${s.orderId}`,
          `Parcel:     ${s.id} (Amphora ${s.amphoraReturnId})`,
          `Amphora's:  ${JSON.stringify(amphoraRaw)}`,
          ``,
          `Find out from Amphora which number the parcel really carries.`,
        ].join("\n"),
      }
    : null;

  // R3-3: Amphora's record names a carrier and its number for the frozen return.
  const carrierEvidence =
    String(record.carrier ?? "").trim() && String(record.carrier_number ?? "").trim()
      ? {
          returnId: s.amphoraReturnId,
          carrier: record.carrier ?? null,
          carrierNumber: record.carrier_number ?? null,
          status: record.internal_status ?? null,
          observedAt: now().toISOString(),
        }
      : null;

  // The eligibility-relevant facts this read writes when its CAS lands — the
  // same expressions the persist statement uses (COALESCE over the stored
  // value), so a dry projection equals what armed stores.
  const disputes: InvestigationCause[] = [];
  if (conflictDetail) disputes.push("terminal_conflict");
  if (providerStatusDetail) disputes.push("provider_status");
  const projection = {
    registrationId: s.id,
    factVersion: s.factVersion + 1,
    /** null: unchanged. */
    status: decision.status ?? null,
    statusException: exceptionWrite ? { value: decision.exception ?? null } : null,
    providerStatus: providerStatusWrite ? { value: decision.providerStatus ?? null } : null,
    /** null: unchanged. */
    receivedAt: receivedAt === null ? null : new Date(receivedAt),
    /** null: unchanged (a refused or unfinished count stores none). */
    receivedItems: decision.countWritable && observation.kind === "counted" ? observation.items : null,
    /** R1-A1: the count's current validity after the write; null: unchanged (a refused read decides nothing). */
    countState: count ? count.state : null,
    /** The parcel's carrier number after the write (an override replaces it; otherwise only a missing one is filled). */
    locator: override ? amphoraNumber : s.locator ?? t?.locator ?? null,
    /** Investigations the write opens that dispute the facts (FACT_DISPUTE_CAUSES). */
    disputes,
  };

  return {
    stored: s,
    record,
    decision,
    observation,
    items,
    count,
    receivedAt,
    exceptionWrite,
    providerStatusWrite,
    keys,
    incidentAlert,
    conflictDetail,
    providerStatusDetail,
    amphoraNumber,
    override,
    overrideId,
    overrideCarrier,
    overrideUrl,
    supersededAlert,
    overrideInUse,
    sharedAlert,
    refusedAlert,
    carrierEvidence,
    projection,
  };
}

/** The CAS write of one observation (step 3): exactly what `observe` decided, only WHERE fact_version still matches. */
export async function persistObservation(job: WriteCapability, o: Observation): Promise<RefreshOutcome> {
  const {
    stored: s, record, decision, observation, items, count, receivedAt, exceptionWrite, providerStatusWrite, keys, incidentAlert,
    amphoraNumber, override, overrideId, overrideCarrier, overrideUrl, supersededAlert, overrideInUse, sharedAlert,
    refusedAlert, carrierEvidence,
  } = o;
  const t = decision.tracking;
  const conflict = o.conflictDetail
    ? investigationStatement(
        { orderId: s.orderId, registrationId: s.id, submissionId: null },
        "terminal_conflict",
        o.conflictDetail,
        null,
        sql`EXISTS (SELECT 1 FROM up)`
      )
    : null;
  // D1: an out-of-rank status is a human's, in the same statement as the write.
  const providerStatus = o.providerStatusDetail
    ? investigationStatement(
        { orderId: s.orderId, registrationId: s.id, submissionId: null },
        "provider_status",
        o.providerStatusDetail,
        null,
        sql`EXISTS (SELECT 1 FROM up)`
      )
    : null;
  // The identity of Amphora's locator: the number_key drizzle/0021 generates for it (R4-9).
  const keyB = sql`${canonicalTrackingNumber(amphoraNumber)}::text`;
  // Re-decided under the locks, bound to the attempt read before the call.
  const overrideHolds = override
    ? sql`(EXISTS (SELECT 1 FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id
                    WHERE t.id = ${override.id}::uuid AND t.state = 'verified' AND t.number_key <> ${keyB}
                      AND sh.registration_id = ${s.id} AND sh.order_id = ${s.orderId}
                      AND sh.method = 'SELF' AND sh.cancelled_at IS NULL)
           AND (SELECT count(*) FROM return_shipments x
                 WHERE x.registration_id = ${s.id} AND x.order_id = ${s.orderId} AND x.cancelled_at IS NULL) = 1)`
    : sql`false`;
  const heldB = sql`EXISTS (SELECT 1 FROM tracking_attempts h
                             WHERE h.carrier = ${overrideCarrier} AND h.number_key = ${keyB} AND ${claimsNumber(sql`h`)})`;
  let results;
  try {
    results = await withFrozenMembers(
      () => registrationMembers(s.id),
      (members) =>
        writeDb(job).transact([
          ...registrationLocks(s.id, members),
          sql`
            WITH up AS (
              UPDATE parcel_registrations r
                 SET status = COALESCE(${decision.status}::text, r.status),
                     status_exception = CASE WHEN ${exceptionWrite} THEN ${decision.exception ?? null}::text ELSE r.status_exception END,
                     provider_status = CASE WHEN ${providerStatusWrite} THEN ${decision.providerStatus ?? null}::text ELSE r.provider_status END,
                     received_at = COALESCE(${receivedAt}::timestamptz, r.received_at),
                     locator = CASE WHEN ${overrideHolds} THEN ${amphoraNumber}::text
                                    WHEN r.locator IS NULL THEN COALESCE(${t?.locator ?? null}::text, r.locator) ELSE r.locator END,
                     carrier = CASE WHEN ${overrideHolds} THEN ${overrideCarrier}::text
                                    WHEN r.locator IS NULL AND ${t?.locator ?? null}::text IS NOT NULL THEN ${t?.carrier ?? null}::text ELSE r.carrier END,
                     carrier_url = CASE WHEN ${overrideHolds} THEN ${overrideUrl || null}::text
                                        WHEN r.locator IS NULL AND ${t?.locator ?? null}::text IS NOT NULL THEN ${t?.carrierUrl ?? null}::text ELSE r.carrier_url END,
                     received_items = COALESCE(${items}::jsonb, r.received_items),
                     received_observed_at = CASE WHEN ${items}::jsonb IS NULL THEN r.received_observed_at ELSE now() END,
                     count_state = CASE WHEN ${count !== null} THEN ${count?.state ?? null}::text ELSE r.count_state END,
                     count_detail = CASE WHEN ${count !== null} THEN ${count?.detail ?? null}::text ELSE r.count_detail END,
                     -- cm-plan N1 R2-1 / Q4: the return's explicit Amphora ORDER id, as the read-back names it —
                     -- recorded where none is (never derived, never overwritten).
                     amphora_order_id = COALESCE(r.amphora_order_id, ${orderIdOf(record)}::text),
                     fact_version = r.fact_version + 1,
                     refreshed_at = now()
               WHERE r.id = ${s.id} AND r.order_id = ${s.orderId} AND r.state = 'live'
                 AND r.amphora_return_id = ${s.amphoraReturnId} AND r.fact_version = ${s.factVersion}
                 AND ${registrationUncontested(sql`r`)}
              RETURNING r.id, r.order_id
            ),
            ms AS (
              INSERT INTO shipment_effects (registration_id, order_id, kind, command_key)
              SELECT up.id, up.order_id, 'notify', k FROM up, unnest(${keys}::text[]) AS k
              ON CONFLICT (registration_id, command_key) WHERE registration_id IS NOT NULL DO NOTHING
              RETURNING id
            ),
            inv AS (${conflict ? sql`${conflict}` : sql`SELECT NULL::uuid AS id WHERE false`}),
            pinv AS (${providerStatus ? sql`${providerStatus}` : sql`SELECT NULL::uuid AS id WHERE false`}),
            al AS (${incidentAlert ? opsAlertStatement(incidentAlert, sql`EXISTS (SELECT 1 FROM up)`) : sql`SELECT NULL::uuid AS id WHERE false`}),
            held_b AS (SELECT ${heldB} AS yes),
            sup AS (
              ${
                override
                  ? sql`UPDATE tracking_attempts t
                           SET state = 'superseded', superseded_by = ${overrideId}::uuid, superseded_at = now()
                         WHERE t.id = ${override.id}::uuid AND EXISTS (SELECT 1 FROM up) AND ${overrideHolds}
                        RETURNING t.id, t.shipment_id`
                  : sql`SELECT NULL::uuid AS id, NULL::uuid AS shipment_id WHERE false`
              }
            ),
            ov AS (
              -- 17track R4-2: Amphora decided this number; the cron never checks it.
              INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, source, state, decided_by, decided_at, auto_check)
              SELECT ${overrideId}::uuid, sup.shipment_id, ${amphoraNumber}, ${overrideCarrier}, ${overrideUrl}, 'amphora_override',
                     CASE WHEN (SELECT yes FROM held_b) THEN 'submitted' ELSE 'verified' END,
                     CASE WHEN (SELECT yes FROM held_b) THEN NULL ELSE 'amphora' END,
                     CASE WHEN (SELECT yes FROM held_b) THEN NULL ELSE now() END,
                     false
                FROM sup
              RETURNING id, state
            ),
            seff AS (
              UPDATE shipment_effects e
                 SET state = 'superseded', outcome_at = now(), last_error = 'tracking attempt superseded by ' || ${overrideId}::text
                FROM sup
               WHERE e.shipment_id = sup.shipment_id AND e.kind = 'amphora_approve'
                 AND e.command_key = sup.id::text AND e.state = 'undispatched'
              RETURNING e.id
            ),
            sal AS (${supersededAlert ? opsAlertStatement(supersededAlert, sql`EXISTS (SELECT 1 FROM sup)`) : sql`SELECT NULL::uuid AS id WHERE false`}),
            ual AS (${overrideInUse ? opsAlertStatement(overrideInUse, sql`EXISTS (SELECT 1 FROM sup) AND (SELECT yes FROM held_b)`) : sql`SELECT NULL::uuid AS id WHERE false`}),
            shal AS (${sharedAlert ? opsAlertStatement(sharedAlert, sql`EXISTS (SELECT 1 FROM up)`) : sql`SELECT NULL::uuid AS id WHERE false`}),
            ral AS (${refusedAlert ? opsAlertStatement(refusedAlert, sql`EXISTS (SELECT 1 FROM up)`) : sql`SELECT NULL::uuid AS id WHERE false`}),
            -- Change-method R3-3: a committed change on this parcel records
            -- that Amphora assigned a carrier — once, with the record as
            -- evidence. Never a confirmation: no state, no date.
            mca AS (
              UPDATE method_changes mc
                 SET carrier_assigned_at = now(), carrier_evidence = ${JSON.stringify(carrierEvidence)}::jsonb
               WHERE ${carrierEvidence !== null}::boolean AND EXISTS (SELECT 1 FROM up)
                 AND mc.registration_id = ${s.id}::uuid AND mc.amphora_return_id = ${s.amphoraReturnId}
                 AND mc.committed_at IS NOT NULL AND mc.carrier_assigned_at IS NULL
              RETURNING mc.id
            )
            SELECT (SELECT count(*) FROM up)::int AS written,
                   EXISTS (SELECT 1 FROM provider_identity_conflicts pic
                            WHERE pic.registration_id = ${s.id}::uuid AND pic.resolved_at IS NULL) AS contested,
                   (SELECT state FROM ov) AS override_state,
                   (SELECT count(*) FROM seff)::int AS approvals_superseded,
                   (SELECT count(*) FROM sal)::int AS superseded_alerted,
                   (SELECT count(*) FROM ual)::int AS in_use_alerted,
                   (SELECT count(*) FROM shal)::int AS shared_alerted,
                   (SELECT count(*) FROM ral)::int AS refused_alerted,
                   COALESCE((SELECT json_agg(id) FROM ms), '[]'::json) AS effects,
                   (SELECT count(*) FROM al)::int AS alerted`,
        ])
    );
  } catch (error) {
    // The claim index decided a race this write lost (Q6): nothing written.
    if (lostNumberClaim(error)) return { kind: "number-claim-lost", registrationId: s.id, orderId: s.orderId };
    throw error;
  }
  if (!results.ok) return { kind: MEMBERSHIP_CHANGED, registrationId: s.id, orderId: s.orderId };
  const [row] = results.value[results.value.length - 1] ?? [];
  if (row && Number(row.written) !== 1 && row.contested === true) return { kind: "contested", registrationId: s.id, orderId: s.orderId };
  if (!row || Number(row.written) !== 1) return { kind: "stale-observation", registrationId: s.id, orderId: s.orderId };
  if (incidentAlert && Number(row.alerted) > 0) noteQueued(incidentAlert);
  if (supersededAlert && Number(row.superseded_alerted) > 0) noteQueued(supersededAlert);
  if (overrideInUse && Number(row.in_use_alerted) > 0) noteQueued(overrideInUse);
  if (sharedAlert && Number(row.shared_alerted) > 0) noteQueued(sharedAlert);
  if (refusedAlert && Number(row.refused_alerted) > 0) noteQueued(refusedAlert);
  if (decision.stale) console.warn(`[refresh] parcel ${s.id}: stale observation not written (${decision.stale})`);
  const effects = (typeof row.effects === "string" ? JSON.parse(row.effects) : row.effects ?? []).map(String);
  const superseded =
    override && row.override_state
      ? { attemptId: override.id, by: overrideId!, byState: String(row.override_state) as "verified" | "submitted" }
      : null;
  return { kind: "refreshed", registrationId: s.id, orderId: s.orderId, record, observation, decision, effects, superseded };
}

/** A unique-index race on the carrier number's claim (drizzle/0020). */
function lostNumberClaim(error: any): boolean {
  const code = error?.code ?? error?.cause?.code;
  const constraint = error?.constraint ?? error?.cause?.constraint;
  return code === "23505" && constraint === "tracking_attempts_number_claim_uq";
}

/**
 * amphora-sync's page (§7): live registrations with a stored Amphora id, the
 * least recently refreshed first (never refreshed before any), at most `limit`.
 */
export async function registrationsToRefresh(limit: number): Promise<string[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT id FROM parcel_registrations
       WHERE state = 'live' AND amphora_return_id IS NOT NULL
       ORDER BY refreshed_at ASC NULLS FIRST, id
       LIMIT ${limit}`)
  ).map((r) => String(r.id));
}
