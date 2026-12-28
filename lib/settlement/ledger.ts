// The database half of the settlement ledger (drizzle/0007, S2 plan L2–L5).
//
// Every transition is ONE conditional statement — `UPDATE … WHERE state = …
// RETURNING` — and the row's state, never a prior read, decides who wins.
// Finalization is one non-interactive transaction (`transact`) serialised on
// the submission row lock. No interactive transaction is ever opened.
//
// NOT "use server": nothing here may be callable from a browser.
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { admissionLocks } from "@/lib/parcels/locks";
import { coverageSql, factDisputeCausesSql } from "@/lib/parcels/receipt";
import { collectionAskInFlight } from "@/lib/collection/predicates";
import { lineHeldAtAmphora } from "@/lib/stockHolds/predicates";
import { holdReleaseCtes } from "@/lib/stockHolds/release";
import db, { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import {
  cancelledState,
  failedSubmission,
  cancellationUnfinished,
  holdsRow,
  isReconciled,
  isReconciliationRecord,
  settlementEligible,
} from "@/lib/submissionStates";
import {
  LEASE_MINUTES,
  ROOT_REFUND_REPLAY_HOURS,
  type Operation,
  type OpKind,
  type OpRequest,
} from "./types";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

declare const dispatched: unique symbol;
/**
 * The row returned by the dispatch UPDATE. Only `dispatch` below produces one,
 * and `send` (lib/settlement/effects.ts) refuses to post without it.
 */
export type DispatchToken = Operation & { readonly [dispatched]: true };

function toOperation(row: any): Operation {
  return {
    id: String(row.id),
    submissionId: String(row.submission_id),
    kind: row.kind as OpKind,
    scopeKey: String(row.scope_key),
    members: (row.members ?? []).map(Number),
    after: row.after ? String(row.after) : null,
    request: (typeof row.request === "string" ? JSON.parse(row.request) : row.request) as OpRequest,
    amountCents: Number(row.amount_cents ?? 0),
    currency: String(row.currency ?? "EUR"),
    state: row.state,
    attempt: Number(row.attempt ?? 0),
    leaseGen: Number(row.lease_gen ?? 0),
    owner: row.owner ? String(row.owner) : null,
    leaseUntil: row.lease_until ? new Date(row.lease_until) : null,
    dispatchedAt: row.dispatched_at ? new Date(row.dispatched_at) : null,
    effectRef: row.effect_ref ?? null,
    evidence: row.evidence ?? null,
    error: row.error ?? null,
  };
}

const lease = sql.raw(`interval '${LEASE_MINUTES} minutes'`);

/**
 * S3 (drizzle/0009): an operation of a `reconciled` submission RECORDS a
 * payment made before the ledger existed (scripts/reconcile-legacy.ts). It is
 * never claimed and never recovered, so no state an operator gives it — not
 * even `rejected`, "no payment happened" — can turn the record into a send.
 * `o` is the settlement_operations alias of every statement that uses it.
 */
const notReconciliation = sql`NOT EXISTS (SELECT 1 FROM return_submissions rs
                                           WHERE rs.id = o.submission_id AND ${isReconciliationRecord(sql`rs`)})`;
const replayWindow = sql.raw(`interval '${ROOT_REFUND_REPLAY_HOURS} hours'`);

/**
 * FX §#7: a hold that blocks settlement of a submission — open, or resolved by
 * hand (`manual`: Santi settled it himself; nothing of it is ever planned or
 * sent again). A `release`d hold blocks nothing.
 */
const blockingHoldOf = (bh: SQL, submissionId: SQL) =>
  sql`${bh}.submission_id = ${submissionId} AND (${bh}.resolved_at IS NULL OR ${bh}.resolution = 'manual')`;
const blockingHold = (submissionId: SQL) => sql`EXISTS (
  SELECT 1 FROM settlement_holds bh WHERE ${blockingHoldOf(sql`bh`, submissionId)})`;

/** A2: an operator owns the submission (`holder = 'manual'`): nothing automated touches it. */
const takenByHand = (submissionId: SQL) => sql`EXISTS (
  SELECT 1 FROM return_submissions th WHERE th.id = ${submissionId} AND th.holder = 'manual')`;

/**
 * A3: an operation frozen in a shape FX no longer runs — read from its frozen
 * request (explicit data), never from deploy timing:
 *   - an exchange_order not obeying the shop's inventory policy;
 *   - a release_hold (no stock-hold draft exists any more);
 *   - any other op of a submission that has an exchange_order, whose own
 *     `after` is not that exchange (it could move before the order exists).
 * `o` is the settlement_operations alias the predicate is evaluated on.
 */
const legacyShape = (o: SQL) => sql`(
  (${o}.kind = 'exchange_order'
     AND (${o}.request #>> '{variables,options,inventoryBehaviour}') IS DISTINCT FROM 'DECREMENT_OBEYING_POLICY')
  OR ${o}.kind = 'release_hold'
  OR (${o}.kind <> 'exchange_order'
      AND EXISTS (SELECT 1 FROM settlement_operations lx
                   WHERE lx.submission_id = ${o}.submission_id AND lx.kind = 'exchange_order'
                     AND ${o}.after IS DISTINCT FROM lx.id)))`;

/** The order number for a hold's alert, read in the statement that writes it. */
const orderNumberOf = (submissionId: SQL) => sql`COALESCE(
  (SELECT ho.order_number FROM return_submissions hs JOIN orders ho ON ho.id = hs.order_id
    WHERE hs.id = ${submissionId}), '(unknown order)')`;

export type HoldCause = "stock-short" | "exchange-rejected" | "legacy-plan" | "operator" | "stock-hold-release-refused";

/**
 * The durable alert a hold writes in its own statement (outbox key
 * `settlement-held:<hold id>`): the order, the submission, the cause, what
 * is short or what Shopify said, and the commands that resolve it. `{order}`
 * is filled in SQL with the order number.
 */
export function holdAlert(holdId: string, submissionId: string, cause: HoldCause, detail: string[]) {
  return {
    dedupeKey: `settlement-held:${holdId}`,
    subject: `[returns] SETTLEMENT HELD — ${cause} — order {order}`,
    body: [
      `Settlement of order {order} (submission ${submissionId}) is HELD: ${cause}.`,
      ...detail,
      ``,
      `Nothing of this submission is planned or sent until the hold is resolved:`,
      `  release (re-check Amphora on the next run):`,
      `    npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-hold.ts --hold ${holdId} --release --evidence "<why>" --write`,
      `  settle it by hand — take it FIRST, before touching Shopify or Stripe, then record it:`,
      `    npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-hold.ts --hold ${holdId} --take --by <you> --write`,
      `    npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-hold.ts --hold ${holdId} --done --evidence "<what was done>" --write`,
    ].join("\n"),
  };
}

/** The alert columns of a hold's outbox row, with `{order}` resolved in SQL. */
export const holdAlertColumns = (alert: ReturnType<typeof holdAlert>, submissionId: SQL) => sql`
  ${alert.dedupeKey},
  replace(${alert.subject}, '{order}', ${orderNumberOf(submissionId)}),
  replace(${alert.body}, '{order}', ${orderNumberOf(submissionId)})`;

// ── reads ──────────────────────────────────────────────────────────────────

export async function getOperation(id: string): Promise<Operation | null> {
  const rows = rowsOf(await readQuery(sql`SELECT * FROM settlement_operations WHERE id = ${id}`));
  return rows[0] ? toOperation(rows[0]) : null;
}

export async function operationsOf(submissionId: string): Promise<Operation[]> {
  const rows = rowsOf(
    await readQuery(
      sql`SELECT * FROM settlement_operations WHERE submission_id = ${submissionId} ORDER BY created_at, scope_key`
    )
  );
  return rows.map(toOperation);
}

/**
 * `claim`'s authorization, as NAMED predicates (F4 cutover D9-A: "reuse the
 * ledger's authorization predicates"): `claim` evaluates them in its UPDATE,
 * and `outstandingOperations` reads each of them as data for the pre-arm
 * report — one definition, so the report can never disagree with the claim.
 * `o` is the settlement_operations alias.
 */
const claimableState = (o: SQL) => sql`(${o}.state IN ('pending', 'rejected')
  OR (${o}.state = 'claimed' AND ${o}.lease_until < now() AND ${o}.dispatched_at IS NULL))`;
/** Its predecessor (`after`) is done, or it has none. */
const dependencyDone = (o: SQL) => sql`(${o}.after IS NULL
  OR EXISTS (SELECT 1 FROM settlement_operations d WHERE d.id = ${o}.after AND d.state = 'done'))`;
/**
 * Exchange reservation plan R2-5/R3-2: the replacement order is claimed only
 * once every Amphora stock hold of its submission is released (its cancel
 * read back CANCELLED): the unit is back in available before orderCreate
 * takes it.
 */
const unreleasedStockHold = (o: SQL) => sql`(${o}.kind = 'exchange_order'
  AND EXISTS (SELECT 1 FROM amphora_stock_holds sh_h WHERE sh_h.submission_id = ${o}.submission_id AND sh_h.state <> 'released'))`;

/**
 * What `claim` decides about an operation, each predicate as data (D9-A,
 * R2-9): its execution eligibility — separate from settlement's dependency
 * READINESS (lib/settlement/readiness.ts), which the report shows apart.
 * `claimable` is exactly `claim`'s conjunction; a dispatched op is never
 * claimed (recovery re-enters it through evidence, `takeOver`).
 */
export type ExecutionEligibility = {
  claimableState: boolean;
  /** S3: a record of a payment made before the ledger: never claimed. */
  reconciliationRecord: boolean;
  dependencyDone: boolean;
  blockingHolds: Array<{ id: string; cause: string; resolution: string | null }>;
  takenByHand: boolean;
  /** An exchange_order's submission's stock holds not yet released (ids). */
  unreleasedStockHolds: string[];
  /** A3: frozen in a shape `claim` refuses (and holds the submission for). */
  legacyShape: boolean;
  claimable: boolean;
};

export type OutstandingOperation = Operation & { submissionState: string; submissionHolder: string | null; eligibility: ExecutionEligibility };

/** Every operation not finished (not done, not void), with `claim`'s own predicates as data. Read-only. */
export async function outstandingOperations(): Promise<OutstandingOperation[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT o.*, s.state AS submission_state, s.holder AS submission_holder,
             ${claimableState(sql`o`)} AS claimable_state,
             NOT ${notReconciliation} AS reconciliation_record,
             ${dependencyDone(sql`o`)} AS dependency_done,
             ${takenByHand(sql`o.submission_id`)} AS taken_by_hand,
             ${legacyShape(sql`o`)} AS legacy_shape,
             (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', bh.id, 'cause', bh.cause, 'resolution', bh.resolution)
                                        ORDER BY bh.created_at, bh.id), '[]'::jsonb)
                FROM settlement_holds bh WHERE ${blockingHoldOf(sql`bh`, sql`o.submission_id`)}) AS blocking_holds,
             (CASE WHEN o.kind = 'exchange_order'
                   THEN (SELECT COALESCE(jsonb_agg(sh_h.id ORDER BY sh_h.id), '[]'::jsonb) FROM amphora_stock_holds sh_h
                          WHERE sh_h.submission_id = o.submission_id AND sh_h.state <> 'released')
                   ELSE '[]'::jsonb END) AS unreleased_stock_holds
        FROM settlement_operations o
        JOIN return_submissions s ON s.id = o.submission_id
       WHERE o.state NOT IN ('done', 'void')
       ORDER BY o.created_at, o.scope_key
    `)
  );
  const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v ?? []);
  const yes = (v: unknown) => v === true || v === "t";
  return rows.map((r) => {
    const eligibility: Omit<ExecutionEligibility, "claimable"> = {
      claimableState: yes(r.claimable_state),
      reconciliationRecord: yes(r.reconciliation_record),
      dependencyDone: yes(r.dependency_done),
      blockingHolds: (json(r.blocking_holds) as any[]).map((h) => ({
        id: String(h.id),
        cause: String(h.cause),
        resolution: h.resolution == null ? null : String(h.resolution),
      })),
      takenByHand: yes(r.taken_by_hand),
      unreleasedStockHolds: (json(r.unreleased_stock_holds) as any[]).map(String),
      legacyShape: yes(r.legacy_shape),
    };
    return {
      ...toOperation(r),
      submissionState: String(r.submission_state),
      submissionHolder: r.submission_holder == null ? null : String(r.submission_holder),
      eligibility: { ...eligibility, claimable: claimable(eligibility) },
    };
  });
}

/** `claim`'s conjunction over the predicates read as data. */
export function claimable(e: Omit<ExecutionEligibility, "claimable">): boolean {
  return (
    e.claimableState &&
    !e.reconciliationRecord &&
    e.dependencyDone &&
    e.blockingHolds.length === 0 &&
    !e.takenByHand &&
    e.unreleasedStockHolds.length === 0 &&
    !e.legacyShape
  );
}

export type SubmissionForAdmission = {
  id: string;
  orderId: string;
  state: string;
  tender: "refund" | "credit";
  currency: string;
  residualCents: number;
  holder: string | null;
  admissionSeq: number;
  provenance: string;
};

export type SubmissionLineRow = {
  productsorderId: number;
  /** The order line item this line returns, as S1 froze it (bare id or gid). */
  shopifyLineItemId: string;
  quantity: number;
  action: string;
  newVariantId: string | null;
  payCents: number;
  stripeFundedCents: number;
  returnedCents: number;
  fulfillmentLineItemId: string | null;
  returnLineItemId: string | null;
  reverseFulfillmentLineItemId: string | null;
  settledAt: Date | null;
};

export async function loadSubmission(
  submissionId: string
): Promise<{ submission: SubmissionForAdmission; lines: SubmissionLineRow[] } | null> {
  const [s] = rowsOf(
    await readQuery(sql`SELECT * FROM return_submissions WHERE id = ${submissionId}`)
  );
  if (!s) return null;
  const lines = rowsOf(
    await readQuery(
      sql`SELECT * FROM submission_lines WHERE submission_id = ${submissionId} ORDER BY productsorder_id`
    )
  );
  return {
    submission: {
      id: String(s.id),
      orderId: String(s.order_id),
      state: String(s.state),
      tender: s.tender,
      currency: String(s.currency),
      residualCents: Number(s.residual_cents),
      holder: s.holder ?? null,
      admissionSeq: Number(s.admission_seq),
      provenance: String(s.provenance),
    },
    lines: lines.map((l) => ({
      productsorderId: Number(l.productsorder_id),
      shopifyLineItemId: String(l.shopify_line_item_id),
      quantity: Number(l.quantity),
      action: String(l.action),
      newVariantId: l.new_variant_id ?? null,
      payCents: Number(l.pay_cents),
      stripeFundedCents: Number(l.stripe_funded_cents),
      returnedCents: Number(l.returned_cents),
      fulfillmentLineItemId: l.fulfillment_line_item_id ?? null,
      returnLineItemId: l.return_line_item_id ?? null,
      reverseFulfillmentLineItemId: l.reverse_fulfillment_line_item_id ?? null,
      settledAt: l.settled_at ? new Date(l.settled_at) : null,
    })),
  };
}

/**
 * The accepted submission a productsorder row currently belongs to: the one
 * whose line carries the SAME Shopify return line item the row carries. That
 * id is Shopify's, stable and explicit; a row reset by a cancellation carries
 * none and so belongs to nothing.
 */
export async function submissionOfRow(productsorderId: number): Promise<string | null> {
  // Read-only by construction (F1 spec §10): shared with admission and admin
  // approvals, so it takes no order capability; Postgres refuses any write.
  const rows = rowsOf(
    await readQuery(sql`
      SELECT sl.submission_id
        FROM submission_lines sl
        JOIN return_submissions s ON s.id = sl.submission_id
        JOIN productsorder p ON p.id = sl.productsorder_id
       WHERE sl.productsorder_id = ${productsorderId}
         AND ${settlementEligible(sql`s`)}
         AND sl.return_line_item_id IS NOT NULL
         AND sl.return_line_item_id = p.return_line_item_id
    `)
  );
  if (rows.length > 1) {
    throw new Error(`row ${productsorderId} belongs to ${rows.length} accepted submissions`);
  }
  return rows[0] ? String(rows[0].submission_id) : null;
}

/**
 * Rev 7.1 change 7: the submission that OWNS a productsorder row (R2 OWN,
 * lib/submissionStates.ts `holdsRow`: an accepted one by the Shopify return
 * line item both carry, a processing or failed one by the row id) — the
 * ownership question. "May settlement run on it?" is `submissionOfRow`
 * (accepted only). The one-holder index (drizzle/0017) allows one owner.
 */
export async function ownerOfRow(productsorderId: number): Promise<string | null> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT DISTINCT sl.submission_id
        FROM submission_lines sl
        JOIN return_submissions s ON s.id = sl.submission_id
        JOIN productsorder p ON p.id = sl.productsorder_id
       WHERE sl.productsorder_id = ${productsorderId}
         AND ${holdsRow(sql`s`, sql`sl`, sql`p`)}
    `)
  );
  if (rows.length > 1) {
    throw new Error(`row ${productsorderId} is owned by ${rows.length} submissions`);
  }
  return rows[0] ? String(rows[0].submission_id) : null;
}

