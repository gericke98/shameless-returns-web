import "server-only";
// F4-1 G1 (cutover, after drizzle/0017): record the Amphora return of every
// pre-lifecycle submission that a customer may still cancel, so cancellation
// and the webhook act on the STORED id (lib/server/amphoraReturnOf.ts) for
// returns booked before the lifecycle existed. A migration cannot read
// Amphora, so this is a script (scripts/backfill-amphora-return-ids.ts).
//
// In scope: an `accepted` submission (the only state a cancellation takes)
// with no settlement operation yet (a cancellation refuses one that has), and
// no return shipment recorded — every submission accepted through the
// lifecycle has one, so "no shipment" is exactly "pre-lifecycle". Its lane
// (`return_method`) must be one a shipment can carry (CORREOS, AMPHORA,
// SELF); whether the lane involved Amphora (AMPHORA; SELF with a ticket;
// CORREOS with pre-registration) is not stored per submission, so Amphora's
// answer decides it.
//
// Per submission:
//   1. read Amphora by the order's NAME (50 per call, every page) and keep the
//      records that are OURS — `external_id` = our order id (only our own POST
//      ever sets it: explicit ownership, Santi 2026-12-02, H1) — and not
//      finished. A record with a null `external_id` is Amphora's Shopify-channel
//      shadow (`SHP <order id>`, PENDING forever): not ours, ignored;
//   2. confirm each by ID. The name view lags (2026-12-02: it still showed
//      PENDING after an approve), and a cancelled return vanishes from the
//      API: only a record the by-id read returns, still this order's and
//      still not finished, counts;
//   3. exactly one → write the shipment row (submission id, order id, lane,
//      that return id). Zero, or more than one, or a record another
//      submission also claims → write nothing, list it for ops.
// Idempotent: a written submission has a shipment and leaves the scope; the
// insert itself re-checks the scope and never overwrites.
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import { getAmphoraReturnsByIds, getAmphoraReturnsByOrderNames, type AmphoraReturn } from "@/lib/server/amphora";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { cancellableAccepted } from "@/lib/submissionStates";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** Amphora's final statuses (Company API `internal_status`). A cancelled return is absent. */
const FINISHED = new Set(["FINISHED", "FINISHED_REJECTED"]);
/** The lanes a return shipment can carry (drizzle/0017 `return_shipments.method`). */
const SHIPMENT_METHODS = new Set(["CORREOS", "AMPHORA", "SELF"]);
const PAGE = 50;

export type BackfillCandidate = { submissionId: string; orderId: string; orderName: string | null; method: string };

export type BackfillOutcome =
  | { kind: "written" | "would-write"; candidate: BackfillCandidate; returnId: string }
  | { kind: "ops"; candidate: BackfillCandidate; why: string; returnIds: string[] };

export type BackfillReport = { candidates: number; outcomes: BackfillOutcome[] };

