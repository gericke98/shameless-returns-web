import "server-only";
// The ONE observer of Amphora stock holds (exchange reservation plan R2-1,
// R2-3, rev 3 R3-1), run by lifecycle recovery (*/15). Every hold's life is
// explicit state; this decides it from data, never from a guess:
//
//   ends     a live hold whose line satisfies exchangeLineEnded is released,
//            with the first matching clause as its reason (lib/stockHolds/
//            release.ts) — customer and registration cancel, hold --take
//            (voids the op) and --done, refunded, approved, dispositions —
//            without touching any of those writers. Settlement's release is
//            its own (admission, R3-2).
//   expiry   a live hold at unblock_at − 7 days is released (`expired`) and
//            alerted. Never renewed.
//   status   a `requested` hold whose reserve was sent is read back by OUR
//            name (live checks L1/L2, 2026-12-07):
//              PROCESSING_RESERVED_STOCK → reserved;
//              EXCEPTION*                → short, released AT ONCE (an
//                                          out-of-stock reservation holds a
//                                          backorder claim) and alerted;
//              NEW / unseen ≥ 30 min     → unknown, alerted (ops decide);
//            and any hold still missing Amphora's id gets it, so its release
//            can run.
//            Identity (F4 cutover B4, D6-A; lib/server/amphoraIdentity.ts):
//            the read by our name is a correlation — none | one(id) |
//            ambiguous(ids) | incomplete, never the first match — against
//            the hold's binding. Amphora's id is bound once (never COALESCEd
//            over another); one(B) against a bound A, several orders under
//            our name, or an id another hold owns is a CONFLICT: recorded on
//            the hold (`provider_identity_conflicts`) and alerted, and it
//            moves no status and starts no release. A contested hold's
//            release waits for a human (lib/lifecycle/providers/
//            amphoraReserveRelease.ts releasePrerequisite).
//   releases a release Amphora accepted but that does not read CANCELLED yet
//            is read again (the engine's re-entry: confirmed on CANCELLED,
//            else still dispatched); releases this pass made runnable are
//            started.
//
// Every write takes the submission → shipment → registration prefix (R3-5),
// the one a reserve's claim takes, so no claim lands between a read and a write.
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";
import { effectConfigured } from "@/lib/lifecycle/providers/config";
import { Budget } from "@/lib/budget";
import { getAmphoraOrdersByNames } from "@/lib/server/amphora";
import { exchangeLineEnded, exchangeLineEndReason } from "@/lib/settlement/ledger";
import { holdReleaseStatement } from "./release";
import { HOLD_EXPIRY_MARGIN_DAYS } from "./start";
import { classifyReserveStatus } from "./status";
import { stockHoldCommands } from "./commands";
import { conflictCommands } from "@/lib/server/identityConflicts";
import { againstBinding, bindingIndexRefused, conflictInsert, correlateRecords, describeConflict, holdUncontested, type IdentityConflict } from "@/lib/server/amphoraIdentity";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type StockHoldReport = {
  /** Holds released (or whose release was started) because their line ended, with the reason. */
  ended: Array<{ hold: string; reason: string }>;
  expired: string[];
  reserved: string[];
  short: string[];
  unknown: string[];
  /** Release effects started this pass. */
  releasesStarted: string[];
  /** Releases read again: confirmed now, or still awaiting CANCELLED. */
  releasesConfirmed: string[];
  releasesAwaiting: string[];
  /** Holds whose Amphora evidence contradicts their binding (D6-A): recorded, nothing moved. */
  conflicts: Array<{ hold: string; kind: IdentityConflict["kind"] }>;
  /** Amphora is not configured here: nothing was read. */
  notConfigured: boolean;
  failed: Array<{ hold: string; error: string }>;
};

export type ObserverDeps = {
  /** The route's credential for one order (F1 boundary). */
  mint: (orderId: string) => VerifiedOrderId;
  /** Start one unplanned effect's executor after commit (lib/lifecycle/run.ts startEffectDispatch). */
  start: (job: VerifiedOrderId, effectId: string) => Promise<unknown>;
  /** Re-enter one dispatched effect through the engine (lib/lifecycle/dispatch.ts dispatchEffect). */
  reenter: (job: VerifiedOrderId, effectId: string) => Promise<{ status: string }>;
};