/** The first of `ids` a human disposed (line_dispositions), or null. */
export async function firstDisposition(ids: readonly number[]): Promise<{ productsorderId: number; disposition: string } | null> {
  if (ids.length === 0) return null;
  const [row] = rowsOf(
    await readQuery(sql`SELECT productsorder_id, disposition FROM line_dispositions
                         WHERE productsorder_id = ANY (${`{${ids.map(Number).join(",")}}`}::int[])
                         ORDER BY productsorder_id LIMIT 1`)
  );
  return row ? { productsorderId: Number(row.productsorder_id), disposition: String(row.disposition) } : null;
}

/**
 * S3: the reconciliation records (drizzle/0009) that still stand on these
 * rows — an operation of a `reconciled` submission that is done (the line was
 * paid before the ledger) or unresolved (a human has not decided). Nothing
 * may record or admit a new payment for such a row; one an operator marked
 * `rejected` ("no payment happened") no longer stands.
 *
 * The one exception is explicit data: a `swap` approval (drizzle/0010, D1)
 * pays the owed part of an exchange the reconciliation found DONE — so a done
 * `exchange_order` record does not hold a line approved on that basis. Pass
 * the lines' approval bases in `approved`.
 */
export async function standingReconciliations(
  productsorderIds: readonly number[],
  approved: ReadonlyMap<number, ApprovalBasis> = new Map()
): Promise<Map<number, { opId: string; state: string; kind: string }>> {
  if (productsorderIds.length === 0) return new Map();
  // Read-only by construction (F1 spec §10), as `submissionOfRow`.
  const rows = rowsOf(
    await readQuery(sql`
      SELECT m.po, o.id, o.state, o.kind
        FROM settlement_operations o
        JOIN return_submissions s ON s.id = o.submission_id AND ${isReconciled(sql`s`)}
        CROSS JOIN LATERAL unnest(o.members) AS m(po)
       WHERE o.state <> 'rejected'
         AND m.po IN (SELECT (jsonb_array_elements_text(${JSON.stringify(productsorderIds)}::jsonb))::int)
    `)
  );
  const out = new Map<number, { opId: string; state: string; kind: string }>();
  for (const r of rows) {
    const po = Number(r.po);
    const swapOverDoneExchange = approved.get(po) === "swap" && r.state === "done" && r.kind === "exchange_order";
    if (!swapOverDoneExchange) out.set(po, { opId: String(r.id), state: String(r.state), kind: String(r.kind) });
  }
  return out;
}

export type ApprovalBasis = "unpaid" | "swap";
export type Approval = { productsorderId: number; basis: ApprovalBasis; amountCents: number };

