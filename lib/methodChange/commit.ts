import "server-only";
// Change-method C4: the commit, as statements the caller appends to its OWN
// transaction after the R3-5 lifecycle locks (submission → shipment →
// registration) and after the statement that decided the change is
// `committed` (the request's deduct or waiver, or the first payment application).
//
// `onlyIf` is that decision, re-read by every statement: the change row is
// `committed` and owes no wake yet (the last statement inserts it). So a
// refusal the deciding statement persisted is never rolled back by a commit
// that does not apply, and a commit that applies is all or nothing (each
// statement asserts its row counts, RG001 `method-change-commit-refused`).
//
// What it writes, in the R3-5 order:
//   1. the agreement (R2-1, lib/settlement/agreementVersion.ts): new totals and
//      line shares, `admission_seq + 1` — a settlement worker that loaded the
//      old money loses its CAS;
//   2. the submission: lane AMPHORA, held by this change (R3-7 revised);
//   3. the shipment: lane AMPHORA;
//   4. the shipment's unclaimed SELF-only notices (K6, lib/lifecycle/
//      selfNotices.ts: instructions, reminder, tracking-rejected,
//      tracking-confirmed) → superseded (R2-9; a dispatched one made the
//      decision refuse);
//   5. the parcel's collection request (cm-plan N1 R2-1, lib/collection/plan.ts),
//      owner `method_change`, with the change's frozen ids and date: its ask
//      (`collection-ask:<request id>`, the parcel's effect) and the parcel's one
//      logical `milestone:collection` notice. The deciding statement refused
//      `collection-already-requested` when the parcel had one (R2-2), so it is
//      asserted here;
//   6. the change's effects (method_change_id): approve `collection:<id>` and
//      the arranging email — the email and the ask wait on the approve (their
//      prerequisites, lib/lifecycle/providers, lib/collection/outcomes.ts);
//   7. the wake it owes the SELF lifecycle (R3-4, lifecycle_wakes).
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import type { Agreement } from "@/lib/agreement";
import { selfOnlyNotice } from "@/lib/lifecycle/selfNotices";
import { rewriteAgreementStatement } from "@/lib/settlement/agreementVersion";
import { planCollectionStatement } from "@/lib/collection/plan";
import { arrangingKey, collectionApproveKey, payLinkKey } from "./keys";
import { changeJustCommitted } from "./states";

export const METHOD_CHANGE_COMMIT_REFUSED = "method-change-commit-refused";

export type CommitTarget = {
  changeId: string;
  submissionId: string;
  orderId: string;
  shipmentId: string;
  agreement: Agreement;
};

/** C4's guard: this change is `committed` and its commit has not been written (no wake owed yet). */
export function commitPending(changeId: string): SQL {
  return sql`(EXISTS (SELECT 1 FROM method_changes mc WHERE mc.id = ${changeId}::uuid AND ${changeJustCommitted(sql`mc`)})
              AND NOT EXISTS (SELECT 1 FROM lifecycle_wakes w WHERE w.method_change_id = ${changeId}::uuid))`;
}

/**
 * A SELF-only notice of this shipment being sent right now (K6: the one set,
 * lib/lifecycle/selfNotices.ts): C4 refuses `self-notice-in-flight`.
 */
export const selfNoticeInFlight = (sh: SQL) =>
  sql`EXISTS (SELECT 1 FROM shipment_effects e WHERE e.shipment_id = ${sh}.id AND ${selfOnlyNotice(sql`e`)} AND e.state = 'dispatched')`;

export function commitStatements(t: CommitTarget): SQL[] {
  const onlyIf = commitPending(t.changeId);
  const refused = `${METHOD_CHANGE_COMMIT_REFUSED}:${t.changeId}`;
  return [
    rewriteAgreementStatement({ id: t.submissionId, orderId: t.orderId }, t.agreement, onlyIf),
    planCollectionStatement({ owner: "method_change", orderId: t.orderId, methodChangeId: t.changeId }, onlyIf),
    sql`SELECT assert_true(NOT ${onlyIf}
                           OR EXISTS (SELECT 1 FROM collection_requests c WHERE c.method_change_id = ${t.changeId}::uuid),
                           ${refused}) AS ok`,
    sql`
      WITH go AS (SELECT ${onlyIf} AS yes),
      s AS (
        UPDATE return_submissions
           SET return_method = 'AMPHORA', holder = 'method_change', holder_method_change = ${t.changeId}::uuid, holder_since = now()
         WHERE id = ${t.submissionId} AND order_id = ${t.orderId} AND return_method = 'SELF' AND holder IS NULL
           AND (SELECT yes FROM go)
        RETURNING id
      ),
      sh AS (
        UPDATE return_shipments
           SET method = 'AMPHORA'
         WHERE id = ${t.shipmentId} AND submission_id = ${t.submissionId} AND order_id = ${t.orderId} AND method = 'SELF'
           AND (SELECT yes FROM go)
        RETURNING id
      ),
      sup AS (
        UPDATE shipment_effects e
           SET state = 'superseded', outcome_at = now(), last_error = ${`method change ${t.changeId}`}
          FROM sh
         WHERE e.shipment_id = sh.id AND ${selfOnlyNotice(sql`e`)}
           AND e.state = 'undispatched'
        RETURNING e.id
      ),
      -- A paid pay link's email is moot: never sent after the commit.
      paid AS (
        UPDATE shipment_effects e
           SET state = 'superseded', outcome_at = now(), last_error = ${`method change ${t.changeId} committed`}
          FROM sh
         WHERE e.shipment_id = sh.id AND e.method_change_id = ${t.changeId}::uuid AND e.kind = 'notify'
           AND e.command_key = ${payLinkKey(t.changeId)} AND e.state = 'undispatched'
        RETURNING e.id
      ),
      eff AS (
        INSERT INTO shipment_effects (shipment_id, kind, command_key, method_change_id)
        SELECT sh.id, k.kind, k.command_key, ${t.changeId}::uuid
          FROM sh, (VALUES ('amphora_approve', ${collectionApproveKey(t.changeId)}),
                           ('notify', ${arrangingKey(t.changeId)})) AS k(kind, command_key)
        RETURNING id, kind
      ),
      wake AS (
        INSERT INTO lifecycle_wakes (submission_id, method_change_id)
        SELECT s.id, ${t.changeId}::uuid FROM s
        RETURNING id
      )
      SELECT assert_true(NOT (SELECT yes FROM go)
                         OR ((SELECT count(*) FROM s) = 1 AND (SELECT count(*) FROM sh) = 1
                             AND (SELECT count(*) FROM eff) = 2 AND (SELECT count(*) FROM wake) = 1),
                         ${refused}) AS ok,
             (SELECT coalesce(json_agg(json_build_object('id', eff.id, 'kind', eff.kind)), '[]'::json) FROM eff) AS effects,
             (SELECT count(*) FROM sup)::int AS superseded`,
  ];
}