/** The pre-lifecycle submissions a cancellation could still take, with no shipment recorded. */
export async function backfillCandidates(): Promise<BackfillCandidate[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT s.id, s.order_id, s.return_method, o.order_number
        FROM return_submissions s
        LEFT JOIN orders o ON o.id = s.order_id
       WHERE ${cancellableAccepted(sql`s`)}
         AND NOT EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.submission_id = s.id)
         AND NOT EXISTS (SELECT 1 FROM settlement_operations op WHERE op.submission_id = s.id)
       ORDER BY s.accepted_at NULLS FIRST, s.id`)
  ).map((r) => ({
    submissionId: String(r.id),
    orderId: String(r.order_id),
    orderName: r.order_number === null || r.order_number === undefined ? null : String(r.order_number),
    method: String(r.return_method),
  }));
}

/** Our live record for this order (H1): ours by `external_id`, not finished. Applied to both reads. */
const liveFor = (orderId: string) => (r: AmphoraReturn) =>
  r.external_id === orderId && !FINISHED.has(String(r.internal_status));

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += PAGE) out.push(items.slice(i, i + PAGE));
  return out;
}

/**
 * Run the backfill. Dry by default (`write: false`): reads Amphora, decides,
 * writes nothing. `mint` is the caller's (the script's) write capability per
 * order (F1 boundary: identity is never minted in lib/).
 */
export async function backfillAmphoraReturnIds(
  mint: (orderId: string) => VerifiedOrderId,
  options: { write: boolean }
): Promise<BackfillReport> {
  const candidates = await backfillCandidates();
  const outcomes: BackfillOutcome[] = [];
  const ops = (candidate: BackfillCandidate, why: string, returnIds: string[] = []) =>
    outcomes.push({ kind: "ops", candidate, why, returnIds });

  const lookable: BackfillCandidate[] = [];
  for (const c of candidates) {
    if (!SHIPMENT_METHODS.has(c.method)) ops(c, `its lane "${c.method}" is not one a shipment can carry (CORREOS, AMPHORA, SELF)`);
    else if (!c.orderName) ops(c, `order ${c.orderId} has no order name to look up at Amphora`);
    else lookable.push(c);
  }

  // 1. By order name, 50 names per call.
  const byName: AmphoraReturn[] = [];
  for (const names of chunks(Array.from(new Set(lookable.map((c) => c.orderName!))))) {
    byName.push(...(await getAmphoraReturnsByOrderNames(names)));
  }
  const named = new Map(lookable.map((c) => [c.submissionId, byName.filter(liveFor(c.orderId))]));

  // 2. Confirm every candidate record by id, 50 ids per call.
  const ids = Array.from(new Set(Array.from(named.values()).flat().map((r) => String(r.id))));
  const byId = new Map<string, AmphoraReturn>();
  for (const page of chunks(ids)) {
    for (const r of await getAmphoraReturnsByIds(page)) byId.set(String(r.id), r);
  }
  const confirmed = new Map(
    lookable.map((c) => [
      c.submissionId,
      Array.from(new Set(named.get(c.submissionId)!.map((r) => String(r.id))))
        .map((id) => byId.get(id))
        .filter((r): r is AmphoraReturn => r !== undefined && liveFor(c.orderId)(r)),
    ])
  );

  // A record two of our submissions would both claim belongs to neither by this rule.
  const claimants = new Map<string, number>();
  for (const live of Array.from(confirmed.values())) {
    if (live.length === 1) claimants.set(String(live[0].id), (claimants.get(String(live[0].id)) ?? 0) + 1);
  }

  // 3. Decide and (with --write) record.
  for (const c of lookable) {
    const live = confirmed.get(c.submissionId)!;
    const seen = named.get(c.submissionId)!.map((r) => `${r.id} (${r.internal_status})`);
    if (live.length === 0) {
      ops(c, seen.length === 0 ? "Amphora has no live return of ours for this order" : `the order-name view showed ${seen.join(", ")}, the by-id read confirms none live`);
      continue;
    }
    if (live.length > 1) {
      ops(c, `Amphora has ${live.length} live returns of ours for this order`, live.map((r) => `${r.id} (${r.internal_status}, external_id ${r.external_id ?? "null"})`));
      continue;
    }
    const returnId = String(live[0].id);
    if ((claimants.get(returnId) ?? 0) > 1) {
      ops(c, `return ${returnId} is the one live record of ${claimants.get(returnId)} submissions of this order`, [returnId]);
      continue;
    }
    if (!options.write) {
      outcomes.push({ kind: "would-write", candidate: c, returnId });
      continue;
    }
    const written = rowsOf(
      await writeDb(mint(c.orderId)).execute(sql`
        INSERT INTO return_shipments (submission_id, order_id, method, amphora_return_id)
        SELECT s.id, s.order_id, s.return_method, ${returnId}
          FROM return_submissions s
         WHERE s.id = ${c.submissionId} AND s.order_id = ${c.orderId}
           AND ${cancellableAccepted(sql`s`)}
           AND NOT EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.submission_id = s.id)
        ON CONFLICT DO NOTHING
        RETURNING id`)
    );
    if (written.length === 1) outcomes.push({ kind: "written", candidate: c, returnId });
    else ops(c, `not written: the submission left the scope, or return ${returnId} is already stored on another shipment`, [returnId]);
  }
  return { candidates: candidates.length, outcomes };
}