/** Santi's approvals (drizzle/0010) recorded with this submission, by line. */
export async function approvalsOf(submissionId: string): Promise<Map<number, Approval>> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT productsorder_id, basis, amount_cents FROM settlement_approvals WHERE submission_id = ${submissionId}
    `)
  );
  return new Map(
    rows.map((r) => [
      Number(r.productsorder_id),
      { productsorderId: Number(r.productsorder_id), basis: r.basis as ApprovalBasis, amountCents: Number(r.amount_cents) },
    ])
  );
}

// ── L3: admission, one statement ───────────────────────────────────────────

export type NewOperation = {
  id: string;
  kind: OpKind;
  scope_key: string;
  members: number[];
  after: string | null;
  request: OpRequest;
  amount_cents: number;
  currency: string;
};

/**
 * F1 (Codex F4-2/3 review): the observation an AUTOMATIC admission decided
 * from — per parcel its gate approved, the `fact_version` it read. Manual
 * paths (admin settle, recovery, reconcile-legacy) carry none.
 */
export type ObservationAuthority = ReadonlyArray<{ registrationId: string; factVersion: number }>;
export const OBSERVATION_CHANGED = "observation-changed";

/**
 * F1: under the registration lock, may this automatic admission still decide
 * from the facts its gate read? For every live parcel of the expanded unit:
 * no exception or out-of-rank status stored, no open dispute investigation
 * (terminal_conflict, provider_status, status_exception), and the authority
 * names it at its current `fact_version`. F1b (Codex verify of 1651cc3):
 * EVERY parcel of the unit, reserved or not — an earlier reservation does
 * not vouch for facts that moved since (an ordinary transition to
 * FINISHED_REJECTED opens no dispute; only the version shows it).
 */
function observationStillHolds(rows: readonly number[], authority: ObservationAuthority | undefined): SQL {
  if (!authority) return sql`true`;
  const ids = sql`${`{${rows.map(Number).join(",")}}`}::int[]`;
  return sql`NOT EXISTS (
      SELECT 1
        FROM parcel_lines l
        JOIN parcel_registrations r ON r.id = l.registration_id
        LEFT JOIN jsonb_to_recordset(${JSON.stringify(authority)}::jsonb) AS a("registrationId" uuid, "factVersion" integer)
               ON a."registrationId" = r.id
       WHERE l.productsorder_id = ANY (${ids}) AND l.registration_state = 'live'
         AND (r.status_exception IS NOT NULL
              OR r.provider_status IS NOT NULL
              OR EXISTS (SELECT 1 FROM parcel_investigations i
                          WHERE i.registration_id = r.id AND i.resolved_at IS NULL
                            AND i.cause = ANY (${factDisputeCausesSql()}))
              OR a."factVersion" IS DISTINCT FROM r.fact_version))`;
}

/**
 * Why a guarded admission commit wrote nothing — each predicate of its CAS,
 * read in the SAME statement (after the locks, one snapshot), so the caller
 * gets the refusal as data, never by re-reading or retrying (plan R2-3,
 * P1-3). `contention`: every ownership predicate held, only the submission's
 * `admission_seq` moved since the caller prepared — someone else admitted or
 * held it in between; the next scheduled run reads again.
 */
export type AdmissionGuard =
  | { kind: "not-accepted"; state: string }
  | { kind: "holder"; holder: string }
  | { kind: "settlement-hold"; holdId: string; cause: HoldCause; resolution: "manual" | null }
  | { kind: "disposed"; productsorderId: number; disposition: string }
  | { kind: "observation-changed" }
  | { kind: "collection-ask" }
  | { kind: "receipt"; productsorderId: number; registrationId: string | null; sku: string | null; outcome: string }
  | { kind: "reservation-missing"; productsorderId: number }
  | { kind: "cap-reached"; runAdmissions: number }
  | { kind: "contention" };

/** R1-A2: a capped run's slot (drizzle/0035): `index` in 1..`cap`, spent by at most one admission of the run. */
export type RunSlot = { index: number; cap: number };

/**
 * R1-A2: the database's own definitive refusal of a slot — the server
 * answered and rolled the whole admission back: the slot is another
 * admission's (its unique index, after waiting for an in-flight holder), or
 * it lies past the run's cap (its CHECK). Read from the error's SQLSTATE and
 * constraint name, never its text.
 */
export function slotRefused(error: any): boolean {
  const code = error?.code ?? error?.cause?.code;
  const constraint = error?.constraint ?? error?.cause?.constraint;
  return (
    (code === "23505" && constraint === "settlement_admissions_run_slot_uq") ||
    (code === "23514" && constraint === "settlement_admissions_run_slot_check")
  );
}

export type InsertAdmissionResult =
  | {
      admitted: true;
      admissionId: string;
      admissionSeq: number;
      /** The operations THIS commit inserted (settlement_admissions.operation_ids). */
      operationIds: string[];
      /** Exchange reservation plan R3-2: the Amphora stock-hold releases this admission inserted (start after commit). */
      releases: string[];
      /** Admissions committed under this run, this one included (the cap's authority). */
      runAdmissions: number;
    }
  | { admitted: false; guard: AdmissionGuard; runAdmissions: number };

/**
 * Take the submission for settlement and write every operation in ONE
 * statement — and, in that statement, the admission's own record
 * (settlement_admissions, drizzle/0031): its id (chosen by the caller before
 * the commit), its run, the rows it admitted and the operations it inserted.
 * Zero rows from `s` means a concurrent admission (or hold) bumped the
 * sequence, a cancellation or an operator holds the submission, a hold
 * blocks it (FX §#7), the run's cap is reached (D2-A: counted HERE, from the
 * admission records, before anything is dispatched), or — F4-4a R3-1 — the
 * receipt does not cover every row of the expanded unit: nothing is written,
 * and `guard` says which predicate refused.
 *
 * F4-4a: the statement runs after the R3-5 locks (submission, its shipments,
 * the live parcels of `rows` ORDER BY id — lib/parcels/locks.ts), so its
 * coverage read (lib/parcels/receipt.ts `coverageSql`, a fresh READ COMMITTED
 * snapshot taken after the locks) sees every reservation committed before it,
 * and the reservations it inserts for `rows` (once per line, never released;
 * a line already reserved reuses its reservation) are capacity-checked again
 * by the table's trigger. Two admissions of one parcel cannot both spend a unit.
 */
export async function insertAdmission(cap: WriteCapability, input: {
  /** D2-A: the admission's identity, chosen before the commit. */
  admissionId: string;
  /** D2-A: the run this admission belongs to (what the cap counts). */
  runId: string;
  /**
   * R1-A2 (drizzle/0035): the run's slot this admission spends, 1..cap, chosen
   * by the caller before the commit — unique per run, so an in-flight
   * admission holding a slot makes Postgres wait and refuse a second holder.
   * The commit also refuses once `runId` committed `cap`. Absent: no cap
   * (manual paths).
   */
  slot?: RunSlot;
  submissionId: string;
  seenSeq: number;
  /** The EXPANDED admission unit (admission.ts expandAdmission): every row whose goods it admits. */
  rows: number[];
  /** Money-only rows (an approved payment on a closed/processed return): never reserve; must already hold one. */
  reservedOnly?: number[];
  ops: NewOperation[];
  reverseFulfillment: Array<{ productsorder_id: number; rfo: string }>;
  /** F1: an automatic admission's observation authority; absent for manual paths. */
  authority?: ObservationAuthority;
}): Promise<InsertAdmissionResult> {
  const intArray = (xs: readonly number[]) => sql`${`{${xs.map((p) => Number(p)).join(",")}}`}::int[]`;
  const ids = intArray(input.rows);
  const all = [...input.rows, ...(input.reservedOnly ?? [])];
  const allIds = intArray(all);
  const reservedOnly = intArray(input.reservedOnly ?? []);
  const runCap = input.slot?.cap ?? null;
  const results = await writeDb(cap).transact([
    ...admissionLocks(input.submissionId, all),
    sql`
    WITH guard AS (
      SELECT
        rs.admission_seq = ${input.seenSeq} AS seq_ok,
        ${settlementEligible(sql`rs`)} AS eligible,
        rs.state,
        rs.holder,
        ${observationStillHolds(all, input.authority)} AS observed,
        -- cm-plan N1 R2-3: a parcel of this submission has its collection ask in
        -- flight (dispatched, or unknown until resolve-effect). Read here, under
        -- the submission → shipments → parcels prefix the ask's claim also takes,
        -- so no claim can land between this check and the write.
        EXISTS (SELECT 1 FROM return_shipments ash
                 WHERE ash.submission_id = rs.id AND ash.registration_id IS NOT NULL
                   AND ${collectionAskInFlight(sql`ash.registration_id`)}) AS asking,
        (SELECT json_build_object('id', bh.id, 'cause', bh.cause, 'resolution', bh.resolution)
           FROM settlement_holds bh WHERE ${blockingHoldOf(sql`bh`, sql`rs.id`)}
          ORDER BY (bh.resolved_at IS NULL) DESC, bh.created_at DESC LIMIT 1) AS hold,
        (SELECT json_build_object('po', c.productsorder_id, 'registration', c.registration_id, 'sku', c.sku, 'outcome', c.outcome)
           FROM (${coverageSql(input.rows)}) c WHERE c.outcome <> 'covered'
          ORDER BY c.productsorder_id LIMIT 1) AS uncovered,
        -- Codex F2: a disposed row is terminal — never admitted (the row disposition, lib/parcels/dispositions.ts, takes the same locks)
        (SELECT json_build_object('po', d.productsorder_id, 'disposition', d.disposition)
           FROM line_dispositions d WHERE d.productsorder_id = ANY (${allIds})
          ORDER BY d.productsorder_id LIMIT 1) AS disposed,
        (SELECT min(m.po) FROM unnest(${reservedOnly}) AS m(po)
          WHERE NOT EXISTS (SELECT 1 FROM receipt_reservations x WHERE x.productsorder_id = m.po)) AS reservation_missing,
        (SELECT count(*) FROM settlement_admissions sa WHERE sa.run_id = ${input.runId}::uuid)::int AS run_admissions
        FROM return_submissions rs WHERE rs.id = ${input.submissionId}
    ),
    s AS (
      UPDATE return_submissions
         SET admission_seq = admission_seq + 1,
             holder_since = CASE WHEN holder = 'settlement' THEN holder_since ELSE now() END,
             holder = 'settlement'
       WHERE id = ${input.submissionId}
         AND admission_seq = ${input.seenSeq}
         AND ${settlementEligible(sql`return_submissions`)}
         AND (holder IS NULL OR holder = 'settlement')
         AND (SELECT observed AND NOT asking AND hold IS NULL AND uncovered IS NULL AND disposed IS NULL
                     AND reservation_missing IS NULL
                     AND (${runCap}::int IS NULL OR run_admissions < ${runCap}::int)
                FROM guard)
      RETURNING id, admission_seq
    ),
    resv AS (
      INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source)
      SELECT l.productsorder_id, l.registration_id, l.order_id, l.sku, l.quantity, 'admission'
        FROM s, parcel_lines l
       WHERE l.productsorder_id = ANY (${ids}) AND l.registration_state = 'live'
         AND NOT EXISTS (SELECT 1 FROM receipt_reservations x WHERE x.productsorder_id = l.productsorder_id)
      RETURNING 1
    ),
    rfo AS (
      UPDATE submission_lines sl
         SET reverse_fulfillment_line_item_id = r.rfo
        FROM s, jsonb_to_recordset(${JSON.stringify(input.reverseFulfillment)}::jsonb)
             AS r(productsorder_id integer, rfo text)
       WHERE sl.submission_id = s.id
         AND sl.productsorder_id = r.productsorder_id
         AND sl.reverse_fulfillment_line_item_id IS NULL
      RETURNING 1
    ),
    ins AS (
      INSERT INTO settlement_operations
        (id, submission_id, kind, scope_key, members, after, request, amount_cents, currency)
      SELECT o.id, s.id, o.kind, o.scope_key, o.members, o.after, o.request, o.amount_cents, o.currency
        FROM s, jsonb_to_recordset(${JSON.stringify(input.ops)}::jsonb) AS o(
          id uuid, kind text, scope_key text, members integer[], after uuid,
          request jsonb, amount_cents integer, currency text)
      ON CONFLICT (scope_key) DO NOTHING
      RETURNING id
    ),
    -- D2-A: the admission's own record, in its own statement: it commits with
    -- the CAS, the reservations and the operations, or not at all.
    adm AS (
      INSERT INTO settlement_admissions (id, run_id, submission_id, admission_seq, members, operation_ids, run_slot, run_cap)
      SELECT ${input.admissionId}::uuid, ${input.runId}::uuid, s.id, s.admission_seq, ${allIds},
             COALESCE((SELECT array_agg(ins.id ORDER BY ins.id) FROM ins), '{}'::uuid[]),
             ${input.slot?.index ?? null}::int, ${runCap}::int
        FROM s
      RETURNING id, admission_seq, operation_ids
    ),
    -- Exchange reservation plan R3-2: settlement ends the submission's Amphora
    -- stock holds, in the admission's own statement and locks (submission →
    -- shipments → parcels): every live hold's release (reason settled), or
    -- its release here when nothing was ever sent. The replacement order's
    -- claim waits until every hold is released (claim, below).
    --
    -- It releases ALL of the submission's live holds, not only the rows this
    -- call admits: the replacement order's claim precondition is "every hold
    -- of the submission released", so a hold left live here would block that
    -- order forever. P2-6: each release names that replacement order
    -- (settled_for_op) — the existing one, else the one planned here — so the
    -- send-time re-check knows the returned unit is its own.
    ${holdReleaseCtes(
      "rel",
      sql`h.submission_id = ${input.submissionId}`,
      sql`'settled'`,
      sql`EXISTS (SELECT 1 FROM s)`,
      sql`COALESCE((SELECT xo.id FROM settlement_operations xo
                     WHERE xo.submission_id = ${input.submissionId} AND xo.kind = 'exchange_order'),
                   ${input.ops.find((o) => o.kind === "exchange_order")?.id ?? null}::uuid)`
    )}
    SELECT (SELECT count(*) FROM adm)::int AS admitted,
           (SELECT admission_seq FROM adm) AS admission_seq,
           (SELECT COALESCE(array_to_json(operation_ids), '[]'::json) FROM adm) AS operation_ids,
           (SELECT count(*) FROM resv)::int AS reserved,
           (SELECT count(*) FROM rfo)::int AS frozen,
           (SELECT row_to_json(guard) FROM guard) AS guard,
           (SELECT COALESCE(json_agg(id), '[]'::json) FROM rel_e) AS releases
  `,
  ]);
  const row = (results[results.length - 1] ?? [])[0] ?? {};
  const json = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);
  const guard = json(row.guard) as any;
  if (!guard) throw new Error(`insertAdmission: submission ${input.submissionId} does not exist`);
  const runAdmissions = Number(guard.run_admissions ?? 0);
  if (Number(row.admitted) === 1) {
    return {
      admitted: true,
      admissionId: input.admissionId,
      admissionSeq: Number(row.admission_seq),
      operationIds: (json(row.operation_ids) ?? []).map(String),
      releases: (json(row.releases) ?? []).map(String),
      runAdmissions: runAdmissions + 1,
    };
  }
  return { admitted: false, guard: guardOf(guard, runCap), runAdmissions };
}

/**
 * The refused predicate, in the order the CAS is read: the observation and
 * the collection ask first (they are the facts the automatic gate decided
 * from), then ownership (state, holder, hold, dispositions), the goods, the
 * run's cap, and last the fence alone.
 */
function guardOf(g: any, runCap: number | null): AdmissionGuard {
  if (g.observed === false) return { kind: "observation-changed" };
  if (g.asking === true) return { kind: "collection-ask" };
  if (g.eligible !== true) return { kind: "not-accepted", state: String(g.state) };
  if (g.holder !== null && g.holder !== undefined && g.holder !== "settlement") return { kind: "holder", holder: String(g.holder) };
  if (g.hold) {
    const hold = typeof g.hold === "string" ? JSON.parse(g.hold) : g.hold;
    return { kind: "settlement-hold", holdId: String(hold.id), cause: hold.cause, resolution: hold.resolution ?? null };
  }
  if (g.disposed) {
    const d = typeof g.disposed === "string" ? JSON.parse(g.disposed) : g.disposed;
    return { kind: "disposed", productsorderId: Number(d.po), disposition: String(d.disposition) };
  }
  if (g.uncovered) {
    const c = typeof g.uncovered === "string" ? JSON.parse(g.uncovered) : g.uncovered;
    return {
      kind: "receipt",
      productsorderId: Number(c.po),
      registrationId: c.registration ? String(c.registration) : null,
      sku: c.sku ?? null,
      outcome: String(c.outcome),
    };
  }
  if (g.reservation_missing !== null && g.reservation_missing !== undefined) {
    return { kind: "reservation-missing", productsorderId: Number(g.reservation_missing) };
  }
  if (runCap !== null && Number(g.run_admissions) >= runCap) return { kind: "cap-reached", runAdmissions: Number(g.run_admissions) };
  return { kind: "contention" };
}

/**
 * D2-A: an admission whose commit answer was lost, read back by its own id —
 * the only authority on whether THIS commit happened (never "some operation
 * exists for the submission": an earlier or a competing admission would
 * look the same). Null: no such admission committed.
 */
export async function admissionRecord(admissionId: string): Promise<{
  admissionId: string;
  runId: string;
  submissionId: string;
  admissionSeq: number;
  members: number[];
  operationIds: string[];
} | null> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT id, run_id, submission_id, admission_seq, members, operation_ids
                          FROM settlement_admissions WHERE id = ${admissionId}::uuid`)
  );
  if (!row) return null;
  return {
    admissionId: String(row.id),
    runId: String(row.run_id),
    submissionId: String(row.submission_id),
    admissionSeq: Number(row.admission_seq),
    members: (row.members ?? []).map(Number),
    operationIds: (row.operation_ids ?? []).map(String),
  };
}