type Owner = { holdId: string; submissionId: string; orderId: string; shipmentId: string };

const ownerOf = (r: any): Owner => ({
  holdId: String(r.id),
  submissionId: String(r.submission_id),
  orderId: String(r.order_id),
  shipmentId: String(r.shipment_id),
});

/** The hold's owning prefix, then the statements; each statement's rows. */
async function underLocksEach(deps: ObserverDeps, o: Owner, statements: SQL[]): Promise<any[][]> {
  const job = deps.mint(o.orderId);
  const locks = lifecycleLockPrefix({ submissionId: o.submissionId, orderId: o.orderId }, o.shipmentId);
  const results = await writeDb(job).transact([...locks, ...statements]);
  return results.slice(locks.length).map(rowsOf);
}

/** The hold's owning prefix, then the statements; the last statement's rows. */
async function underLocks(deps: ObserverDeps, o: Owner, statements: SQL[]): Promise<any[]> {
  const each = await underLocksEach(deps, o, statements);
  return each[each.length - 1] ?? [];
}

async function startAll(deps: ObserverDeps, o: Owner, effectIds: string[], report: StockHoldReport) {
  for (const id of effectIds) {
    try {
      await deps.start(deps.mint(o.orderId), id);
      report.releasesStarted.push(id);
    } catch (error) {
      // Recovery's unplanned phase starts it on a later pass.
      report.failed.push({ hold: o.holdId, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/** The live holds (not being released) matching `where` over h, sl, s, p, with their shipment. */
async function liveHolds(where: SQL, extra: SQL = sql``, limit = 200): Promise<any[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT h.id, h.submission_id, h.order_id, h.amphora_name, h.amphora_order_id, h.state, sh.id AS shipment_id ${extra}
        FROM amphora_stock_holds h
        JOIN submission_lines sl ON sl.submission_id = h.submission_id AND sl.productsorder_id = h.productsorder_id
        JOIN return_submissions s ON s.id = h.submission_id AND s.order_id = h.order_id
        JOIN productsorder p ON p.id = h.productsorder_id AND p.order_id = h.order_id
        JOIN return_shipments sh ON sh.submission_id = h.submission_id AND sh.order_id = h.order_id
       WHERE ${where}
       ORDER BY h.observed_at ASC NULLS FIRST, h.created_at, h.id
       LIMIT ${limit}`)
  );
}

/**
 * R1-A9: the observer examined this hold now — the durable scan position
 * (drizzle/0036). Stamped BEFORE the hold's own work can fail, so a hold that
 * stays eligible moves behind the others and every eligible hold is examined
 * eventually. Scheduling data only: no state or guard reads it.
 */
async function examined(deps: ObserverDeps, o: Pick<Owner, "holdId" | "orderId">): Promise<void> {
  await writeDb(deps.mint(o.orderId)).execute(
    sql`UPDATE amphora_stock_holds SET observed_at = now() WHERE id = ${o.holdId} AND order_id = ${o.orderId}`
  );
}

export async function observeStockHolds(deps: ObserverDeps, options: { deadline: number; limit?: number }): Promise<StockHoldReport> {
  const report: StockHoldReport = {
    ended: [],
    expired: [],
    reserved: [],
    short: [],
    unknown: [],
    releasesStarted: [],
    releasesConfirmed: [],
    releasesAwaiting: [],
    conflicts: [],
    notConfigured: false,
    failed: [],
  };
  const limit = options.limit ?? 50;
  const live = sql`h.state <> 'released' AND h.release_requested_at IS NULL`;
  const lineEnded = exchangeLineEnded(sql`sl`, sql`s`, sql`p`);

  // ── ends (R3-1) ──
  for (const r of await liveHolds(sql`${live} AND ${lineEnded}`, sql`, ${exchangeLineEndReason(sql`sl`, sql`s`, sql`p`)} AS reason`, limit)) {
    if (Date.now() >= options.deadline) return report;
    const o = ownerOf(r);
    try {
      await examined(deps, o);
      const effects = await underLocks(deps, o, [
        holdReleaseStatement(sql`h.id = ${o.holdId} AND ${lineEnded}`, exchangeLineEndReason(sql`sl`, sql`s`, sql`p`)),
      ]);
      report.ended.push({ hold: o.holdId, reason: String(r.reason) });
      await startAll(deps, o, effects.map((e) => String(e.id)), report);
    } catch (error) {
      report.failed.push({ hold: o.holdId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // ── expiry (R2-1): released before Amphora's unblock_time, never renewed ──
  const due = sql`now() >= h.unblock_at - make_interval(days => ${HOLD_EXPIRY_MARGIN_DAYS})`;
  for (const r of await liveHolds(sql`${live} AND ${due}`, sql``, limit)) {
    if (Date.now() >= options.deadline) return report;
    const o = ownerOf(r);
    try {
      await examined(deps, o);
      const effects = await underLocks(deps, o, [holdReleaseStatement(sql`h.id = ${o.holdId} AND ${due}`, sql`'expired'`)]);
      report.expired.push(o.holdId);
      await enqueueOpsAlert({
        dedupeKey: `stock-hold-expired:${o.holdId}`,
        subject: `[returns] EXCHANGE HOLD EXPIRED AT AMPHORA — order ${o.orderId}`,
        body: [
          `An accepted exchange's replacement was held at Amphora for ${HOLD_EXPIRY_MARGIN_DAYS} days short of its unblock time,`,
          `and its return is still not settled. The hold is released now (it is never renewed: a renewal would`,
          `reopen the gap). Settlement's own stock check still decides the replacement order.`,
          ``,
          `Order:       ${o.orderId}`,
          `Submission:  ${o.submissionId}`,
          `Stock hold:  ${o.holdId}`,
        ].join("\n"),
      });
      await startAll(deps, o, effects.map((e) => String(e.id)), report);
    } catch (error) {
      report.failed.push({ hold: o.holdId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // Reads below need Amphora (a preview without its keys reads nothing).
  if (!effectConfigured({ kind: "amphora_reserve", commandKey: "" })) {
    report.notConfigured = true;
    return report;
  }

  // ── status (R2-3, live checks L1/L2) ──
  // A requested hold whose reserve was sent, and any live hold still missing
  // Amphora's id (its release waits for it). `since_ms`: since the reserve
  // was sent, by the database's clock.
  const sent = sql`EXISTS (SELECT 1 FROM shipment_effects rv
                            WHERE rv.stock_hold_id = h.id AND rv.kind = 'amphora_reserve'
                              AND (rv.state = 'confirmed' OR (rv.state = 'resolved' AND rv.resolution = 'confirmed' AND rv.applied_at IS NOT NULL)))`;
  const toRead = await liveHolds(
    sql`h.state <> 'released' AND ${sent} AND (h.state IN ('requested', 'unknown') OR h.amphora_order_id IS NULL)`,
    sql`, (SELECT (extract(epoch FROM now() - rv.dispatched_at) * 1000)::bigint FROM shipment_effects rv
            WHERE rv.stock_hold_id = h.id AND rv.kind = 'amphora_reserve') AS since_ms`,
    limit
  );
  for (let i = 0; i < toRead.length; i += 50) {
    if (Date.now() >= options.deadline) return report;
    const batch = toRead.slice(i, i + 50);
    let orders;
    try {
      for (const r of batch) await examined(deps, ownerOf(r));
      // The observer's own total deadline bounds the read (a failed read throws its typed failure).
      orders = await getAmphoraOrdersByNames(
        batch.map((r) => String(r.amphora_name)),
        { caller: "stock-hold-observe", budget: new Budget(options.deadline) }
      );
    } catch (error) {
      for (const r of batch) report.failed.push({ hold: String(r.id), error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    // Ids another hold already owns (exclusive ownership, drizzle/0032).
    const ids = Array.from(new Set(orders.map((x) => String(x.id))));
    const owners = new Map<string, string>(
      ids.length
        ? rowsOf(
            await readQuery(sql`SELECT amphora_order_id, id FROM amphora_stock_holds
                                 WHERE amphora_order_id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`)
          ).map((x) => [String(x.amphora_order_id), String(x.id)])
        : []
    );
    for (const r of batch) {
      const o = ownerOf(r);
      const name = String(r.amphora_name);
      // The batch read was complete: each hold's correlation is none, one or ambiguous.
      const seen = againstBinding(
        r.amphora_order_id ? String(r.amphora_order_id) : null,
        correlateRecords(orders, (x) => x.name === name, (x) => String(x.id)),
        (id) => owners.has(id) && owners.get(id) !== o.holdId
      );
      try {
        if (seen.kind === "conflict") {
          await recordConflict(deps, o, name, seen.conflict, report);
          continue;
        }
        if (seen.kind === "incomplete") continue; // unreachable: the read above was complete
        const amphoraId = seen.kind === "agrees" ? seen.providerId : null;
        const status = seen.kind === "agrees" && seen.record.internal_status ? String(seen.record.internal_status).toUpperCase() : null;
        await observeOne(deps, o, r, amphoraId, status, Number(r.since_ms ?? 0), report);
        // Amphora's id is known (and agrees) now: a release that waited for it may run.
        if (amphoraId) await startAll(deps, o, await waitingReleases(o), report);
      } catch (error) {
        report.failed.push({ hold: o.holdId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  // ── releases ──
  // Accepted by Amphora, awaiting CANCELLED: the engine reads again.
  const awaiting = rowsOf(
    await readQuery(sql`
      SELECT e.id, sh.order_id FROM shipment_effects e
        JOIN return_shipments sh ON sh.id = e.shipment_id
       WHERE e.kind = 'amphora_reserve_release' AND e.stock_hold_id IS NOT NULL AND e.state = 'dispatched'
         AND e.awaiting_confirmation_at IS NOT NULL
       ORDER BY e.recovery_examined_at ASC NULLS FIRST, e.dispatched_at, e.id
       LIMIT ${limit}`)
  );
  for (const e of awaiting) {
    if (Date.now() >= options.deadline) return report;
    try {
      // R1-A9: the same scan position as lifecycle recovery's (drizzle/0036).
      await writeDb(deps.mint(String(e.order_id))).execute(
        sql`UPDATE shipment_effects SET recovery_examined_at = now() WHERE id = ${String(e.id)}`
      );
      const out = await deps.reenter(deps.mint(String(e.order_id)), String(e.id));
      (out.status === "confirmed" ? report.releasesConfirmed : report.releasesAwaiting).push(String(e.id));
    } catch (error) {
      report.failed.push({ hold: String(e.id), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return report;
}

/**
 * Contradictory evidence about one hold's Amphora order (D6-A): recorded on
 * the hold, under its locks, while it is not released — and alerted. Nothing
 * else moves.
 */
async function recordConflict(deps: ObserverDeps, o: Owner, name: string, conflict: IdentityConflict, report: StockHoldReport) {
  const written = await underLocks(deps, o, [
    conflictInsert({
      subject: { stockHoldId: o.holdId },
      resource: "orders",
      correlationKey: name,
      conflict,
      source: "stock-hold-observe",
      when: sql`EXISTS (SELECT 1 FROM amphora_stock_holds w WHERE w.id = ${o.holdId}::uuid AND w.state <> 'released')`,
    }),
  ]);
  if (!written.length) return;
  report.conflicts.push({ hold: o.holdId, kind: conflict.kind });
  await enqueueOpsAlert({
    dedupeKey: `stock-hold-identity-conflict:${o.holdId}:${conflict.kind}:${[...conflict.observedIds].sort().join(",")}`,
    subject: `[returns] EXCHANGE HOLD IDENTITY CONFLICT AT AMPHORA — order ${o.orderId}`,
    body: [
      `Amphora's orders under our name contradict what we hold for an exchange's reservation:`,
      `  ${describeConflict(conflict, name)}.`,
      `Nothing was changed: no status moved, no release was started, and the hold's release waits for you.`,
      ``,
      `Order:       ${o.orderId}`,
      `Submission:  ${o.submissionId}`,
      `Stock hold:  ${o.holdId} (our name ${name}, bound to ${conflict.boundId ?? "nothing"})`,
      ``,
      `Check Amphora: which order (if any) is this hold's? Decide the conflict (until then the hold's release waits):`,
      ...conflictCommands(String(written[0].id)),
      `Or decide the hold itself:`,
      ...stockHoldCommands(o.holdId),
    ].join("\n"),
  });
}

/** One hold's read-back: what Amphora says, written under the hold's locks. */
async function observeOne(
  deps: ObserverDeps,
  o: Owner,
  r: any,
  amphoraId: string | null,
  status: string | null,
  sinceMs: number,
  report: StockHoldReport
) {
  // D6-A: Amphora's id is BOUND, never merged — written only while the hold is
  // unbound or bound to this very id, no other hold owns it, and no conflict
  // is recorded against the hold; every write below carries `agrees`.
  const seen = amphoraId
    ? sql`amphora_order_id = ${amphoraId}::text, amphora_status = COALESCE(${status}::text, amphora_status), observed_at = now()`
    : sql`amphora_status = COALESCE(${status}::text, amphora_status), observed_at = now()`;
  const agrees = sql`${holdUncontested(sql`amphora_stock_holds`)}
    ${amphoraId
      ? sql`AND (amphora_order_id IS NULL OR amphora_order_id = ${amphoraId}::text)
            AND NOT EXISTS (SELECT 1 FROM amphora_stock_holds x WHERE x.amphora_order_id = ${amphoraId}::text AND x.id <> ${o.holdId}::uuid)`
      : sql``}`;
  // P2-1: an `unknown` hold is classified exactly like a `requested` one (a
  // later read may show it reserved or EXCEPTION); any other only needed
  // Amphora's id (its release waits for it).
  // Phase B §3 (D6-A): ownership is decided claim-or-conflict, in the write's
  // own transaction. The `taken` row is inserted FIRST, under the locks, when
  // another hold has (committed) this id — so the guarded write after it reads
  // the hold contested and moves nothing. A write that raced past the check
  // into the unique index (the winner committed while it waited) is proof of
  // the same fact: the `taken` row is written at once, in a fresh statement.
  const boundNow = r.amphora_order_id ? String(r.amphora_order_id) : null;
  const takenConflict: IdentityConflict | null = amphoraId ? { kind: "taken", boundId: boundNow, observedIds: [amphoraId] } : null;
  const takenRow = (c: IdentityConflict) =>
    conflictInsert({
      subject: { stockHoldId: o.holdId },
      resource: "orders",
      correlationKey: String(r.amphora_name),
      conflict: c,
      source: "stock-hold-observe",
      when: sql`EXISTS (SELECT 1 FROM amphora_stock_holds w WHERE w.id = ${o.holdId}::uuid AND w.state <> 'released')
                AND EXISTS (SELECT 1 FROM amphora_stock_holds x WHERE x.amphora_order_id = ${amphoraId}::text AND x.id <> ${o.holdId}::uuid)`,
    });
  const bindEach = async (statements: SQL[]): Promise<any[][]> => {
    if (!takenConflict) return underLocksEach(deps, o, statements);
    let taken: any[];
    let rest: any[][];
    try {
      [taken, ...rest] = await underLocksEach(deps, o, [takenRow(takenConflict), ...statements]);
    } catch (error) {
      if (!bindingIndexRefused(error)) throw error;
      [taken] = await underLocksEach(deps, o, [takenRow(takenConflict)]);
      rest = statements.map(() => []);
    }
    if (taken.length) await recordConflict(deps, o, String(r.amphora_name), takenConflict, report);
    return rest;
  };
  const bind = async (statements: SQL[]): Promise<any[]> => {
    const each = await bindEach(statements);
    return each[each.length - 1] ?? [];
  };
  const open = String(r.state) === "requested" || String(r.state) === "unknown";
  if (!open) {
    if (amphoraId) {
      await bind([sql`UPDATE amphora_stock_holds SET ${seen} WHERE id = ${o.holdId} AND amphora_order_id IS NULL AND ${agrees} RETURNING id`]);
    }
    return;
  }
  const verdict = classifyReserveStatus(status, sinceMs);
  // Still early, or still not allocated for a hold already unknown: what was read is stored, nothing moves.
  if (verdict === "waiting" || (verdict === "unknown" && String(r.state) === "unknown")) {
    if (amphoraId) await bind([sql`UPDATE amphora_stock_holds SET ${seen} WHERE id = ${o.holdId} AND state IN ('requested', 'unknown') AND ${agrees} RETURNING id`]);
    return;
  }
  if (verdict === "reserved") {
    const changed = await bind([
      sql`UPDATE amphora_stock_holds SET state = 'reserved', reserved_at = now(), ${seen}
           WHERE id = ${o.holdId} AND state IN ('requested', 'unknown') AND ${agrees} RETURNING id`,
    ]);
    if (changed.length) report.reserved.push(o.holdId);
    return;
  }
  if (verdict === "short") {
    // L1: an EXCEPTION reservation holds a backorder claim — released at once.
    const [changed, effects] = await bindEach([
      sql`UPDATE amphora_stock_holds SET state = 'short', short_at = now(), ${seen}
           WHERE id = ${o.holdId} AND state IN ('requested', 'unknown') AND ${agrees} RETURNING id`,
      holdReleaseStatement(sql`h.id = ${o.holdId} AND h.state = 'short'`, sql`'short'`),
    ]);
    if (!changed.length) return; // contested or moved meanwhile: nothing released, nothing to tell
    report.short.push(o.holdId);
    await enqueueOpsAlert({
      dedupeKey: `stock-hold-short:${o.holdId}`,
      subject: `[returns] EXCHANGE NOT HELD AT AMPHORA — ${status} — order ${o.orderId}`,
      body: [
        `Amphora could not allocate the replacement of an accepted exchange: its reservation reads ${status}.`,
        `It is being cancelled now (an EXCEPTION reservation keeps a backorder claim on the next unit).`,
        ``,
        `Order:       ${o.orderId}`,
        `Submission:  ${o.submissionId}`,
        `Stock hold:  ${o.holdId} (Amphora order ${amphoraId ?? "?"})`,
        ``,
        `Nothing holds the unit. Settlement re-checks Amphora before the replacement order and holds the`,
        `submission if it is still short; tell the customer by hand if the size will not come back.`,
      ].join("\n"),
    });
    void effects; // started by the caller with the hold's other waiting releases
    return;
  }
  // unknown: never inferred — ops decide.
  const changed = await bind([
    sql`UPDATE amphora_stock_holds SET state = 'unknown', unknown_at = now(), ${seen}
         WHERE id = ${o.holdId} AND state = 'requested' AND ${agrees} RETURNING id`,
  ]);
  if (!changed.length) return;
  report.unknown.push(o.holdId);
  await enqueueOpsAlert({
    dedupeKey: `stock-hold-unknown:${o.holdId}`,
    subject: `[returns] EXCHANGE HOLD AT AMPHORA UNKNOWN — order ${o.orderId}`,
    body: [
      `An accepted exchange's reservation at Amphora is not reserved ${Math.round(sinceMs / 60000)} minutes after it was sent:`,
      `Amphora reads ${status ?? "no order under our name"} (expected PROCESSING_RESERVED_STOCK within ~7 minutes).`,
      ``,
      `Order:       ${o.orderId}`,
      `Submission:  ${o.submissionId}`,
      `Stock hold:  ${o.holdId} (our name ${r.amphora_name}, Amphora order ${amphoraId ?? "?"})`,
      ``,
      `Nothing is inferred: the line still counts as demand, so no other customer can take its unit.`,
      `The observer keeps reading it (a later PROCESSING_RESERVED_STOCK or EXCEPTION moves it). If Amphora`,
      `has no order under our name, or we never read its id, nothing can release it by itself — decide it:`,
      ...stockHoldCommands(o.holdId),
    ].join("\n"),
  });
}

/** The hold's release effects still undispatched (now runnable: Amphora's id is known). */
async function waitingReleases(o: Owner): Promise<string[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT e.id FROM shipment_effects e
       WHERE e.stock_hold_id = ${o.holdId} AND e.kind = 'amphora_reserve_release' AND e.state = 'undispatched'`)
  ).map((e) => String(e.id));
}
