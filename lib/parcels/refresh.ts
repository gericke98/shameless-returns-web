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
import { decideFacts, type FactDecision } from "@/lib/registrationFacts";
import { getAmphoraReturnsByIds, type AmphoraReturn } from "@/lib/server/amphora";
import type { WriteCapability } from "@/lib/server/identity";
import { noteQueued, opsAlertStatement } from "@/lib/server/opsAlertOutbox";
import { MEMBERSHIP_CHANGED, registrationLocks, registrationMembers, withFrozenMembers } from "./locks";
import { investigationStatement, observeCount, type CountObservation } from "./receipt";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type RefreshOutcome =
  | {
      kind: "refreshed";
      registrationId: string;
      orderId: string;
      /** The read the facts were written from (callers decide from the same read). */
      record: AmphoraReturn;
      observation: CountObservation;
      decision: FactDecision;
      /** Effect rows this refresh inserted (milestones, incident) — to dispatch after commit. */
      effects: string[];
    }
  | { kind: "stale-observation"; registrationId: string; orderId: string }
  | { kind: typeof MEMBERSHIP_CHANGED; registrationId: string; orderId: string }
  | { kind: "absent"; registrationId: string; orderId: string; amphoraReturnId: string }
  | { kind: "unreadable"; registrationId: string; orderId: string; error: string }
  | { kind: "not-refreshable"; registrationId: string; why: string };

type Stored = {
  id: string;
  orderId: string;
  amphoraReturnId: string | null;
  state: string;
  factVersion: number;
  status: string | null;
  statusException: string | null;
  providerStatus: string | null;
  locator: string | null;
};

async function storedFacts(ids: readonly string[]): Promise<Map<string, Stored>> {
  if (ids.length === 0) return new Map();
  const list = sql`${`{${ids.join(",")}}`}::uuid[]`;
  const rows = rowsOf(
    await readQuery(sql`
      SELECT id, order_id, amphora_return_id, state, fact_version, status, status_exception, provider_status, locator
        FROM parcel_registrations WHERE id = ANY (${list})`)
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
      },
    ])
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Refresh these registrations from Amphora: one by-id read per 50, each
 * registration's facts written by its own CAS. Never throws for one parcel's
 * failure — every id gets an outcome, in input order.
 */
export async function refreshRegistrations(
  job: WriteCapability,
  ids: readonly string[],
  budget: Budget
): Promise<RefreshOutcome[]> {
  const valid = ids.filter((id) => UUID.test(id));
  const stored = await storedFacts(valid);
  const out = new Map<string, RefreshOutcome>();
  const readable: Stored[] = [];
  for (const id of ids) {
    const s = stored.get(id);
    if (!s) out.set(id, { kind: "not-refreshable", registrationId: id, why: "no such registration" });
    else if (s.state !== "live") out.set(id, { kind: "not-refreshable", registrationId: id, why: `registration is ${s.state}` });
    else if (!s.amphoraReturnId) out.set(id, { kind: "not-refreshable", registrationId: id, why: "no Amphora return stored" });
    else readable.push(s);
  }

  for (let i = 0; i < readable.length; i += 50) {
    const page = readable.slice(i, i + 50);
    let records: Map<string, AmphoraReturn>;
    try {
      const read = await getAmphoraReturnsByIds(
        page.map((s) => s.amphoraReturnId!),
        () => budget.call("an Amphora read")
      );
      records = new Map(read.map((r) => [String(r.id), r]));
    } catch (error) {
      for (const s of page) out.set(s.id, { kind: "unreadable", registrationId: s.id, orderId: s.orderId, error: describeError(error) });
      continue;
    }
    for (const s of page) {
      const record = records.get(s.amphoraReturnId!);
      if (!record) {
        out.set(s.id, { kind: "absent", registrationId: s.id, orderId: s.orderId, amphoraReturnId: s.amphoraReturnId! });
        continue;
      }
      out.set(s.id, await writeFacts(job, s, record));
    }
  }
  return ids.map((id) => out.get(id)!);
}

/** One registration (the webhook's trigger). */
export async function refreshRegistration(job: WriteCapability, id: string, budget: Budget): Promise<RefreshOutcome> {
  const [outcome] = await refreshRegistrations(job, [id], budget);
  return outcome;
}