/** D2-A: how many admissions a run has committed — the cap's authority. */
export async function runAdmissionCount(runId: string): Promise<number> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT count(*)::int AS n FROM settlement_admissions WHERE run_id = ${runId}::uuid`)
  );
  return Number(row?.n ?? 0);
}


// ── FX §#7: holds, on the admission fence ─────────────────────────────────

export type ShortfallDetail = Array<{ sku: string; need: number; available: number; earlier: number }>;

const shortfallLines = (short: ShortfallDetail) =>
  short.map((x) => `  ${x.sku}: need ${x.need}, Amphora available ${x.available}, promised earlier ${x.earlier}`);

/**
 * Admission found Amphora short: hold the submission instead of planning it.
 * ONE statement: the submission CAS (exactly insertAdmission's), the hold
 * row, its outbox row. A worker that read "enough" and one that recorded
 * "short" on the same seen sequence cannot both win.
 */
export async function insertHold(cap: WriteCapability, input: {
  submissionId: string;
  seenSeq: number;
  short: ShortfallDetail;
}): Promise<{ held: boolean; holdId: string }> {
  const holdId = randomUUID();
  const alert = holdAlert(holdId, input.submissionId, "stock-short", [
    `Amphora cannot cover the replacement:`,
    ...shortfallLines(input.short),
  ]);
  const result = await writeDb(cap).execute(sql`
    WITH s AS (
      UPDATE return_submissions
         SET admission_seq = admission_seq + 1
       WHERE id = ${input.submissionId}
         AND admission_seq = ${input.seenSeq}
         AND ${settlementEligible(sql`return_submissions`)}
         AND (holder IS NULL OR holder = 'settlement')
      RETURNING id
    ),
    h AS (
      INSERT INTO settlement_holds (id, submission_id, cause, detail)
      SELECT ${holdId}, s.id, 'stock-short', ${JSON.stringify({ short: input.short })}::jsonb FROM s
      ON CONFLICT (submission_id) WHERE resolved_at IS NULL DO NOTHING
      RETURNING id, submission_id
    ),
    a AS (
      INSERT INTO ops_alerts (dedupe_key, subject, body)
      SELECT ${holdAlertColumns(alert, sql`h.submission_id`)} FROM h
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM h)::int AS held
  `);
  return { held: Number(rowsOf(result)[0]?.held ?? 0) === 1, holdId };
}

export type Hold = {
  id: string;
  submissionId: string;
  cause: HoldCause;
  exchangeOperationId: string | null;
  detail: unknown;
  createdAt: Date;
  takenBy: string | null;
  takenAt: Date | null;
  resolution: "release" | "manual" | null;
  resolvedAt: Date | null;
};

function toHold(row: any): Hold {
  return {
    id: String(row.id),
    submissionId: String(row.submission_id),
    cause: row.cause,
    exchangeOperationId: row.exchange_operation_id ? String(row.exchange_operation_id) : null,
    detail: typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail,
    createdAt: new Date(row.created_at),
    takenBy: row.taken_by ?? null,
    takenAt: row.taken_at ? new Date(row.taken_at) : null,
    resolution: row.resolution ?? null,
    resolvedAt: row.resolved_at ? new Date(row.resolved_at) : null,
  };
}

/** The hold that blocks this submission now — the open one, else one resolved by hand — or null. */
export async function holdOf(submissionId: string): Promise<Hold | null> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT * FROM settlement_holds
       WHERE submission_id = ${submissionId}
         AND (resolved_at IS NULL OR resolution = 'manual')
       ORDER BY (resolved_at IS NULL) DESC, created_at DESC
       LIMIT 1
    `)
  );
  return rows[0] ? toHold(rows[0]) : null;
}

export async function getHold(holdId: string): Promise<Hold | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(holdId)) return null;
  const rows = rowsOf(await readQuery(sql`SELECT * FROM settlement_holds WHERE id = ${holdId}`));
  return rows[0] ? toHold(rows[0]) : null;
}

