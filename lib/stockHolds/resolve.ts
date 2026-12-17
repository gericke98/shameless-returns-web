import "server-only";
// An operator's decision on ONE Amphora stock hold the system cannot end by
// itself (whole-branch review P1-1, P1-2), recorded as its own row
// (drizzle/0029 `stock_hold_decisions`: who, the evidence, when, its id) in
// the same statement as what it changes. scripts/resolve-stock-hold.ts.
//
//   cancelled-by-hand   Amphora refused our cancel (the order moved past
//                       reservation) and the operator cancelled or settled it
//                       there by hand: the hold is released (reason manual).
//   attach              the hold is `unknown`/`requested` and Amphora's id was
//                       never read back: the operator names the order they
//                       saw. The normal path follows — the observer reads it
//                       by that id's name, its release (if any) may run.
//                       F4 cutover B4 (D6-A): the SAME identity rule as every
//                       automatic binding (lib/server/amphoraIdentity.ts) —
//                       a complete read of Amphora's orders under our name
//                       must show exactly that one id, no other hold may own
//                       it, and no conflict may be recorded against the hold.
//                       Several orders under our name, or one another hold
//                       owns, is recorded as a conflict (on --write) and refused.
//   nothing-at-amphora  Amphora holds NO order under our name (the reserve
//                       never landed): the hold is released (not-reserved).
//
// R1-A3: each decision is an explicit TRANSITION of the hold and its
// reserve's phase (lib/stockHolds/predicates.ts reservePhase), decided under
// the same locks a reserve's claim takes:
//
//   decision            allowed only while the reserve is …
//   nothing-at-amphora  sendable (superseded here, never sent) or not-sent —
//                       never in flight (a POST may still land) nor landed
//                       (Amphora took it: that contradicts "nothing");
//   cancelled-by-hand   landed AND bound to Amphora's order — the one order
//                       a hold's reserve can have made, the one cancelled by
//                       hand; never while a reserve is in flight;
//   attach              anything but sendable — attaching an order while the
//                       reserve could still be sent would give the hold a
//                       second order.
// An in-flight reserve is decided first through its own effect
// (scripts/resolve-effect.ts, send fence included).
//
// Every write takes the hold's submission → shipment → registration prefix
// (R3-5), the one a reserve's or release's claim takes. Undispatched effects
// of a hold that ends are superseded (never sent).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget } from "@/lib/server/identity";
import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";
import { Budget } from "@/lib/budget";
import { getAmphoraOrdersByNames } from "@/lib/server/amphora";
import { LISTING_BUDGET_MS } from "@/lib/server/amphoraListing";
import { againstBinding, conflictInsert, correlate, describeConflict, describeIncomplete, holdUncontested } from "@/lib/server/amphoraIdentity";
import { reservePhase, type ReservePhase } from "./predicates";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type StockHoldDecision =
  | { verb: "cancelled-by-hand"; by: string; evidence: string }
  | { verb: "attach"; amphoraOrderId: string; by: string; evidence: string }
  | { verb: "nothing-at-amphora"; by: string; evidence: string };

