// What a definitive "no" on a stock hold's effect does to the hold
// (exchange reservation plan R2-3, R2-5), as the engine's consequence
// statements (lib/lifecycle/effects.ts refusalConsequence): written in the SAME
// statement as the effect's own state change, so no crash can leave one
// without the other.
//
// NOT "use server". Imports nothing request-bound.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Consequence, RefusalOutcome } from "@/lib/lifecycle/effects";
import { holdAlert } from "@/lib/settlement/ledger";
import { settlementEligible } from "@/lib/submissionStates";
import { stockHoldCommands } from "./commands";

/** What the effect's refusal alert tells a human next, per kind. */
export const STOCK_HOLD_REFUSAL_NEXT = {
  amphora_reserve:
    "Nothing was reserved: the exchange's hold has ended. The replacement is not held at Amphora; settlement's own stock check still decides the replacement order.",
  amphora_reserve_release:
    "The reservation may still be held at Amphora, and the hold is not released: if the submission is still to be settled, its settlement is HELD (see the settlement-held alert, which names the commands). Cancel the Amphora order by hand, then record it with scripts/resolve-stock-hold.ts --cancelled-by-hand.",
} as const;

/**
 * The reserve will never hold anything — Amphora refused it (`short`), we
 * withheld or refused it (`not-reserved`: the line ended before it was sent,
 * or its prerequisite failed), or an operator recorded that it never happened
 * (`not-reserved`). Nothing is at Amphora, so the hold ends HERE, with no
 * call: released, with the reason a release already decided (if any) or this
 * one; a release effect still waiting for an Amphora id it will never get is
 * superseded.
 */
export function reserveEnded(
  holdId: string,
  outcome: RefusalOutcome,
  ctx: { orderId: string; submissionId: string | null; reason: string }
): Consequence {
  const reason = outcome === "provider-rejected" ? "short" : "not-reserved";
  return {
    statement: sql`
      UPDATE amphora_stock_holds h
         SET state = 'released', released_at = now(),
             release_reason = COALESCE(h.release_reason, ${reason}::text),
             release_requested_at = COALESCE(h.release_requested_at, now()),
             short_at = CASE WHEN ${reason}::text = 'short' THEN now() ELSE h.short_at END
       WHERE h.id = ${holdId} AND h.order_id = ${ctx.orderId} AND h.state <> 'released'
         AND EXISTS (SELECT 1 FROM changed)
      RETURNING h.id`,
    follow: [
      sql`
        UPDATE shipment_effects r
           SET state = 'superseded', outcome_at = now(), last_error = 'the hold ended: nothing was reserved'
         WHERE r.stock_hold_id = ${holdId} AND r.kind = 'amphora_reserve_release' AND r.state = 'undispatched'
           AND EXISTS (SELECT 1 FROM sub)
        RETURNING r.id`,
    ],
    alert:
      outcome === "provider-rejected"
        ? {
            dedupeKey: `stock-hold-short:${holdId}`,
            subject: `[returns] EXCHANGE NOT HELD AT AMPHORA — refused — order ${ctx.orderId}`,
            body: [
              `Amphora refused to reserve the replacement of an accepted exchange, so nothing holds it.`,
              ``,
              `Order:       ${ctx.orderId}`,
              `Submission:  ${ctx.submissionId ?? "-"}`,
              `Stock hold:  ${holdId}`,
              `Why:         ${ctx.reason}`,
              ``,
              `The hold is released (reason short). Check Amphora's stock for the SKU; settlement re-checks it`,
              `before the replacement order and holds the submission if it is still short.`,
            ].join("\n"),
          }
        : null,
  };
}

/**
 * R2-5: Amphora refused to cancel the reservation (the order moved past
 * reservation), or an operator recorded that the cancel did not happen. The
 * unit is still out of `available`, and the hold never reaches `released`, so
 * the replacement order's claim precondition never holds. If the submission is
 * still to be settled, its settlement is HELD (cause
 * `stock-hold-release-refused`) with its alert: a human decides. The
 * submission row is already locked by the effect write's prefix (R3-5).
 */
export function releaseRefused(
  holdId: string,
  outcome: RefusalOutcome,
  ctx: { orderId: string; submissionId: string | null; reason: string }
): Consequence {
  const settlementHold = randomUUID();
  const submissionId = ctx.submissionId ?? "-";
  const what =
    outcome === "our-refused"
      ? `The release of the reservation that holds this exchange's replacement (stock hold ${holdId}) was refused BEFORE it was sent — nothing reached Amphora:`
      : outcome === "operator-rejected"
        ? `An operator recorded that the release of the reservation (stock hold ${holdId}) did not happen:`
        : `Amphora refused to release the reservation that holds this exchange's replacement (stock hold ${holdId}):`;
  const alert = holdAlert(settlementHold, submissionId, "stock-hold-release-refused", [
    what,
    `  ${ctx.reason}`,
    `The hold is not released, so the replacement order is not created. First, at Amphora: cancel the order`,
    `by hand (or settle the exchange by hand), then record the hold's end:`,
    ...stockHoldCommands(holdId),
    `Then release THIS settlement hold (below) so settlement runs again.`,
  ]);
  return {
    statement: sql`
      INSERT INTO settlement_holds (id, submission_id, cause, detail)
      SELECT ${settlementHold}::uuid, s.id, 'stock-hold-release-refused',
             jsonb_build_object('stockHold', ${holdId}::text, 'reason', ${ctx.reason}::text)
        FROM return_submissions s
       WHERE s.id = (SELECT h.submission_id FROM amphora_stock_holds h WHERE h.id = ${holdId} AND h.order_id = ${ctx.orderId})
         AND ${settlementEligible(sql`s`)}
         AND EXISTS (SELECT 1 FROM changed)
      ON CONFLICT (submission_id) WHERE resolved_at IS NULL DO NOTHING
      RETURNING submission_id AS id`,
    // The admission fence moves with the hold, as every hold writer's does (ledger.ts insertHold).
    follow: [sql`UPDATE return_submissions s SET admission_seq = s.admission_seq + 1 WHERE s.id IN (SELECT id FROM sub) RETURNING s.id`],
    alert: {
      dedupeKey: alert.dedupeKey,
      subject: alert.subject.replace("{order}", ctx.orderId),
      body: alert.body.replace(/\{order\}/g, ctx.orderId),
    },
  };
}