/** A2: holds an operator took to settle by hand and has not recorded as done for a day. */
export async function takenHoldsNotDone(): Promise<Array<{ id: string; submissionId: string; takenBy: string; takenAt: Date }>> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT id, submission_id, taken_by, taken_at FROM settlement_holds
       WHERE resolved_at IS NULL AND taken_at IS NOT NULL AND taken_at < now() - interval '24 hours'
       ORDER BY taken_at
    `)
  );
  return rows.map((r) => ({
    id: String(r.id),
    submissionId: String(r.submission_id),
    takenBy: String(r.taken_by),
    takenAt: new Date(r.taken_at),
  }));
}

/** One open replacement promise (FX §#2, D2). */
export type OpenDemand = { submissionId: string; productsorderId: number; acceptedAt: Date; variantGid: string; quantity: number };

/** Why an exchange line's replacement is no longer owed (drizzle/0029 `release_reason`). */
export type LineEndReason =
  | "cancelled"
  | "failed"
  | "not-accepted"
  | "settled"
  | "refunded"
  | "approved"
  | "voided"
  | "manual"
  | "disposition";

/**
 * Exchange reservation plan rev 3 R3-1: the TERMINAL states that end an
 * exchange line's promise, in order — the first that holds is the reason.
 * `sl` submission_lines, `s` its return_submissions, `p` its productsorder.
 * Deliberately NOT `holder`: a cancellation's holder is a lock, handed back
 * when the cancel fails (cancellation/commands.ts), never an end.
 */
function lineEndClauses(sl: SQL, s: SQL, p: SQL): Array<[LineEndReason, SQL]> {
  return [
    // Not accepted any more: the cancellation finished it (submissionScope.ts
    // finishCancellation), or it failed; any other state is named as such.
    ["cancelled", cancelledState(s)],
    ["failed", failedSubmission(s)],
    ["not-accepted", sql`NOT ${settlementEligible(s)}`],
    ["settled", sql`${sl}.settled_at IS NOT NULL`],
    // Settled outside the ledger.
    ["refunded", sql`${p}.refunded IS TRUE`],
    // Money only (D1): an approval pays the line; no replacement is sent.
    ["approved", sql`EXISTS (SELECT 1 FROM settlement_approvals ea
                             WHERE ea.productsorder_id = ${sl}.productsorder_id AND ea.submission_id = ${sl}.submission_id)`],
    // The replacement order exists.
    ["settled", sql`EXISTS (SELECT 1 FROM settlement_operations eo
                            WHERE eo.submission_id = ${s}.id AND eo.kind = 'exchange_order' AND eo.state = 'done')`],
    // An operator voided it (a hold --take voids the op: the operator handles it by hand).
    ["voided", sql`EXISTS (SELECT 1 FROM settlement_operations eo
                           WHERE eo.submission_id = ${s}.id AND eo.kind = 'exchange_order' AND eo.state = 'void')`],
    ["manual", sql`EXISTS (SELECT 1 FROM settlement_holds eh
                           WHERE eh.submission_id = ${s}.id AND eh.resolution = 'manual')`],
    // P2-2: an operator TOOK a hold to settle it by hand (resolve-hold --take,
    // holdResolution.ts) — explicit data on the hold, before or after admission.
    ["manual", sql`EXISTS (SELECT 1 FROM settlement_holds et
                           WHERE et.submission_id = ${s}.id AND et.taken_at IS NOT NULL AND et.resolved_at IS NULL)`],
    // A human's terminal decision on the row (a transfer is one too).
    ["disposition", sql`EXISTS (SELECT 1 FROM line_dispositions ed WHERE ed.productsorder_id = ${sl}.productsorder_id)`],
  ];
}

/** R3-1: the exchange line no longer owes a replacement (any terminal clause holds). */
export const exchangeLineEnded = (sl: SQL, s: SQL, p: SQL) =>
  sql`(${sql.join(lineEndClauses(sl, s, p).map(([, c]) => sql`(${c})`), sql` OR `)})`;

/** R3-1: the first terminal clause that holds, as text (NULL while the line is open). */
export const exchangeLineEndReason = (sl: SQL, s: SQL, p: SQL) =>
  sql`(CASE ${sql.join(lineEndClauses(sl, s, p).map(([reason, c]) => sql`WHEN ${c} THEN ${sql.raw(`'${reason}'`)}`), sql` `)} END)`;

/**
 * Every replacement still promised to a customer (R3-1): CAMBIO lines of
 * accepted submissions whose line has not ended, and that no cancellation is
 * holding right now. An open hold's demand still counts (decision 3). `s` is
 * the demand's return_submissions alias.
 */
const openDemandWhere = sql`
         sl.action = 'CAMBIO'
     AND ${settlementEligible(sql`s`)}
     AND NOT ${exchangeLineEnded(sql`sl`, sql`s`, sql`p`)}
     AND s.holder IS DISTINCT FROM 'cancellation'`;

/**
 * R2-4: demand that still takes a unit from Amphora's `available` — open
 * demand whose line is NOT held at Amphora by its own reserved hold (that
 * unit already left `available`; counting it again would refuse a covered
 * customer). A hold never subtracts on its own.
 */
const unheldDemandWhere = sql`${openDemandWhere} AND NOT ${lineHeldAtAmphora(sql`sl`)}`;

/**
 * P2-6 (Santi, 2026-12-07): the lines of `submissionId` whose OWN hold was
 * reserved at Amphora and released by the admission of replacement order
 * `opId` (release_reason settled, settled_for_op = opId): the unit Amphora got
 * back is that order's — no earlier unheld promise takes precedence over it.
 * Explicit data on the hold row, never inferred from counts.
 */
export async function linesReturnedForOp(submissionId: string, productsorderIds: readonly number[], opId: string): Promise<Set<number>> {
  if (productsorderIds.length === 0) return new Set();
  const rows = rowsOf(
    await readQuery(sql`
      SELECT h.productsorder_id FROM amphora_stock_holds h
       WHERE h.submission_id = ${submissionId}
         AND h.productsorder_id = ANY (${`{${productsorderIds.map(Number).join(",")}}`}::int[])
         AND h.state = 'released' AND h.release_reason = 'settled' AND h.reserved_at IS NOT NULL
         AND h.settled_for_op = ${opId}::uuid`)
  );
  return new Set(rows.map((r) => Number(r.productsorder_id)));
}

/**
 * R2-4: the lines of `submissionId` among `productsorderIds` that are held at
 * Amphora by their own reserved hold — covered by definition.
 */
export async function linesHeldAtAmphora(submissionId: string, productsorderIds: readonly number[]): Promise<Set<number>> {
  if (productsorderIds.length === 0) return new Set();
  const rows = rowsOf(
    await readQuery(sql`
      SELECT sl.productsorder_id FROM submission_lines sl
       WHERE sl.submission_id = ${submissionId}
         AND sl.productsorder_id = ANY (${`{${productsorderIds.map(Number).join(",")}}`}::int[])
         AND ${lineHeldAtAmphora(sql`sl`)}`)
  );
  return new Set(rows.map((r) => Number(r.productsorder_id)));
}

const toDemand = (r: any): OpenDemand => ({
  submissionId: String(r.submission_id),
  productsorderId: Number(r.productsorder_id),
  acceptedAt: new Date(r.accepted_at),
  variantGid: String(r.new_variant_id),
  quantity: Number(r.quantity),
});

/** All open demand (accept time: the customer's basket is part of none of it). */
export async function openExchangeDemand(): Promise<OpenDemand[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT sl.submission_id::text AS submission_id, sl.productsorder_id, s.accepted_at, sl.new_variant_id, sl.quantity
        FROM submission_lines sl
        JOIN return_submissions s ON s.id = sl.submission_id
        JOIN productsorder p ON p.id = sl.productsorder_id
       WHERE ${unheldDemandWhere}
       ORDER BY s.accepted_at, sl.submission_id, sl.productsorder_id
    `)
  );
  return rows.map(toDemand);
}

/**
 * Settlement's earlier demand (D2): the open demand of submissions accepted
 * at or before `submissionId`, itself excluded. Equal stamps count both ways
 * (no tie-breaker). The boundary is that submission's own stored
 * `accepted_at`, looked up by its id INSIDE the query — never a value read
 * out and passed back (a JS Date keeps milliseconds; Postgres keeps
 * microseconds, review #3). `null`: the submission does not exist or has no
 * `accepted_at` — never "earliest".
 */