export type StockHoldResolution = { ok: true; written: boolean; summary: string; decisionId?: string } | { ok: false; reason: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveStockHold(
  job: SystemTarget,
  holdId: string,
  d: StockHoldDecision,
  opts: { write: boolean }
): Promise<StockHoldResolution> {
  if (!UUID.test(holdId)) return { ok: false, reason: `not a hold id: ${holdId}` };
  if (!d.by.trim()) return { ok: false, reason: "--by is required: who decided" };
  if (!d.evidence.trim()) return { ok: false, reason: "--evidence is required: what you saw" };
  if (d.verb === "attach" && !d.amphoraOrderId.trim()) return { ok: false, reason: "--attach takes --amphora-order-id <id>" };
  const [hold] = rowsOf(
    await readQuery(sql`
      SELECT h.id, h.submission_id, h.order_id, h.state, h.amphora_name, h.amphora_order_id, h.release_reason, sh.id AS shipment_id,
             ${reservePhase(sql`h`)} AS reserve_phase
        FROM amphora_stock_holds h
        JOIN return_shipments sh ON sh.submission_id = h.submission_id AND sh.order_id = h.order_id
       WHERE h.id = ${holdId}`)
  );
  if (!hold) return { ok: false, reason: `no hold ${holdId}` };
  if (hold.state === "released") return { ok: false, reason: `hold ${holdId} is already released (${hold.release_reason})` };
  if (d.verb !== "cancelled-by-hand" && hold.amphora_order_id) {
    return { ok: false, reason: `hold ${holdId} already names Amphora order ${hold.amphora_order_id}: use --cancelled-by-hand once it is cancelled there` };
  }
  const phaseRefusal = transitionRefusal(d.verb, hold.reserve_phase as ReservePhase, holdId, hold.amphora_order_id ? String(hold.amphora_order_id) : null);
  if (phaseRefusal) return { ok: false, reason: phaseRefusal };
  if (d.verb === "attach") {
    const refusal = await attachRefusal(job, hold, d.amphoraOrderId, opts.write);
    if (refusal) return { ok: false, reason: refusal };
  }
  const summary = [
    `Hold ${holdId} (${hold.state}, our name ${hold.amphora_name}, Amphora order ${hold.amphora_order_id ?? "unknown"})`,
    `  order ${hold.order_id}, submission ${hold.submission_id}`,
    `  decision: ${d.verb}${d.verb === "attach" ? ` ${d.amphoraOrderId}` : ""} by ${d.by}`,
    `  evidence: ${d.evidence}`,
  ].join("\n");
  if (!opts.write) return { ok: true, written: false, summary };

  const decisionId = randomUUID();
  // The hold is still live: the decision row is written only then, and every change follows it.
  const decided = sql`
    d AS (
      INSERT INTO stock_hold_decisions (id, hold_id, decision, amphora_order_id, decided_by, evidence)
      SELECT ${decisionId}::uuid, h.id, ${d.verb}, ${d.verb === "attach" ? d.amphoraOrderId : null}::text, ${d.by}, ${d.evidence}
        FROM amphora_stock_holds h
       WHERE h.id = ${holdId} AND h.state <> 'released'
         AND (${d.verb === "cancelled-by-hand"} OR h.amphora_order_id IS NULL)
         AND ${reservePhase(sql`h`)} = ANY (${`{${ALLOWED[d.verb].join(",")}}`}::text[])
         ${d.verb === "cancelled-by-hand" ? sql`AND h.amphora_order_id IS NOT NULL` : sql``}
         ${d.verb === "attach"
           ? sql`AND ${holdUncontested(sql`h`)}
                 AND NOT EXISTS (SELECT 1 FROM amphora_stock_holds o WHERE o.amphora_order_id = ${d.amphoraOrderId} AND o.id <> h.id)`
           : sql``}
      RETURNING hold_id
    )`;
  const ends = (reason: string) => sql`
    WITH ${decided},
    h AS (
      UPDATE amphora_stock_holds h
         SET state = 'released', released_at = now(), release_reason = ${reason},
             release_requested_at = COALESCE(h.release_requested_at, now())
        FROM d WHERE h.id = d.hold_id
      RETURNING h.id
    ),
    e AS (
      UPDATE shipment_effects e
         SET state = 'superseded', outcome_at = now(), last_error = ${`hold ended by an operator (${d.verb}), decision ${decisionId}`}
        FROM d WHERE e.stock_hold_id = d.hold_id AND e.state = 'undispatched'
      RETURNING e.id
    )
    SELECT (SELECT count(*) FROM d)::int AS decided`;
  const statement =
    d.verb === "attach"
      ? sql`
        WITH ${decided},
        h AS (
          UPDATE amphora_stock_holds h SET amphora_order_id = ${d.amphoraOrderId}
            FROM d WHERE h.id = d.hold_id
          RETURNING h.id
        )
        SELECT (SELECT count(*) FROM d)::int AS decided`
      : ends(d.verb === "cancelled-by-hand" ? "manual" : "not-reserved");
  const locks = lifecycleLockPrefix({ submissionId: String(hold.submission_id), orderId: String(hold.order_id) }, String(hold.shipment_id));
  const results = await writeDb(job).transact([...locks, statement]);
  const decidedRows = Number(rowsOf(results[results.length - 1])[0]?.decided ?? 0);
  if (decidedRows !== 1) return { ok: false, reason: `hold ${holdId} changed while deciding (its state or its reserve moved); read it again` };
  return { ok: true, written: true, summary, decisionId };
}

/** R1-A3: the reserve phases each decision is a valid transition from. */
const ALLOWED: Record<StockHoldDecision["verb"], readonly ReservePhase[]> = {
  "nothing-at-amphora": ["sendable", "not-sent"],
  "cancelled-by-hand": ["landed"],
  attach: ["in-flight", "landed", "not-sent"],
};

/** Why `verb` is not a transition from the hold's reserve phase (null: it is). Re-decided under the locks. */
export function transitionRefusal(verb: StockHoldDecision["verb"], phase: ReservePhase, holdId: string, boundId: string | null): string | null {
  if (ALLOWED[verb].includes(phase) && (verb !== "cancelled-by-hand" || boundId !== null)) return null;
  if (phase === "in-flight") {
    return `hold ${holdId}: its reserve was sent and its outcome is not decided — a reservation may still land at Amphora. Decide the reserve effect first (scripts/resolve-effect.ts), then this hold`;
  }
  if (verb === "nothing-at-amphora") {
    return `hold ${holdId}: Amphora took its reserve (confirmed, acknowledged or bound) — "nothing at Amphora" contradicts that. Attach the order (--attach) and cancel it there, then --cancelled-by-hand`;
  }
  if (verb === "cancelled-by-hand") {
    return phase === "landed"
      ? `hold ${holdId}: its reserve landed but no Amphora order is bound to it — attach the order you cancelled first (--attach --amphora-order-id <id>)`
      : `hold ${holdId}: its reserve never reached Amphora — nothing to cancel by hand; use --nothing-at-amphora`;
  }
  return `hold ${holdId}: its reserve has not been sent yet and could still be — attaching an order now would give the hold a second one. End it (--nothing-at-amphora) or let the reserve run`;
}

/**
 * D6-A for an operator's attach: null when Amphora's orders under the hold's
 * name show exactly `amphoraOrderId`, agreeing with the hold (unbound, no
 * conflict recorded) and owned by no other hold; else why not. Contradictory
 * evidence is recorded on the hold when `write`.
 */
async function attachRefusal(job: SystemTarget, hold: any, amphoraOrderId: string, write: boolean): Promise<string | null> {
  const holdId = String(hold.id);
  const name = String(hold.amphora_name);
  const [contested] = rowsOf(
    await readQuery(sql`SELECT count(*)::int AS n FROM provider_identity_conflicts WHERE stock_hold_id = ${holdId}::uuid AND resolved_at IS NULL`)
  );
  if (Number(contested?.n ?? 0) > 0) {
    return `hold ${holdId} has an undecided identity conflict at Amphora: decide it first (scripts/resolve-identity-conflict.ts), or --cancelled-by-hand once cancelled there`;
  }
  const c = await correlate(
    () => getAmphoraOrdersByNames([name], { caller: "stock-hold-attach", budget: Budget.of(LISTING_BUDGET_MS) }),
    (o) => o.name === name,
    (o) => String(o.id)
  );
  let otherOwner: string | null = null;
  if (c.kind === "one") {
    const [row] = rowsOf(
      await readQuery(sql`SELECT id FROM amphora_stock_holds WHERE amphora_order_id = ${c.providerId} AND id <> ${holdId}::uuid`)
    );
    otherOwner = row ? String(row.id) : null;
  }
  const seen = againstBinding(hold.amphora_order_id ? String(hold.amphora_order_id) : null, c, () => otherOwner !== null);
  switch (seen.kind) {
    case "incomplete":
      return `Amphora could not be read completely, so the attach cannot be checked: ${describeIncomplete(seen.failure)}`;
    case "none":
      return `Amphora holds no order named ${name}: nothing to attach (--nothing-at-amphora if the reserve never landed)`;
    case "conflict": {
      if (write) {
        const locks = lifecycleLockPrefix({ submissionId: String(hold.submission_id), orderId: String(hold.order_id) }, String(hold.shipment_id));
        await writeDb(job).transact([
          ...locks,
          conflictInsert({
            subject: { stockHoldId: holdId },
            resource: "orders",
            correlationKey: name,
            conflict: seen.conflict,
            source: "stock-hold-attach",
            when: sql`EXISTS (SELECT 1 FROM amphora_stock_holds w WHERE w.id = ${holdId}::uuid AND w.state <> 'released')`,
          }),
        ]);
      }
      return `refused: ${describeConflict(seen.conflict, name)}`;
    }
    case "agrees":
      if (seen.providerId !== amphoraOrderId) return `Amphora's order named ${name} is ${seen.providerId}, not ${amphoraOrderId}`;
      return null;
  }
}