/** The CAS write of one read (step 3). */
async function writeFacts(job: WriteCapability, s: Stored, record: AmphoraReturn): Promise<RefreshOutcome> {
  const decision = decideFacts(
    { status: s.status, statusException: s.statusException, providerStatus: s.providerStatus, locator: s.locator, factVersion: s.factVersion },
    { status: record.internal_status, carrier: record.carrier, carrierNumber: record.carrier_number, carrierUrl: record.carrier_url }
  );
  const observation = observeCount(record);
  // D6: a read whose status was refused (stale, conflicting) stores no count
  // and no receipt time — the stored facts never mix two reads' answers.
  const items = decision.countWritable && observation.kind === "counted" ? JSON.stringify(observation.items) : null;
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
  const conflict = decision.conflict
    ? investigationStatement(
        { orderId: s.orderId, registrationId: s.id, submissionId: null },
        "terminal_conflict",
        `${s.amphoraReturnId}: ${decision.conflict}`,
        null,
        sql`EXISTS (SELECT 1 FROM up)`
      )
    : null;

  // D1: an out-of-rank status is a human's, in the same statement as the write.
  const providerStatus = decision.unranked
    ? investigationStatement(
        { orderId: s.orderId, registrationId: s.id, submissionId: null },
        "provider_status",
        `${s.amphoraReturnId}: Amphora status ${decision.unranked} is outside the status rank`,
        null,
        sql`EXISTS (SELECT 1 FROM up)`
      )
    : null;
  const providerAlert = decision.unranked
    ? {
        dedupeKey: `registration-provider-status:${s.id}:${decision.unranked}`,
        subject: `[returns] UNKNOWN AMPHORA STATUS — parcel ${s.id}`,
        body: [
          `Amphora reports status ${decision.unranked} for parcel ${s.id} (order ${s.orderId}, Amphora ${s.amphoraReturnId}).`,
          `It is outside the statuses the returns flow understands, so the parcel's status was NOT changed`,
          `and settlement holds it while the investigation is open.`,
          `Find out what Amphora means by it, then resolve the investigation:`,
          `  registration-ops resolve-investigation (cause provider_status, parcel ${s.id})`,
        ].join("\n"),
      }
    : null;

  const results = await withFrozenMembers(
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
                   locator = CASE WHEN r.locator IS NULL THEN COALESCE(${t?.locator ?? null}::text, r.locator) ELSE r.locator END,
                   carrier = CASE WHEN r.locator IS NULL AND ${t?.locator ?? null}::text IS NOT NULL THEN ${t?.carrier ?? null}::text ELSE r.carrier END,
                   carrier_url = CASE WHEN r.locator IS NULL AND ${t?.locator ?? null}::text IS NOT NULL THEN ${t?.carrierUrl ?? null}::text ELSE r.carrier_url END,
                   received_items = COALESCE(${items}::jsonb, r.received_items),
                   received_observed_at = CASE WHEN ${items}::jsonb IS NULL THEN r.received_observed_at ELSE now() END,
                   fact_version = r.fact_version + 1,
                   refreshed_at = now()
             WHERE r.id = ${s.id} AND r.order_id = ${s.orderId} AND r.state = 'live'
               AND r.amphora_return_id = ${s.amphoraReturnId} AND r.fact_version = ${s.factVersion}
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
          pal AS (${providerAlert ? opsAlertStatement(providerAlert, sql`EXISTS (SELECT 1 FROM up)`) : sql`SELECT NULL::uuid AS id WHERE false`})
          SELECT (SELECT count(*) FROM up)::int AS written,
                 COALESCE((SELECT json_agg(id) FROM ms), '[]'::json) AS effects,
                 (SELECT count(*) FROM al)::int AS alerted,
                 (SELECT count(*) FROM pal)::int AS provider_alerted`,
      ])
  );
  if (!results.ok) return { kind: MEMBERSHIP_CHANGED, registrationId: s.id, orderId: s.orderId };
  const [row] = results.value[results.value.length - 1] ?? [];
  if (!row || Number(row.written) !== 1) return { kind: "stale-observation", registrationId: s.id, orderId: s.orderId };
  if (incidentAlert && Number(row.alerted) > 0) noteQueued(incidentAlert);
  if (providerAlert && Number(row.provider_alerted) > 0) noteQueued(providerAlert);
  if (decision.stale) console.warn(`[refresh] parcel ${s.id}: stale observation not written (${decision.stale})`);
  const effects = (typeof row.effects === "string" ? JSON.parse(row.effects) : row.effects ?? []).map(String);
  return { kind: "refreshed", registrationId: s.id, orderId: s.orderId, record, observation, decision, effects };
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