export async function earlierExchangeDemand(submissionId: string): Promise<OpenDemand[] | null> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT m.accepted_at IS NOT NULL AS known,
             d.submission_id, d.productsorder_id, d.accepted_at, d.new_variant_id, d.quantity
        FROM (SELECT accepted_at FROM return_submissions WHERE id = ${submissionId}) m
        LEFT JOIN LATERAL (
          SELECT sl.submission_id::text AS submission_id, s.accepted_at, sl.new_variant_id, sl.quantity,
                 sl.productsorder_id
            FROM submission_lines sl
            JOIN return_submissions s ON s.id = sl.submission_id
            JOIN productsorder p ON p.id = sl.productsorder_id
           WHERE ${unheldDemandWhere}
             AND s.accepted_at <= m.accepted_at
             AND s.id <> ${submissionId}
        ) d ON true
       ORDER BY d.accepted_at, d.submission_id, d.productsorder_id
    `)
  );
  if (rows.length === 0 || rows[0].known !== true) return null;
  return rows.filter((r) => r.submission_id !== null && r.submission_id !== undefined).map(toDemand);
}

// ── L4: claim → dispatch → record ──────────────────────────────────────────

/**
 * A3's hold, as CTEs `seq`, `h`, `a` that follow a CTE `legacy(id,
 * submission_id)` naming the refused op. The submission fence comes FIRST
 * (§#7: the admission_seq bump takes the submission row lock before the hold
 * row is written — the order every hold writer and dispatch lock in; the hold
 * first, the row second, deadlocked against insertHold), unless a blocking
 * hold or a manual holder is already there; then the `legacy-plan` hold
 * listing every not-done legacy op of the submission; then its outbox row.
 */
function legacyHoldCtes(detail: string[]): SQL {
  const holdId = randomUUID();
  const alert = holdAlert(holdId, "{submission}", "legacy-plan", detail);
  return sql`
      seq AS (
        UPDATE return_submissions rs SET admission_seq = rs.admission_seq + 1
          FROM legacy l
         WHERE rs.id = l.submission_id
           AND NOT ${blockingHold(sql`rs.id`)}
           AND NOT ${takenByHand(sql`rs.id`)}
        RETURNING rs.id AS submission_id
      ),
      h AS (
        INSERT INTO settlement_holds (id, submission_id, cause, detail)
        SELECT ${holdId}, f.submission_id, 'legacy-plan',
               jsonb_build_object('operations',
                 (SELECT jsonb_agg(x.id ORDER BY x.created_at, x.scope_key) FROM settlement_operations x
                   WHERE x.submission_id = f.submission_id AND x.state NOT IN ('done', 'void')
                     AND ${legacyShape(sql`x`)}))
          FROM seq f
        ON CONFLICT (submission_id) WHERE resolved_at IS NULL DO NOTHING
        RETURNING id, submission_id
      ),
      a AS (
        INSERT INTO ops_alerts (dedupe_key, subject, body)
        SELECT ${alert.dedupeKey},
               replace(${alert.subject}, '{order}', ${orderNumberOf(sql`h.submission_id`)}),
               replace(replace(${alert.body}, '{order}', ${orderNumberOf(sql`h.submission_id`)}),
                       '{submission}', h.submission_id::text)
          FROM h
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING 1
      )`;
}

/**
 * Claim an op that may be SENT AFRESH: a pending op (never sent) or a
 * rejected one (Shopify said no, so nothing happened) — those two start a new
 * financial attempt and forget any earlier dispatch. A claim whose lease ran
 * out is reclaimed only if it never dispatched (`dispatched_at IS NULL`), and
 * keeps its attempt. Anything that ever dispatched is NOT claimable here: it
 * goes back through evidence and replay via `takeOver` (finding 1).
 * Every claim moves `lease_gen`, the worker fence.
 *
 * FX: never while a hold blocks the submission (§#7) or an operator holds it
 * (A2). An op frozen in a legacy shape (A3) is never claimed: the same
 * statement records a `legacy-plan` hold for its submission (naming every
 * such op), bumps its admission sequence, and writes the hold's outbox row.
 */
export async function claim(cap: WriteCapability, opId: string, me: string): Promise<Operation | null> {
  const legacyHold = legacyHoldCtes([
    `An operation was admitted in a shape this code no longer runs (an exchange that ignores the`,
    `inventory policy, a stock-hold release, or a sibling not gated on the exchange). Nothing was sent.`,
    `Void those operations (or settle by hand with --take/--done) before releasing.`,
  ]);
  const rows = rowsOf(
    await writeDb(cap).execute(sql`
      WITH legacy AS (
        SELECT o.id, o.submission_id FROM settlement_operations o
         WHERE o.id = ${opId}
           AND ${claimableState(sql`o`)}
           AND ${notReconciliation}
           AND ${legacyShape(sql`o`)}
      ),
      c AS (
        UPDATE settlement_operations o
           SET state = 'claimed', owner = ${me}, lease_gen = o.lease_gen + 1,
               attempt = CASE WHEN o.state IN ('pending', 'rejected') THEN o.attempt + 1 ELSE o.attempt END,
               dispatched_at = CASE WHEN o.state IN ('pending', 'rejected') THEN NULL ELSE o.dispatched_at END,
               lease_until = now() + ${lease}, updated_at = now()
         WHERE o.id = ${opId}
           AND ${claimableState(sql`o`)}
           AND ${notReconciliation}
           AND ${dependencyDone(sql`o`)}
           AND NOT ${blockingHold(sql`o.submission_id`)}
           AND NOT ${takenByHand(sql`o.submission_id`)}
           -- Settlement resumes on its next pass once the holds are released.
           AND NOT ${unreleasedStockHold(sql`o`)}
           AND NOT EXISTS (SELECT 1 FROM legacy)
        RETURNING o.*
      ),
      ${legacyHold}
      SELECT * FROM c
    `)
  );
  return rows[0] ? toOperation(rows[0]) : null;
}

/**
 * Recovery takes over an op that has dispatched before — dispatched long ago
 * with no answer, or a takeover claim whose lease ran out — to re-send it
 * after re-reading the evidence, only for kinds whose re-send is safe (L5).
 * `exchange_order` never. An ownership change NEVER touches the financial
 * identity: `attempt` (the idempotency key) and `dispatched_at` (the start of
 * the 23 h replay window) are kept for every kind; only the worker fence
 * `lease_gen` moves. A root_refund is re-sent only within 23 h of its first
 * dispatch.
 *
 * FX (review #1): a re-send is a send, so it is authorized exactly as
 * `claim` authorizes one — never while its `after` op is not done, a hold
 * blocks the submission (§#7) or an operator holds it (A2). An op frozen in a
 * legacy shape (A3) is never re-sent: absence of evidence does not authorize
 * its replay. The same statement records the `legacy-plan` hold (as `claim`
 * does); the op stays `dispatched`, observed and completed from evidence only.
 */
/**
 * What a takeover found. `taken`: this worker may re-send. `refused`: the op
 * is ours to take over (same fence, aged, replayable kind) but a re-send is not
 * authorized — legacy shape, `after` not done, a blocking hold, a manual
 * holder. `not-ours`: another worker moved it, or it is not takeover-eligible.
 */
export type TakeOverResult = { kind: "taken"; op: Operation } | { kind: "refused" } | { kind: "not-ours" };

export async function takeOver(cap: WriteCapability, op: Operation, me: string): Promise<TakeOverResult> {
  const legacyHold = legacyHoldCtes([
    `An operation in a shape this code no longer runs (a stock-hold release, or a sibling not gated on`,
    `the exchange) was sent before and Shopify shows no effect. It is NOT re-sent: it is recorded`,
    `unresolved for a human. Check Shopify by hand, then resolve it with resolve-operation`,
    `(--done if the effect exists; --rejected ONLY when Shopify proves it never happened).`,
  ]);
  const replayable = sql`
           o.id = ${op.id}
       AND o.lease_gen = ${op.leaseGen}
       AND o.owner IS NOT DISTINCT FROM ${op.owner}
       AND o.dispatched_at IS NOT NULL
       AND ((o.state = 'dispatched' AND o.updated_at < now() - ${lease})
            OR (o.state = 'claimed' AND o.lease_until < now()))
       AND o.kind <> 'exchange_order'
       AND (o.kind <> 'root_refund' OR o.dispatched_at > now() - ${replayWindow})
       AND ${notReconciliation}`;
  const rows = rowsOf(
    await writeDb(cap).execute(sql`
      WITH legacy AS (
        SELECT o.id, o.submission_id FROM settlement_operations o
         WHERE ${replayable}
           AND ${legacyShape(sql`o`)}
      ),
      t AS (
        UPDATE settlement_operations o
           SET state = 'claimed', owner = ${me}, lease_gen = o.lease_gen + 1,
               lease_until = now() + ${lease}, updated_at = now()
         WHERE ${replayable}
           AND (o.after IS NULL
                OR EXISTS (SELECT 1 FROM settlement_operations d
                            WHERE d.id = o.after AND d.state = 'done'))
           AND NOT ${blockingHold(sql`o.submission_id`)}
           AND NOT ${takenByHand(sql`o.submission_id`)}
           AND NOT EXISTS (SELECT 1 FROM legacy)
        RETURNING o.*
      ),
      ${legacyHold}
      SELECT t.*, true AS taken FROM t
      UNION ALL
      SELECT o.*, false AS taken FROM settlement_operations o
       WHERE ${replayable} AND NOT EXISTS (SELECT 1 FROM t)
    `)
  );
  const row = rows[0];
  if (!row) return { kind: "not-ours" };
  return row.taken === true ? { kind: "taken", op: toOperation(row) } : { kind: "refused" };
}

/**
 * Only a returned row authorises the send: the claim must still be ours, at
 * this lease generation, and its lease alive. `dispatched_at` is kept across a
 * root_refund re-send so its 23 h replay window is measured from the first.
 *
 * FX §#7 (review #2): dispatch takes part in the submission's serialization,
 * the F1 §10 pattern (`claimForCancellation`). ONE transaction: (1) locks the
 * submission row — the lock every hold writer takes through its
 * `admission_seq` bump; (2) runs on a fresh READ COMMITTED snapshot taken
 * after that lock, so a hold committed after this op was claimed (A3 on a
 * sibling, a rejected exchange, A1 short, an operator's --take) is seen and
 * the claim is NOT turned into a send. A hold writer that comes second waits
 * on (1) and commits after the send was authorized, which is its true order.
 */
export async function dispatch(cap: WriteCapability, op: Operation, me: string): Promise<DispatchToken | null> {
  const [, rows] = await writeDb(cap).transact([
    sql`
      SELECT rs.id FROM return_submissions rs
       WHERE rs.id = (SELECT so.submission_id FROM settlement_operations so WHERE so.id = ${op.id})
       FOR UPDATE`,
    sql`
      UPDATE settlement_operations o
         SET state = 'dispatched', dispatched_at = COALESCE(o.dispatched_at, now()), updated_at = now()
       WHERE o.id = ${op.id}
         AND o.owner = ${me}
         AND o.lease_gen = ${op.leaseGen}
         AND o.state = 'claimed'
         AND o.lease_until > now()
         AND NOT ${blockingHold(sql`o.submission_id`)}
         AND NOT ${takenByHand(sql`o.submission_id`)}
      RETURNING o.*`,
  ]);
  return rows?.[0] ? (toOperation(rows[0]) as DispatchToken) : null;
}

/** Which row a record may change: the worker's, at this lease generation, in
 *  the state it observed (dispatched, or an expired takeover claim recovery
 *  re-read) — or, for an operator, an unresolved one. */
export type Fence =
  | { state: "dispatched" | "claimed"; owner: string | null; leaseGen: number }
  | { state: "unresolved" };

function fenceSql(id: string, fence: Fence): SQL {
  return fence.state === "unresolved"
    ? sql`id = ${id} AND state = 'unresolved'`
    : sql`id = ${id} AND state = ${fence.state} AND lease_gen = ${fence.leaseGen}
          AND owner IS NOT DISTINCT FROM ${fence.owner}`;
}

/**
 * Shopify said no: the effect provably did not happen. Claimable again — by
 * the next settlement, or by recovery regardless of admission gates. The state
 * and a durable alert (one per op) are ONE statement, so a refusal that keeps
 * repeating is in front of a human, not only in the ledger.
 *
 * FX §#4: a rejected `exchange_order` is NOT re-sent every recovery run. The
 * same statement writes an `exchange-rejected` hold for its submission (so
 * `claim` refuses every op of it), bumps the submission's admission sequence,
 * and writes the hold's outbox row in place of the generic one. Only an
 * operator's `--release` makes it claimable again (and then A1 re-checks
 * Amphora before the new attempt).
 */
export async function recordRejected(cap: WriteCapability, op: Operation, fence: Fence, error: string, resolvedBy?: string) {
  const update = sql`
      r AS (
        UPDATE settlement_operations
           SET state = 'rejected', error = ${error.slice(0, 2000)}, updated_at = now(),
               resolved_by = COALESCE(${resolvedBy ?? null}, resolved_by),
               evidence = COALESCE(${resolvedBy ? JSON.stringify({ operator: error }) : null}::jsonb, evidence)
         WHERE ${fenceSql(op.id, fence)}
        RETURNING id, submission_id
      )`;
  if (op.kind === "exchange_order") {
    const holdId = randomUUID();
    const alert = holdAlert(holdId, op.submissionId, "exchange-rejected", [
      `Shopify refused the replacement order (operation ${op.id}), so it does not exist:`,
      `  ${error.slice(0, 1000)}`,
      `No goods or money of this submission move while it is held.`,
    ]);
    const rows = rowsOf(
      await writeDb(cap).execute(sql`
        WITH ${update},
        seq AS (
          -- The submission row lock BEFORE the hold row (§#7 lock order; see legacyHoldCtes).
          UPDATE return_submissions rs SET admission_seq = rs.admission_seq + 1
            FROM r WHERE rs.id = r.submission_id
          RETURNING r.id AS operation_id, r.submission_id
        ),
        h AS (
          INSERT INTO settlement_holds (id, submission_id, cause, exchange_operation_id, detail)
          SELECT ${holdId}, f.submission_id, 'exchange-rejected', f.operation_id,
                 ${JSON.stringify({ error: error.slice(0, 2000) })}::jsonb
            FROM seq f
          ON CONFLICT (submission_id) WHERE resolved_at IS NULL DO NOTHING
          RETURNING id, submission_id
        ),
        a AS (
          INSERT INTO ops_alerts (dedupe_key, subject, body)
          SELECT ${holdAlertColumns(alert, sql`h.submission_id`)} FROM h
          ON CONFLICT (dedupe_key) DO NOTHING
          RETURNING 1
        )
        SELECT (SELECT count(*) FROM r)::int AS changed
      `)
    );
    return Number(rows[0]?.changed ?? 0) === 1;
  }
  const rows = rowsOf(
    await writeDb(cap).execute(sql`
      WITH ${update},
      a AS (
        INSERT INTO ops_alerts (dedupe_key, subject, body)
        SELECT 'settlement-rejected:' || r.id,
               ${`[returns] SETTLEMENT REFUSED BY SHOPIFY — ${op.kind} ${op.id}`},
               ${[
                 `Shopify refused settlement operation ${op.id} (${op.kind}, ${op.scopeKey}).`,
                 `Why: ${error.slice(0, 1000)}`,
                 `Amount: ${(op.amountCents / 100).toFixed(2)} ${op.currency}.`,
                 `A refusal means this effect did not happen. Recovery retries it every run;`,
                 `if the cause is permanent, fix it in Shopify or resolve the operation by hand.`,
               ].join("\n")}
          FROM r
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM r)::int AS changed
    `)
  );
  return Number(rows[0]?.changed ?? 0) === 1;
}

/**
 * A1 (FX amendment): Amphora could not authorize a fresh orderCreate this
 * worker claimed. ONE statement, fenced on the claim (owner, lease_gen, never
 * dispatched): the op goes back to `pending` with its owner and lease cleared
 * and the attempt it took returned (so nothing is consumed). With `short`,
 * the same statement also passes the submission's admission CAS, writes a
 * `stock-short` hold and its outbox row — the open hold then blocks `claim`.
 * Without it (Amphora unreadable: transient), nothing else is written.
 */
export async function returnClaimForStock(
  cap: WriteCapability,
  op: Operation,
  me: string,
  short: { seenSeq: number; short: ShortfallDetail } | null
): Promise<boolean> {
  const back = (from: SQL) => sql`
      r AS (
        UPDATE settlement_operations o
           SET state = 'pending', owner = NULL, lease_until = NULL,
               attempt = GREATEST(o.attempt - 1, 0), updated_at = now()
          ${from}
         WHERE o.id = ${op.id} AND o.state = 'claimed' AND o.owner = ${me}
           AND o.lease_gen = ${op.leaseGen} AND o.dispatched_at IS NULL
        RETURNING o.id, o.submission_id
      )`;
  if (!short) {
    const rows = rowsOf(
      await writeDb(cap).execute(sql`WITH ${back(sql``)} SELECT (SELECT count(*) FROM r)::int AS changed`)
    );
    return Number(rows[0]?.changed ?? 0) === 1;
  }
  const holdId = randomUUID();
  const alert = holdAlert(holdId, op.submissionId, "stock-short", [
    `Amphora cannot cover the replacement order (operation ${op.id}) at the moment it was about to be sent:`,
    ...shortfallLines(short.short),
    `It was NOT sent.`,
  ]);
  const rows = rowsOf(
    await writeDb(cap).execute(sql`
      WITH s AS (
        UPDATE return_submissions
           SET admission_seq = admission_seq + 1
         WHERE id = ${op.submissionId} AND admission_seq = ${short.seenSeq}
        RETURNING id
      ),
      ${back(sql`FROM s`)},
      h AS (
        INSERT INTO settlement_holds (id, submission_id, cause, detail)
        SELECT ${holdId}, r.submission_id, 'stock-short',
               ${JSON.stringify({ operation: op.id, short: short.short })}::jsonb
          FROM r
        ON CONFLICT (submission_id) WHERE resolved_at IS NULL DO NOTHING
        RETURNING id, submission_id
      ),
      a AS (
        INSERT INTO ops_alerts (dedupe_key, subject, body)
        SELECT ${holdAlertColumns(alert, sql`h.submission_id`)} FROM h
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM r)::int AS changed
    `)
  );
  return Number(rows[0]?.changed ?? 0) === 1;
}

/**
 * Only a human decides from here. The state and its durable alert are ONE
 * statement, so the alert exists exactly when the state does.
 */
export async function recordUnresolved(
  cap: WriteCapability,
  op: Operation,
  fence: Fence,
  error: string,
  alert: { subject: string; body: string }
): Promise<boolean> {
  const rows = rowsOf(
    await writeDb(cap).execute(sql`
      WITH u AS (
        UPDATE settlement_operations
           SET state = 'unresolved', error = ${error.slice(0, 2000)}, updated_at = now()
         WHERE ${fenceSql(op.id, fence)}
        RETURNING id
      ),
      a AS (
        INSERT INTO ops_alerts (dedupe_key, subject, body)
        SELECT 'settlement-unresolved:' || u.id, ${alert.subject}, ${alert.body} FROM u
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM u)::int AS changed
    `)
  );
  return Number(rows[0]?.changed ?? 0) === 1;
}

export type DoneExtras = {
  /** exchange_order: the created order's lines, written with the done state. */
  replacementLines?: {
    orderId: string;
    lines: Array<{
      sourceProductsorderId: number;
      lineItemId: string;
      variantGid: string;
      quantity: number;
      stripeFundedCents: number;
    }>;
  };
  /** release_hold: clear the order's pointer to the deleted draft. */
  clearReservation?: { orderId: string; draftOrderId: string };
  /** S3: a legacy exchange order an operator found — recorded as a
   *  replacement by id (drizzle/0011), with no funding (Codex #3/#5). */
  replacementIdentity?: { orderId: string; sourceOrderId: string };
  resolvedBy?: string;
};

/**
 * What a `done` must carry, whoever records it — the runner or an operator
 * (finding 5). An exchange order's done writes the created order's lines
 * (real Shopify line ids, source line, quantity, funding) in the same
 * statement, one per frozen line; a released hold clears the order's pointer
 * to that draft. A done without them would lose the funding for good, so it
 * is refused before anything is written.
 */
function assertCompletionRecords(op: Operation, extras: DoneExtras): void {
  const request = op.request;
  if (request.kind === "exchange_order") {
    const recorded = extras.replacementLines;
    const frozen = new Set(request.check.lines.map((l) => l.sourceProductsorderId));
    const given = new Set((recorded?.lines ?? []).map((l) => l.sourceProductsorderId));
    if (
      !recorded?.orderId ||
      recorded.lines.length !== frozen.size ||
      given.size !== frozen.size ||
      Array.from(frozen).some((id) => !given.has(id)) ||
      recorded.lines.some((l) => !l.lineItemId)
    ) {
      throw new Error(`exchange_order ${op.id}: done requires its replacement lines, one per frozen line`);
    }
  }
  if (request.kind === "release_hold") {
    const hold = extras.clearReservation;
    if (hold?.orderId !== request.check.orderId || hold?.draftOrderId !== request.check.draftOrderId) {
      throw new Error(`release_hold ${op.id}: done requires clearing the order's reservation pointer`);
    }
  }
}

