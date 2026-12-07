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
//   nothing-at-amphora  Amphora holds NO order under our name (the reserve
//                       never landed): the hold is released (not-reserved).
//
// Every write takes the hold's submission → shipment → registration prefix
// (R3-5), the one a reserve's or release's claim takes. Undispatched effects
// of a hold that ends are superseded (never sent).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget } from "@/lib/server/identity";
import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";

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
      SELECT h.id, h.submission_id, h.order_id, h.state, h.amphora_name, h.amphora_order_id, h.release_reason, sh.id AS shipment_id
        FROM amphora_stock_holds h
        JOIN return_shipments sh ON sh.submission_id = h.submission_id AND sh.order_id = h.order_id
       WHERE h.id = ${holdId}`)
  );
  if (!hold) return { ok: false, reason: `no hold ${holdId}` };
  if (hold.state === "released") return { ok: false, reason: `hold ${holdId} is already released (${hold.release_reason})` };
  if (d.verb !== "cancelled-by-hand" && hold.amphora_order_id) {
    return { ok: false, reason: `hold ${holdId} already names Amphora order ${hold.amphora_order_id}: use --cancelled-by-hand once it is cancelled there` };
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
  if (decidedRows !== 1) return { ok: false, reason: `hold ${holdId} changed while deciding; read it again` };
  return { ok: true, written: true, summary, decisionId };
}