/** Statements 3 and 4 of finalization: settle every line whose every op is done. */
export function finalizeStatements(submissionId: string): SQL[] {
  return [
    sql`
      UPDATE submission_lines sl
         SET settled_at = now()
       WHERE sl.submission_id = ${submissionId}
         AND sl.settled_at IS NULL
         AND EXISTS (SELECT 1 FROM settlement_operations o
                      WHERE o.submission_id = sl.submission_id
                        AND sl.productsorder_id = ANY (o.members))
         AND NOT EXISTS (SELECT 1 FROM settlement_operations o
                          WHERE o.submission_id = sl.submission_id
                            AND sl.productsorder_id = ANY (o.members)
                            AND o.state <> 'done')
      RETURNING sl.productsorder_id`,
    sql`
      UPDATE productsorder p
         SET refunded = true
        FROM submission_lines sl
       WHERE sl.submission_id = ${submissionId}
         AND sl.settled_at IS NOT NULL
         AND p.id = sl.productsorder_id
         AND p.refunded IS DISTINCT FROM true
      RETURNING p.id`,
  ];
}

const lockSubmission = (submissionId: string) =>
  sql`SELECT id FROM return_submissions WHERE id = ${submissionId} FOR UPDATE`;

/**
 * Record `done` and finalize, as ONE transaction (L4):
 *   1. lock the submission row — finalizers queue here;
 *   2. the op's fenced done write (+ replacement lines / hold pointer);
 *   3. stamp `settled_at` on every line whose every required op is done;
 *   4. `refunded = true` on those rows.
 * READ COMMITTED gives 3 and 4 a fresh snapshot after the lock, so two ops
 * finishing together cannot both miss the line, nor settle it early.
 */
export async function recordDone(
  cap: WriteCapability,
  op: Operation,
  fence: Fence,
  effectRef: string,
  evidence: unknown,
  extras: DoneExtras = {}
): Promise<{ done: boolean; settled: number[] }> {
  assertCompletionRecords(op, extras);
  const ctes: SQL[] = [
    sql`d AS (
      UPDATE settlement_operations
         SET state = 'done', effect_ref = ${effectRef}, evidence = ${JSON.stringify(evidence ?? null)}::jsonb,
             error = NULL, updated_at = now(),
             resolved_by = COALESCE(${extras.resolvedBy ?? null}, resolved_by)
       WHERE ${fenceSql(op.id, fence)}
      RETURNING id, submission_id)`,
  ];
  if (extras.replacementLines) {
    const lines = extras.replacementLines.lines.map((l) => ({
      source_productsorder_id: l.sourceProductsorderId,
      line_item_id: l.lineItemId,
      variant_id: l.variantGid,
      quantity: l.quantity,
      stripe_funded_cents: l.stripeFundedCents,
    }));
    ctes.push(sql`rl AS (
      INSERT INTO replacement_lines
        (exchange_operation_id, source_submission_id, source_productsorder_id, order_id,
         line_item_id, variant_id, quantity, stripe_funded_cents)
      SELECT d.id, d.submission_id, r.source_productsorder_id, ${extras.replacementLines.orderId},
             r.line_item_id, r.variant_id, r.quantity, r.stripe_funded_cents
        FROM d, jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) AS r(
          source_productsorder_id integer, line_item_id text, variant_id text,
          quantity integer, stripe_funded_cents integer)
      ON CONFLICT DO NOTHING
      RETURNING 1)`);
  }
  if (extras.clearReservation) {
    ctes.push(sql`hold AS (
      UPDATE orders SET exchange_reservation_id = NULL
        FROM d
       WHERE orders.id = ${extras.clearReservation.orderId}
         AND orders.exchange_reservation_id = ${extras.clearReservation.draftOrderId}
      RETURNING 1)`);
  }
  if (extras.replacementIdentity) {
    ctes.push(sql`ident AS (
      INSERT INTO legacy_replacement_orders (order_id, source_order_id, found_by)
      SELECT ${extras.replacementIdentity.orderId}, ${extras.replacementIdentity.sourceOrderId}, 'operator' FROM d
      ON CONFLICT (order_id) DO UPDATE
        SET source_order_id = COALESCE(legacy_replacement_orders.source_order_id, EXCLUDED.source_order_id)
      RETURNING 1)`);
  }
  const doneStatement = sql`WITH ${sql.join(ctes, sql`, `)} SELECT count(*)::int AS done FROM d`;

  const [, doneRows, settledRows] = await writeDb(cap).transact([
    lockSubmission(op.submissionId),
    doneStatement,
    ...finalizeStatements(op.submissionId),
  ]);
  return {
    done: Number(doneRows?.[0]?.done ?? 0) === 1,
    settled: (settledRows ?? []).map((r: any) => Number(r.productsorder_id)),
  };
}

/** Finalization alone, for recovery: a done op whose line was never settled. */
export async function finalize(cap: WriteCapability, submissionId: string): Promise<number[]> {
  const [, settledRows] = await writeDb(cap).transact([
    lockSubmission(submissionId),
    ...finalizeStatements(submissionId),
  ]);
  return (settledRows ?? []).map((r: any) => Number(r.productsorder_id));
}

// ── L5: what recovery looks at ─────────────────────────────────────────────

/** Ops recovery must move (L5), independent of every admission gate:
 *  pending and rejected ops with their dependency met (a fresh send — a
 *  rejection proved nothing happened, and a closed return must not strand it,
 *  finding 4), claims whose lease ran out, and dispatches unanswered for longer
 *  than a lease. An expired claim that had dispatched is routed by the caller
 *  to `recoverDispatched` (evidence first), never to `run`. */
export async function recoverableOperations(limit: number): Promise<Operation[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT o.* FROM settlement_operations o
       WHERE ((o.state IN ('pending', 'rejected')
               AND (o.after IS NULL
                    OR EXISTS (SELECT 1 FROM settlement_operations d
                                WHERE d.id = o.after AND d.state = 'done'))
               -- FX §#7 / A2: a held submission, or one an operator took, is not moved.
               AND NOT ${blockingHold(sql`o.submission_id`)}
               AND NOT ${takenByHand(sql`o.submission_id`)})
           OR (o.state = 'claimed' AND o.lease_until < now())
           OR (o.state = 'dispatched' AND o.updated_at < now() - ${lease}))
         AND ${notReconciliation}
       ORDER BY o.created_at, o.scope_key
       LIMIT ${limit}
    `)
  );
  return rows.map(toOperation);
}

/** An op that has dispatched before may only be re-entered through evidence
 *  and replay (`recoverDispatched`), never claimed afresh. */
export const hasDispatched = (op: Operation): boolean =>
  op.state === "dispatched" || (op.state === "claimed" && op.dispatchedAt !== null);

/**
 * Santi's approvals (drizzle/0010) whose line no operation of their
 * submission covers yet: the approval and its submission committed, and
 * admission never ran or was held (Codex #6). Recovery admits them; a
 * cancelled or cancelling submission is not resumed.
 */
export async function approvalsAwaitingAdmission(): Promise<Array<{ submissionId: string; lines: number[] }>> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT a.submission_id::text AS submission_id, to_jsonb(array_agg(a.productsorder_id ORDER BY a.productsorder_id)) AS lines
        FROM settlement_approvals a
        JOIN return_submissions s ON s.id = a.submission_id
       WHERE ${settlementEligible(sql`s`)}
         AND s.holder IS DISTINCT FROM 'cancellation'
         AND NOT EXISTS (SELECT 1 FROM settlement_operations o
                          WHERE o.submission_id = a.submission_id
                            AND a.productsorder_id = ANY (o.members))
       GROUP BY a.submission_id
       ORDER BY a.submission_id
    `)
  );
  return rows.map((r) => ({
    submissionId: String(r.submission_id),
    lines: ((typeof r.lines === "string" ? JSON.parse(r.lines) : r.lines) as unknown[]).map(Number),
  }));
}

/** One line of a settlement candidate, with what the gate needs about it. */
export type CandidateLine = {
  productsorderId: number;
  /** The live parcel the line travels in (null: none). */
  registrationId: string | null;
  /** The Shopify return of THIS submission in THAT parcel (registration_links), never the row's own pointer. */
  shopifyReturnId: string | null;
  /** R10: an approved money-only obligation whose goods already hold a receipt reservation. */
  approvedReserved: boolean;
};
export type SettlementCandidate = { submissionId: string; orderId: string; orderNumber: string | null; lines: CandidateLine[] };

/**
 * F4-3 §8 / R2-2: auto-approve's units — every accepted submission with an
 * UNCOVERED admissible obligation: a line not settled, in no operation of its
 * own submission (an existing operation is recovery's), not disposed by a
 * human, and not held by a standing reconciliation record (paid before the
 * ledger, or a human's to decide; a `swap` approval over a done exchange
 * record is the one exception, as `standingReconciliations`). A partially
 * admitted submission is a candidate for its remaining lines.
 *
 * Fair rotation: least recently checked first (`last_settle_check_at`, never
 * checked first), so a held submission never starves later ones.
 */
export async function settlementCandidates(): Promise<SettlementCandidate[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT s.id, s.order_id, o.order_number,
             json_agg(json_build_object(
               'po', sl.productsorder_id,
               'reg', pl.registration_id,
               'ret', k.shopify_return_id,
               'ar', (EXISTS (SELECT 1 FROM settlement_approvals a
                               WHERE a.submission_id = s.id AND a.productsorder_id = sl.productsorder_id)
                      AND EXISTS (SELECT 1 FROM receipt_reservations rv WHERE rv.productsorder_id = sl.productsorder_id))
             ) ORDER BY sl.productsorder_id) AS lines
        FROM return_submissions s
        LEFT JOIN orders o ON o.id = s.order_id
        JOIN submission_lines sl ON sl.submission_id = s.id
        LEFT JOIN parcel_lines pl ON pl.productsorder_id = sl.productsorder_id AND pl.registration_state = 'live'
        LEFT JOIN registration_links k ON k.registration_id = pl.registration_id AND k.submission_id = s.id
       WHERE ${settlementEligible(sql`s`)}
         AND s.holder IS DISTINCT FROM 'cancellation'
         AND sl.settled_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM settlement_operations o
                          WHERE o.submission_id = s.id AND sl.productsorder_id = ANY (o.members))
         AND NOT EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = sl.productsorder_id)
         AND NOT EXISTS (SELECT 1 FROM settlement_operations ro
                           JOIN return_submissions rs ON rs.id = ro.submission_id AND ${isReconciled(sql`rs`)}
                          WHERE ro.state <> 'rejected' AND sl.productsorder_id = ANY (ro.members)
                            AND NOT (ro.state = 'done' AND ro.kind = 'exchange_order'
                                     AND EXISTS (SELECT 1 FROM settlement_approvals sa
                                                  WHERE sa.submission_id = s.id AND sa.productsorder_id = sl.productsorder_id
                                                    AND sa.basis = 'swap')))
       GROUP BY s.id, s.order_id, o.order_number, s.last_settle_check_at
       ORDER BY s.last_settle_check_at ASC NULLS FIRST, s.id`)
  );
  return rows.map((r) => ({
    submissionId: String(r.id),
    orderId: String(r.order_id),
    orderNumber: r.order_number ?? null,
    lines: ((typeof r.lines === "string" ? JSON.parse(r.lines) : r.lines) as any[]).map((l) => ({
      productsorderId: Number(l.po),
      registrationId: l.reg ? String(l.reg) : null,
      shopifyReturnId: l.ret ? String(l.ret) : null,
      approvedReserved: l.ar === true,
    })),
  }));
}

/** Submissions with a done op and a line still unsettled. */
export async function submissionsToFinalize(): Promise<string[]> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT DISTINCT sl.submission_id
        FROM submission_lines sl
       WHERE sl.settled_at IS NULL
         AND EXISTS (SELECT 1 FROM settlement_operations o
                      WHERE o.submission_id = sl.submission_id AND o.state = 'done')
    `)
  );
  return rows.map((r) => String(r.submission_id));
}

/** Cancellations that took a submission over an hour ago and never finished. */
export async function stuckCancellations(): Promise<Array<{ id: string; orderId: string }>> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT id, order_id FROM return_submissions
       WHERE holder = 'cancellation' AND ${cancellationUnfinished(sql`return_submissions`)}
         AND holder_since < now() - interval '1 hour'
    `)
  );
  return rows.map((r) => ({ id: String(r.id), orderId: String(r.order_id) }));
}

/**
 * An operator's "no payment happened" on an unresolved reconciliation record.
 * Fenced on `unresolved` and on the submission being `reconciled`; no alert —
 * nothing was refused by Shopify. The line then reads as unpaid to the next
 * reconciliation run, and is paid only once Santi approves it.
 */
export async function recordReconciliationRejected(cap: WriteCapability, opId: string, evidence: string, by: string): Promise<boolean> {
  const rows = rowsOf(
    await writeDb(cap).execute(sql`
      UPDATE settlement_operations o
         SET state = 'rejected', error = ${evidence.slice(0, 2000)}, resolved_by = ${by},
             evidence = ${JSON.stringify({ operator: evidence })}::jsonb, updated_at = now()
       WHERE o.id = ${opId}
         AND o.state = 'unresolved'
         AND EXISTS (SELECT 1 FROM return_submissions s WHERE s.id = o.submission_id AND ${isReconciled(sql`s`)})
      RETURNING o.id
    `)
  );
  return rows.length === 1;
}
