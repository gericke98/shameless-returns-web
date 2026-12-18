import "server-only";
// The submission capability (F1 spec §1, blocker 15, finding 7).
//
// A submission id alone proves nothing: it is a uuid that travelled through a
// browser (Stripe metadata) or a cron's query. Every function here takes a
// `VerifiedSubmission` — a server-minted id BOUND to the verified order it
// belongs to — and every statement carries `order_id = sub.orderId` as well as
// the submission id, so a submission of one order can never move another
// order's rows.
//
// A `VerifiedSubmission` comes from exactly two places, both here:
//   - `proposeSubmission`, for the row it just inserted for that order;
//   - `submissionOf(orderId, id)`, a SELECT that matched both.
//
// Every transition is ONE conditional statement (`UPDATE … WHERE state = …
// RETURNING`), so it is atomic on neon-http, which has no interactive
// transactions, and the row's state, not a prior read, decides who wins.
import { randomUUID } from "node:crypto";
import { cancellationHeld } from "@/lib/cancellation/held";
import { and, eq, sql, type SQL } from "drizzle-orm";
import db, { readQuery, writeDb } from "@/db/drizzle";
import { returnSubmissions, submissionLines } from "@/db/schema";
import { registrationMoved } from "@/lib/cancelEligibility";
import { attemptDispatched } from "@/lib/trackingAttemptStates";
import type { Agreement } from "@/lib/agreement";
import { storedSubmitRequest, type SubmitCommand } from "@/lib/submitCommand";
import type { PaidOutcome, PaymentEvidence, SubmissionLineInput } from "@/db/submissions";
import { domesticPreregisterFromEnv, lanePlanCte, shipmentAndEffects } from "@/lib/lifecycle/intent";
import {
  awaitingPayment,
  cancellableAccepted,
  cancelledState,
  holdsRow,
  isCancelled,
  isDiscardedProposal,
  isPastPaymentFence,
  ownsItsLines,
  takesTracking,
} from "@/lib/submissionStates";
import { boundSubmission, type VerifiedOrderId, type VerifiedSubmission } from "./identity";
import { targetLostAlerts, targetLostStatement } from "@/lib/methodChange/target";
import { requestInvalidationStatement } from "@/lib/collection/outcomes";
import { conditionalRefundsStatement } from "@/lib/payments/refundLedger";
import { noteQueued } from "./opsAlertOutbox";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/**
 * A productsorder row is "held" when a submission owns it (R2 OWN, B3 —
 * `holdsRow` in lib/submissionStates.ts): an accepted submission that
 * cancellation does not hold, by the Shopify return line item the row
 * carries; or a processing or failed submission, by the row id, since it has
 * no Shopify return line item yet. Portal edits and resets refuse such rows.
 * Settlement reads the submission, never the rows, so this cannot redirect
 * money; it keeps the portal honest.
 */
export const rowNotHeldBySettlement = (rowAlias: SQL) => sql`NOT EXISTS (
  SELECT 1 FROM submission_lines sl
    JOIN return_submissions s ON s.id = sl.submission_id
   WHERE sl.productsorder_id = ${rowAlias}.id
     AND ${holdsRow(sql`s`, sql`sl`, rowAlias)})`;

const isUniqueViolation = (error: any) => (error?.code ?? error?.cause?.code) === "23505";

/**
 * F5c step 1 (paid wins): resolve a submit command under the order row lock
 * (the order-level prefix of R3-5) — `replay` when the command already has
 * its submission, otherwise the order's live proposal awaiting payment (if
 * any) with the session it has NOW. One non-interactive transaction; the
 * caller then asks Stripe about that session (step 2) and writes under the
 * same lock again, by compare-and-set on what this read returned (step 3,
 * `proposeSubmission`).
 */
export async function resolveCommand(
  orderId: VerifiedOrderId,
  commandId: string
): Promise<
  | { kind: "replay" }
  | { kind: "new"; prior: { submission: VerifiedSubmission; stripeSessionId: string | null } | null }
> {
  const results = await writeDb(orderId).transact([
    sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`,
    sql`SELECT 1 FROM return_submissions WHERE order_id = ${orderId} AND command_id = ${commandId}`,
    sql`
      SELECT id, stripe_session_id FROM return_submissions
       WHERE order_id = ${orderId} AND ${awaitingPayment(sql`return_submissions`)}`,
  ]);
  if (rowsOf(results[1]).length > 0) return { kind: "replay" };
  const live = rowsOf(results[2]);
  if (live.length > 1) throw new Error(`order ${orderId} has ${live.length} proposals awaiting payment`);
  return {
    kind: "new",
    prior: live[0]
      ? {
          submission: boundSubmission(orderId, String(live[0].id)),
          stripeSessionId: live[0].stripe_session_id ? String(live[0].stripe_session_id) : null,
        }
      : null,
  };
}

/**
 * F5c step 3: record this command's agreement, superseding the proposal
 * step 1 read (`prior`) — one non-interactive transaction under the order
 * row lock:
 *
 *   1. `SELECT … FROM orders … FOR UPDATE`;
 *   2. supersede `prior` ONLY IF this command still has no submission AND
 *      `prior` still awaits payment on the SAME session step 1 read (the
 *      session Stripe was asked about in step 2);
 *   3. insert this command's proposal and its lines,
 *      `ON CONFLICT (order_id, command_id) DO NOTHING`.
 *
 * Under the lock, (2) supersedes only when (3) can insert. A replay (the
 * command got its submission since step 1) supersedes nothing and inserts
 * nothing → `replay`. A proposal that changed since step 1 (a session
 * attached, or a different one appeared) is not superseded, so the insert
 * fails the one-awaiting index → `conflict`; so does a line another
 * submission holds. The whole transaction rolls back on either.
 *
 * Three statements, not one CTE (F5b, accepted): a line's
 * `submission_state` follows its submission by a cascading foreign key,
 * which runs at the END of the statement, while the one-holder index is
 * checked per inserted line (T9.1/T9.2); and a `FOR UPDATE` inside a CTE
 * does not refresh that statement's snapshot.
 */
export async function proposeSubmission(
  orderId: VerifiedOrderId,
  input: {
    returnMethod: string;
    agreement: Agreement;
    lines: readonly SubmissionLineInput[];
    /**
     * F4-2 R5: the portal's submit command; UNIQUE (order_id, command_id)
     * (drizzle/0017). D11-A/D12-A (drizzle/0030): its canonical original
     * request and its email language are stored by THIS insert, with the
     * agreement — decided once, never recomputed by a replay.
     */
    command: SubmitCommand;
    /** F5c: what `resolveCommand` read (and Stripe settled); null when no proposal was awaiting payment. */
    prior: { id: string; stripeSessionId: string | null } | null;
  }
): Promise<{ ok: true; submission: VerifiedSubmission } | { ok: false; replay: true } | { ok: false; conflict: true }> {
  const a = input.agreement;
  const commandId = input.command.id;
  const lines = lineRecords(input.agreement, input.lines);
  const supersede = input.prior
    ? sql`
        UPDATE return_submissions SET state = 'superseded'
         WHERE id = ${input.prior.id} AND order_id = ${orderId}
           AND ${awaitingPayment(sql`return_submissions`)}
           AND stripe_session_id IS NOT DISTINCT FROM ${input.prior.stripeSessionId}
           AND command_id IS DISTINCT FROM ${commandId}
           AND NOT EXISTS (SELECT 1 FROM return_submissions c
                            WHERE c.order_id = ${orderId} AND c.command_id = ${commandId})
        RETURNING id`
    : null;
  try {
    const results = await writeDb(orderId).transact([
      sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`,
      ...(supersede ? [supersede] : []),
      sql`
        WITH ins AS (
          INSERT INTO return_submissions (
            order_id, tender, return_method, return_leg_cents, outbound_leg_cents,
            charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
            stripe_charge_cents, waived_cents, owed_cents, residual_cents, command_id,
            command_payload, email_locale, email_locale_basis, stripe_session_expires_at)
          VALUES (${orderId}, ${a.tender}, ${input.returnMethod}, ${a.returnLegCents},
                  ${a.outboundLegCents}, ${a.chargedFeeCents}, ${a.returnedValueCents},
                  ${a.replacementValueCents}, ${a.netCents}, ${a.stripeChargeCents},
                  ${a.waivedCents}, ${a.owedCents}, ${a.residualCents}, ${commandId},
                  ${JSON.stringify(input.command.request)}::jsonb, ${input.command.emailLocale}, 'request',
                  -- Q2: the expiry every creation of its Checkout session asks
                  -- for (created + 23 h), frozen here so a repeated create
                  -- sends identical parameters under its idempotency key.
                  CASE WHEN ${a.stripeChargeCents}::int > 0 THEN now() + interval '23 hours' END)
          ON CONFLICT (order_id, command_id) WHERE command_id IS NOT NULL DO NOTHING
          RETURNING id, state
        ),
        ${insertLines(lines)}
        SELECT id, (SELECT count(*) FROM lines)::int AS line_count FROM ins`,
    ]);
    if (rowsOf(results.at(-1)).length === 0) {
      if (supersede && rowsOf(results.at(-2)).length > 0) {
        throw new Error(`proposeSubmission: command ${commandId} replayed yet superseded ${input.prior!.id}`);
      }
      return { ok: false, replay: true };
    }
    return { ok: true, submission: boundSubmission(orderId, insertedId(results.at(-1), lines.length)) };
  } catch (error: any) {
    if (isUniqueViolation(error)) return { ok: false, conflict: true };
    throw error;
  }
}

function insertedId(result: unknown, expected: number): string {
  const row = rowsOf(result)[0];
  if (!row || Number(row.line_count) !== expected) {
    throw new Error(`submission insert wrote ${row?.line_count ?? 0} of ${expected} lines`);
  }
  return String(row.id);
}

/**
 * The `lines` CTE: inserts every line of the submission `ins` returned, with
 * the state `ins` returned (the one-holder index reads it, T9.1).
 */
function insertLines(lines: ReturnType<typeof lineRecords>) {
  return sql`lines AS (
        INSERT INTO submission_lines (
          submission_id, submission_state, productsorder_id, shopify_line_item_id, fulfillment_line_item_id,
          quantity, action, new_variant_id, new_variant_title, reason, notes, returned_cents,
          replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
        SELECT ins.id, ins.state, l.productsorder_id, l.shopify_line_item_id, l.fulfillment_line_item_id,
               l.quantity, l.action, l.new_variant_id, l.new_variant_title, l.reason, l.notes, l.returned_cents,
               l.replacement_cents, l.pay_cents, l.stripe_funded_cents, l.carried_cents
          FROM ins, jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) AS l(
            productsorder_id integer, shopify_line_item_id text,
            fulfillment_line_item_id text, quantity integer, action text,
            new_variant_id text, new_variant_title text, reason text, notes text, returned_cents integer,
            replacement_cents integer, pay_cents integer, stripe_funded_cents integer,
            carried_cents integer)
        RETURNING 1
      )`;
}

function lineRecords(a: Agreement, meta: readonly SubmissionLineInput[]) {
  const byId = new Map(meta.map((l) => [l.productsorderId, l]));
  return a.lines.map((line) => {
    const meta = byId.get(line.id);
    if (!meta) throw new Error(`submission: no metadata for line ${line.id}`);
    return {
      productsorder_id: line.id,
      shopify_line_item_id: meta.shopifyLineItemId,
      fulfillment_line_item_id: meta.fulfillmentLineItemId,
      quantity: line.quantity,
      action: line.action,
      new_variant_id: line.action === "CAMBIO" ? meta.newVariantId : null,
      new_variant_title: line.action === "CAMBIO" ? meta.newVariantTitle : null,
      reason: meta.reason,
      notes: meta.notes,
      returned_cents: line.returnedCents,
      replacement_cents: line.replacementCents,
      pay_cents: line.payCents,
      stripe_funded_cents: line.stripeFundedCents,
      // S1 = A (plan rev 4.6): the returned value a replacement carries. A
      // portal agreement's pay is the basket's owed money shared by returned
      // weight (lib/agreement.ts), not this line's own difference, so the
      // whole returned value is carried — today's rule, stated explicitly.
      carried_cents: line.returnedCents,
    };
  });
}

/**
 * The submission `submissionId` OF this order, or null when the pair does not
 * match. This is how a submission id that travelled outside the server (Stripe
 * metadata, a cron's selection) becomes a capability: only together with an
 * order the caller already holds a credential for.
 */
export async function submissionOf(
  orderId: VerifiedOrderId,
  submissionId: string
): Promise<VerifiedSubmission | null> {
  // Not a uuid: no such row (and never a SQL cast error on garbage).
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(submissionId)) return null;
  const [row] = await db
    .select({ id: returnSubmissions.id })
    .from(returnSubmissions)
    .where(and(eq(returnSubmissions.id, submissionId), eq(returnSubmissions.orderId, orderId)));
  return row ? boundSubmission(orderId, String(row.id)) : null;
}

/** The submission row and its agreed lines. Null if it is gone. */
export async function loadSubmission(sub: VerifiedSubmission) {
  const [submission] = await db
    .select()
    .from(returnSubmissions)
    .where(and(eq(returnSubmissions.id, sub.id), eq(returnSubmissions.orderId, sub.orderId)));
  if (!submission) return null;
  const lines = await db.select().from(submissionLines).where(eq(submissionLines.submissionId, sub.id));
  return { submission, lines };
}

/**
 * The submission a submit command created, with what its replay answers from
 * (F4-2 R5/Q2). Null when the command is new for this order.
 */
export async function commandSubmission(orderId: VerifiedOrderId, commandId: string) {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT id, state, command_payload, stripe_charge_cents, stripe_session_id, stripe_session_url
        FROM return_submissions WHERE order_id = ${orderId} AND command_id = ${commandId}`)
  );
  if (!row) return null;
  return {
    submission: boundSubmission(orderId, String(row.id)),
    state: String(row.state),
    /** D12-A: what the command asked for, as first stored — the only thing a replay is compared with. */
    request: storedSubmitRequest(row.command_payload, `submission ${row.id}`),
    stripeChargeCents: Number(row.stripe_charge_cents),
    stripeSessionId: row.stripe_session_id ? String(row.stripe_session_id) : null,
    stripeSessionUrl: row.stripe_session_url ? String(row.stripe_session_url) : null,
  };
}

export type AttachOutcome =
  | { attached: true }
  /** Not attached: the session now attached (null: none) and whether the submission still awaits payment. */
  | { attached: false; attachedSession: string | null; awaiting: boolean };

/**
 * Bind the Checkout session (and its URL) to the submission — Q2 attach CAS:
 * it holds when no session is attached yet, or when THIS session already is
 * (a repeated create under the same idempotency key returns the same session).
 * Otherwise nothing is written and the caller learns what is attached.
 */
export async function attachStripeSession(sub: VerifiedSubmission, sessionId: string, url: string | null): Promise<AttachOutcome> {
  const results = await writeDb(sub).transact([
    sql`
      UPDATE return_submissions SET stripe_session_id = ${sessionId}, stripe_session_url = ${url}
       WHERE id = ${sub.id} AND order_id = ${sub.orderId}
         AND ${awaitingPayment(sql`return_submissions`)}
         AND (stripe_session_id IS NULL OR stripe_session_id = ${sessionId})
      RETURNING id`,
    sql`
      SELECT stripe_session_id, ${awaitingPayment(sql`return_submissions`)} AS awaiting
        FROM return_submissions WHERE id = ${sub.id} AND order_id = ${sub.orderId}`,
  ]);
  if (rowsOf(results[0]).length === 1) return { attached: true };
  const [now] = rowsOf(results[1]);
  return {
    attached: false,
    attachedSession: now?.stripe_session_id ? String(now.stripe_session_id) : null,
    awaiting: now?.awaiting === true || now?.awaiting === "t",
  };
}

/**
 * Intent (F4 plan rev 3 §A, B2, B8): ONE statement that takes the submission
 * from awaiting-payment to `processing` under `guard` AND writes its one
 * shipment (the submission's own `return_method`) and that lane's planned
 * effects (lib/lifecycle/intent.ts). Atomic on neon-http: data-modifying CTEs
 * are one statement, so either all of it happened or none of it did. The
 * insert CTEs read `acc`, so a guard that does not hold inserts nothing.
 *
 * The domestic pre-registration flag is read here, once, and frozen into the
 * plan. Returns the lifecycle generation to start, or null if the guard did
 * not hold.
 */
async function recordIntent(
  sub: VerifiedSubmission,
  set: SQL,
  guard: SQL,
  /** F4-2 Q1: the PaymentIntent this acceptance took, or null for a free one. */
  paymentIntent: string | null
): Promise<{ generation: number } | null> {
  const awaiting = sql`EXISTS (SELECT 1 FROM return_submissions
                                WHERE id = ${sub.id} AND order_id = ${sub.orderId}
                                  AND ${awaitingPayment(sql`return_submissions`)} AND ${guard})`;
  // Q1: the ONE paid-acceptance statement also owns the payment: it upserts
  // `order_payments` by PaymentIntent (ON CONFLICT DO NOTHING, then the stored
  // row) — only when the acceptance itself will happen (`awaiting`, the same
  // snapshot `acc` decides on) — and binds the submission to it. A free
  // acceptance records that nothing was paid. A redelivery never reaches here
  // twice: `acc` refuses a submission past the pre-payment fence.
  const payment = paymentIntent
    ? sql`
      pay_new AS (
        INSERT INTO order_payments (order_id, stripe_payment_intent, provenance, evidence)
        SELECT ${sub.orderId}, ${paymentIntent}, 'portal_checkout',
               jsonb_build_object('submission', ${sub.id}::text, 'source', 'checkout-acceptance')
         WHERE ${awaiting}
        ON CONFLICT (stripe_payment_intent) DO NOTHING
        RETURNING id
      ),
      pay AS (
        SELECT id FROM pay_new
        UNION ALL
        SELECT p.id FROM order_payments p
         WHERE p.stripe_payment_intent = ${paymentIntent} AND p.order_id = ${sub.orderId}
           AND NOT EXISTS (SELECT 1 FROM pay_new)
      ),`
    : sql``;
  const bind = paymentIntent
    ? sql`, payment_id = (SELECT id FROM pay), payment_provenance = 'paid'`
    : sql`, payment_provenance = 'free'`;
  // The payment is part of the acceptance's own predicate, not only its SET:
  // PostgreSQL checks constraints on the tuple projected from the statement's
  // snapshot BEFORE it waits on a concurrent writer's row lock and rechecks.
  // A concurrent acceptance of the same submission commits the payment row
  // this snapshot cannot see, so `pay` is empty here; without this predicate
  // the losing statement would project `payment_id = NULL` and fail the CHECK
  // instead of matching nothing (tests/checkoutSettlementRaces.test.ts).
  const owned = paymentIntent ? sql`AND EXISTS (SELECT 1 FROM pay)` : sql``;
  // R3-1 (change-method B1): the payment is also the submission's `original`
  // row of `submission_payments` — the authoritative set both cancellation
  // planners read — written by THIS statement, only if `acc` accepted.
  const relation = paymentIntent
    ? sql`
      sp AS (
        INSERT INTO submission_payments (submission_id, payment_id, order_id, role)
        SELECT acc.id, (SELECT id FROM pay), acc.order_id, 'original' FROM acc
        RETURNING 1
      ),`
    : sql``;
  const result = await writeDb(sub).execute(sql`
    WITH ${lanePlanCte({ domesticPreregister: domesticPreregisterFromEnv() })},
      ${payment}
      acc AS (
        UPDATE return_submissions
           SET state = 'processing', processing_at = now()${set}${bind}
         WHERE id = ${sub.id} AND order_id = ${sub.orderId}
           AND ${awaitingPayment(sql`return_submissions`)}
           AND ${guard}
           ${owned}
        RETURNING id, order_id, return_method, email_locale, lifecycle_generation
      ),
      ${relation}
      ${shipmentAndEffects}
    SELECT acc.lifecycle_generation, (SELECT count(*) FROM eff)::int AS effects FROM acc
  `);
  const row = rowsOf(result)[0];
  return row ? { generation: Number(row.lifecycle_generation) } : null;
}

/** Accept a submission that owes Stripe nothing. Null if it was not awaiting. */
export async function acceptFreeSubmission(sub: VerifiedSubmission): Promise<{ generation: number } | null> {
  return recordIntent(sub, sql``, sql`stripe_charge_cents = 0`, null);
}

/**
 * Accept a paid submission — only when the payment is exactly the one it
 * asked for: this session, this amount, EUR, paid. Everything is in the
 * WHERE clause, so the check and the transition are one atomic step; a
 * redelivered webhook finds the row past the pre-payment fence and changes
 * nothing (`duplicate`, with where it is now).
 */
export async function acceptPaidSubmission(
  sub: VerifiedSubmission,
  evidence: PaymentEvidence
): Promise<PaidOutcome> {
  const accepted = await recordIntent(
    sub,
    sql`, stripe_payment_intent = ${evidence.paymentIntent}`,
    sql`stripe_session_id = ${evidence.sessionId}
           AND stripe_charge_cents = ${evidence.amountTotal ?? -1}
           AND ${String(evidence.currency ?? "").toLowerCase()} = 'eur'
           AND ${evidence.paymentStatus ?? ""} = 'paid'
           AND ${evidence.paymentIntent ?? null}::text IS NOT NULL`,
    evidence.paymentIntent
  );
  if (accepted) return { kind: "accepted", generation: accepted.generation };

  const [row] = await db
    .select()
    .from(returnSubmissions)
    .where(and(eq(returnSubmissions.id, sub.id), eq(returnSubmissions.orderId, sub.orderId)));
  if (!row) return { kind: "unknown-submission" };
  if (isPastPaymentFence(row.state) && row.stripeSessionId === evidence.sessionId) {
    return { kind: "duplicate", state: row.state, generation: row.lifecycleGeneration };
  }
  if (isDiscardedProposal(row.state)) {
    return { kind: "superseded", state: row.state };
  }
  return {
    kind: "mismatch",
    detail:
      `state=${row.state} session=${row.stripeSessionId ?? "(none)"}/${evidence.sessionId} ` +
      `amount=${row.stripeChargeCents}/${evidence.amountTotal} ` +
      `currency=${evidence.currency} status=${evidence.paymentStatus}`,
  };
}

/** What a confirmation writes: the Shopify return and, per line, its ids. */
export type ConfirmationInput = {
  returnId: string;
  transactionId: string | null;
  transactionAmount: string | null;
  /** The submission's tender is `credit`. A boolean, or SQL computing it (the
   *  lifecycle's outcome statement reads the submission's own tender). */
  credit: boolean | SQL;
  lines: ReadonlyArray<{
    productsorderId: number;
    fulfillmentLineItemId: string;
    returnLineItemId: string;
  }>;
};

/**
 * Write the Shopify return onto the submission's lines AND onto the
 * productsorder rows, by row id, in one statement. `action` and
 * `new_variant_id` are copied from the submission, so the rows end up saying
 * what was paid for even if they were edited after checkout.
 *
 * Both halves are scoped to the submission's order: its lines only while the
 * submission row is this order's, and a productsorder row only when it is this
 * order's own (`p.order_id`). A line naming another order's row changes
 * nothing there.
 *
 * The statement itself, so the lifecycle's `shopify_return` outcome (F4-1 T4)
 * can run it in the same transaction as its `confirmed` and with its claim
 * `guard`: with a guard that does not hold, no line is written, and so no row.
 */
export function recordConfirmationStatement(
  sub: { id: string; orderId: string },
  input: ConfirmationInput,
  guard?: SQL
): SQL {
  const values = input.lines.map((l) => ({
    productsorder_id: l.productsorderId,
    fulfillment_line_item_id: l.fulfillmentLineItemId,
    return_line_item_id: l.returnLineItemId,
  }));
  return sql`
    WITH v AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(values)}::jsonb) AS v(
        productsorder_id integer, fulfillment_line_item_id text, return_line_item_id text)
    ),
    sl AS (
      UPDATE submission_lines s
         SET fulfillment_line_item_id = v.fulfillment_line_item_id,
             return_line_item_id = v.return_line_item_id
        FROM v
       WHERE s.submission_id = ${sub.id}
         AND EXISTS (SELECT 1 FROM return_submissions r
                      WHERE r.id = ${sub.id} AND r.order_id = ${sub.orderId})
         AND s.productsorder_id = v.productsorder_id${guard ? sql`
         AND ${guard}` : sql``}
      RETURNING s.productsorder_id, s.action, s.new_variant_id, s.return_line_item_id
    )
    UPDATE productsorder p
       SET confirmed = true,
           return_id = ${input.returnId},
           return_line_item_id = sl.return_line_item_id,
           transaction_id = ${input.transactionId},
           transaction_amount = ${input.transactionAmount},
           action = sl.action,
           new_variant_id = sl.new_variant_id,
           credit = ${input.credit}
      FROM sl
     WHERE p.id = sl.productsorder_id
       AND p.order_id = ${sub.orderId}
    RETURNING p.id
  `;
}

/** `recordConfirmationStatement`, run on its own (today's confirm path). */
export async function recordConfirmation(
  sub: VerifiedSubmission,
  input: ConfirmationInput & { credit: boolean }
): Promise<number[]> {
  const result = await writeDb(sub).execute(recordConfirmationStatement(sub, input));
  return rowsOf(result).map((r) => Number(r.id));
}

/**
 * Why a cancellation did or did not take a submission, decided under the
 * submission's row lock (Codex review of F1, finding 3):
 * - `claimed`: this cancellation holds it now.
 * - `in-transit`: a self-booked return whose tracking was claimed first; the
 *   parcel is presumed in the network (cancelEligibility's own rule).
 * - `cancelled`: another cancellation holds it, or has already finished it.
 * - `held`: a settlement hold blocks it (open, or settled by hand — FX §#7):
 *   an operator decides it, never the customer; or a method change holds it
 *   while its sends are in flight (change-method R3-7).
 * - `settled`: settlement holds it, has planned operations for it, or it is
 *   no longer an accepted submission.
 */
export type CancellationClaimOutcome =
  | "claimed"
  | "in-transit"
  | "cancelled"
  | "held"
  | "settled"
  | "shared-parcel"
  /** R6/Q1: its payment also paid for another live submission — refunding it is a human's decision. */
  | "shared-payment"
  /** R3-1: neither a payment nor an evidenced no-payment is on record (a legacy submission nobody bound). */
  | "unbound-payment";

/** A payment the submission owns, as `order_payments` stores it (lib/server/refundPayment.ts OwnedPayment). */
export type ClaimedPayment = { id: string; paymentIntent: string };

/** Take the submission for cancellation, or say exactly why not. */
export async function claimForCancellation(sub: VerifiedSubmission): Promise<CancellationClaimOutcome> {
  return (await claimForCancellationWithPayments(sub)).outcome;
}

/**
 * `claimForCancellation`, and — R2-2/R3-1 — the COMPLETE set of payments that
 * fund the submission (`submission_payments`), read in the claim's own
 * transaction after its locks: the set the cancellation refunds, each once.
 * Empty when the claim did not take it, or when it was free.
 */
export async function claimForCancellationWithPayments(
  sub: VerifiedSubmission
): Promise<{ outcome: CancellationClaimOutcome; payments: ClaimedPayment[]; commandId: string | null }> {
  // ONE transaction (F1 spec §10). (1) takes the submission's row lock, the
  // same lock `claimTracking` takes. (2) runs on a fresh READ COMMITTED
  // snapshot taken after that lock, so it sees a tracking claim that committed
  // while (1) waited, and refuses: a self-booked return with tracking is
  // `in-transit` (cancelEligibility), here enforced where the two serialize.
  // (3) reads, still under the lock, why (2) did or did not take it, so the
  // answer is the state the decision was made on, not a later read.
  //
  // F4-4a R3-5: the one lock order — submission, its shipment, the parcel it
  // travels in — the prefix every lifecycle effect claim takes
  // (lib/lifecycle/effects.ts lifecycleLockPrefix): the hold and a claim
  // serialise there, so no effect is claimed behind a hold, and a claim in
  // flight finishes before the hold is taken and its effect is read (gap a).
  // A submission whose parcel has another live shipment is a SHARED legacy
  // parcel: the customer cannot cancel part of it (S3, R3-9) — refused as
  // `shared-parcel` (needs support; an operator runs `registration-ops cancel`).
  // K1 (Codex 283822e): the hold is OWNED by a durable command
  // (`registration_commands`, kind `customer-cancel`), inserted by the same
  // statement with the frozen payment set, and one refund obligation per
  // payment `conditional` on it — owed only once Amphora confirms the cancel
  // (lib/cancellation/commands.ts). A submission with no parcel is not taken.
  const commandId = randomUUID();
  const [, , , claimed, , lost, why, paid] = await writeDb(sub).transact([
    sql`
      SELECT id FROM return_submissions
       WHERE id = ${sub.id} AND order_id = ${sub.orderId}
       FOR UPDATE`,
    sql`
      SELECT id FROM return_shipments
       WHERE submission_id = ${sub.id} AND order_id = ${sub.orderId}
       FOR UPDATE`,
    sql`
      SELECT r.id FROM parcel_registrations r
       WHERE r.id = (SELECT sh.registration_id FROM return_shipments sh
                      WHERE sh.submission_id = ${sub.id} AND sh.order_id = ${sub.orderId})
       FOR UPDATE`,
    sql`
      WITH took AS (
      UPDATE return_submissions
         SET holder = 'cancellation', holder_since = now(), holder_command = ${commandId}::uuid
       WHERE id = ${sub.id}
         AND order_id = ${sub.orderId}
         AND EXISTS (SELECT 1 FROM return_shipments psh
                      WHERE psh.submission_id = ${sub.id} AND psh.order_id = ${sub.orderId} AND psh.registration_id IS NOT NULL)
         AND ${cancellableAccepted(sql`return_submissions`)}
         AND holder IS NULL
         AND NOT EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = ${sub.id})
         AND NOT ${cancellationHeld(sql`return_submissions`)}
         AND NOT ${dispatched(sql`return_submissions.id`)}
         AND NOT ${sharedParcel(sql`return_submissions.id`)}
         AND NOT ${sharedPayment(sql`return_submissions`)}
         AND ${paymentBound(sql`return_submissions`)}
      RETURNING id),
      cmd AS (
        INSERT INTO registration_commands (id, registration_id, order_id, kind, members, state, decided_by, payments)
        SELECT ${commandId}::uuid, sh.registration_id, sh.order_id, 'customer-cancel', ARRAY[took.id], 'undispatched', 'customer',
               COALESCE((SELECT array_agg(sp.payment_id ORDER BY sp.payment_id) FROM submission_payments sp
                          WHERE sp.submission_id = took.id AND sp.order_id = ${sub.orderId}), '{}'::uuid[])
          FROM took JOIN return_shipments sh ON sh.submission_id = took.id AND sh.order_id = ${sub.orderId}
        RETURNING id, payments),
      obl AS (${conditionalRefundsStatement({
        commandId: sql`${commandId}::uuid`,
        orderId: sub.orderId,
        payments: sql`COALESCE((SELECT payments FROM cmd), '{}'::uuid[])`,
        reason: sql`${`cancellation:${sub.id}`}::text`,
        requestedBy: "customer",
      })})
      SELECT took.id FROM took`,
    // N1 REV 3 R3-a: the return's parcel's collection request is invalidated
    // in the claim — only if this claim took the hold.
    requestInvalidationStatement(
      sql`c.registration_id = (SELECT sh.registration_id FROM return_shipments sh
                                 JOIN return_submissions cs ON cs.id = sh.submission_id AND cs.order_id = sh.order_id
                                WHERE sh.submission_id = ${sub.id} AND sh.order_id = ${sub.orderId}
                                  AND cs.holder_command = ${commandId}::uuid)`,
      "cancelled"
    ),
    // N1 REV 3 R3-a (K1): from the claim on, the return is being cancelled —
    // its method change still bound to the parcel fails (`cancelled`) HERE,
    // with its unsent notices, never at the confirmation (a confirm or a
    // booked email could slip between). A rejected cancel leaves it failed;
    // the customer may ask again. Only if this claim took the hold.
    targetLostStatement(
      sql`mc.submission_id = ${sub.id} AND mc.order_id = ${sub.orderId}
          AND EXISTS (SELECT 1 FROM return_submissions cs WHERE cs.id = mc.submission_id AND cs.holder_command = ${commandId}::uuid)`,
      "cancelled",
      `the customer's cancellation was claimed (cancel command ${commandId})`
    ),
    sql`
      SELECT s.state, s.holder,
             ${cancellableAccepted(sql`s`)} AS cancellable,
             EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = s.id) AS operations,
             ${dispatched(sql`s.id`)} AS in_transit,
             ${sharedPayment(sql`s`)} AS shared_payment,
             ${paymentBound(sql`s`)} AS payment_bound,
             ${cancellationHeld(sql`s`)} AS held,
             ${sharedParcel(sql`s.id`)} AS shared
        FROM return_submissions s
       WHERE s.id = ${sub.id} AND s.order_id = ${sub.orderId}`,
    sql`
      SELECT p.id, p.stripe_payment_intent
        FROM submission_payments sp
        JOIN order_payments p ON p.id = sp.payment_id AND p.order_id = sp.order_id
       WHERE sp.submission_id = ${sub.id} AND sp.order_id = ${sub.orderId}
       ORDER BY sp.created_at, p.id`,
  ]);
  const payments = (paid ?? []).map((p: any) => ({ id: String(p.id), paymentIntent: String(p.stripe_payment_intent) }));
  if ((claimed ?? []).length === 1) {
    for (const a of targetLostAlerts((lost ?? [])[0])) noteQueued(a);
    return { outcome: "claimed", payments, commandId };
  }
  const row = (why ?? [])[0];
  if (!row) throw new Error(`submission ${sub.id} of order ${sub.orderId} vanished under its own lock`);
  const refused = (outcome: CancellationClaimOutcome) => ({ outcome, payments: [], commandId: null });
  // The most final reason first, as lib/cancelEligibility.ts orders them:
  // gone, then an operator's or settlement's, then movement.
  if (isCancelled(row.state) || row.holder === "cancellation") return refused("cancelled");
  if (row.held === true) return refused("held");
  if (row.operations === true || row.cancellable !== true || row.holder !== null) return refused("settled");
  if (row.in_transit === true) return refused("in-transit");
  if (row.shared === true) return refused("shared-parcel");
  if (row.shared_payment === true) return refused("shared-payment");
  if (row.payment_bound !== true) return refused("unbound-payment");
  return refused("settled");
}

/**
 * R4, under the claim's lock: the parcel is dispatched — an attempt of the
 * submission's shipment was submitted or verified, or its registration reports
 * it moved (the same lists as lib/cancelEligibility.ts). Correos movement is
 * read over HTTP before the claim, never inside it.
 */
function dispatched(submissionId: SQL): SQL {
  return sql`(EXISTS (SELECT 1 FROM return_shipments sh
                        JOIN tracking_attempts t ON t.shipment_id = sh.id
                       WHERE sh.submission_id = ${submissionId} AND ${attemptDispatched(sql`t`)})
           OR EXISTS (SELECT 1 FROM return_shipments sh
                        JOIN parcel_registrations r ON r.id = sh.registration_id
                       WHERE sh.submission_id = ${submissionId} AND ${registrationMoved(sql`r`)}))`;
}

/**
 * Q1 / R3-1: a payment that funds this submission (`submission_payments`, its
 * original or a method change's) also funds another submission that still
 * owns its lines.
 */
function sharedPayment(s: SQL): SQL {
  return sql`EXISTS (
                SELECT 1 FROM submission_payments mine
                  JOIN submission_payments theirs
                    ON theirs.payment_id = mine.payment_id AND theirs.submission_id <> mine.submission_id
                  JOIN return_submissions other ON other.id = theirs.submission_id
                 WHERE mine.submission_id = ${s}.id AND ${ownsItsLines(sql`other`)})`;
}

/**
 * R3-1: what a cancellation refunds is on record — a payment in
 * `submission_payments`, or an evidenced no-payment (`payment_provenance =
 * 'free'`). A legacy submission nobody bound is a human's, never resolved
 * from the order.
 */
function paymentBound(s: SQL): SQL {
  return sql`(${s}.payment_provenance = 'free'
              OR EXISTS (SELECT 1 FROM submission_payments sp WHERE sp.submission_id = ${s}.id))`;
}

/** The submission's parcel has another LIVE shipment (a shared legacy parcel, F4-4a K6/S3). */
function sharedParcel(submissionId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM return_shipments mine
                       JOIN return_shipments other
                         ON other.registration_id = mine.registration_id AND other.id <> mine.id
                        AND other.cancelled_at IS NULL
                      WHERE mine.submission_id = ${submissionId})`;
}


/**
 * Free the cancelled submissions' lines for a later return — as a statement,
 * so the cancellation runs it in its final transaction (R3: ONLY the rows its
 * `submission_lines` reference; another submission's lines are untouched).
 *
 * NOT `revertFinalOrder`, which refuses any row carrying a `return_id` (the
 * guard added after #310957): this runs only after the Shopify return has
 * actually been cancelled, so clearing the id records reality. `refunded` is
 * deliberately kept: it is the permanent record that we settled that garment.
 * `changed` goes with the selection (#311258 rendered a struck-through size
 * next to nothing). The `orders` row is not written: it is frozen at cutover
 * (§5); the submission, its shipment and its registration carry the return.
 */
function resetSubmissionLinesStatement(orderId: VerifiedOrderId, ids: SQL) {
  return sql`
    UPDATE productsorder p
       SET confirmed = false, return_id = NULL, return_line_item_id = NULL, action = NULL,
           reason = NULL, notes = NULL, new_variant_id = NULL, new_variant_title = NULL,
           changed = false
     WHERE p.order_id = ${orderId}
       AND p.id IN (SELECT sl.productsorder_id FROM submission_lines sl WHERE sl.submission_id IN ${ids})
       AND ${rowNotHeldBySettlement(sql`p`)}`;
}

/**
 * The cancellation's last write, ONE transaction under R3-5: the submissions
 * it holds become `cancelled`, their shipments and their now-empty parcels are
 * cancelled (Codex F5), then the order's rows are reset. A crash before this
 * leaves the submissions held, which recovery alerts on.
 *
 * F7: in the same transaction, each submission it cancelled gets its
 * customer's cancellation notice as an effect (`notify`,
 * `cancelled:<submission id>`, on its shipment) — the intent to email is
 * durable with the cancellation itself. Returns those effect ids; the caller
 * starts effectDispatch for them AFTER this commit (recovery's unplanned
 * phase covers a crash in between).
 */
export async function finishCancellation(
  orderId: VerifiedOrderId,
  subs: readonly VerifiedSubmission[],
  /**
   * F4-4a (Codex verify New 1+2), K1: the cancellation command whose holds
   * these are — the registration cancel's or the customer's own. Its
   * `confirmed → finished` transition is written FIRST in this same
   * transaction and must match (else nothing is written: a finished command
   * never finishes twice), and only holds that command owns are finished.
   */
  command: { id: string }
): Promise<string[]> {
  const foreign = subs.find((s) => s.orderId !== orderId);
  if (foreign) throw new Error(`finishCancellation: submission ${foreign.id} is not order ${orderId}'s`);
  const ids = sql`(SELECT (jsonb_array_elements_text(${JSON.stringify(subs.map((s) => s.id))}::jsonb))::uuid)`;
  // cm-plan Q2: the command acts ONLY on the registration it froze at its
  // claim (registration_commands.registration_id) and its frozen members —
  // never on whatever registration a member's shipment points at now.
  const frozen = sql`(SELECT c.registration_id FROM registration_commands c WHERE c.id = ${command.id}::uuid AND c.order_id = ${orderId})`;
  const results = await writeDb(orderId).transact([
    // R3-5: the submissions ORDER BY id, their shipments, their parcel.
    sql`SELECT id FROM return_submissions WHERE id IN ${ids} AND order_id = ${orderId} ORDER BY id FOR UPDATE`,
    sql`SELECT id FROM return_shipments WHERE submission_id IN ${ids} AND order_id = ${orderId} ORDER BY id FOR UPDATE`,
    sql`SELECT r.id FROM parcel_registrations r WHERE r.id = ${frozen} AND r.order_id = ${orderId} FOR UPDATE`,
    sql`
      WITH f AS (
        UPDATE registration_commands SET state = 'finished', outcome_at = now()
         WHERE id = ${command.id} AND state = 'confirmed'
        RETURNING id)
      SELECT assert_true(EXISTS (SELECT 1 FROM f), ${`cancel-command-not-confirmed:${command.id}`})`,
    // The finished members are the command's frozen ones, and each still
    // travels in the frozen parcel: otherwise nothing is finished (a writer
    // that moved a member is refused here, never followed).
    sql`SELECT assert_true(
          NOT EXISTS (SELECT 1 FROM ${ids} AS m(id)
                       WHERE NOT EXISTS (SELECT 1 FROM registration_commands c
                                          WHERE c.id = ${command.id}::uuid AND m.id = ANY (c.members)))
          AND NOT EXISTS (SELECT 1 FROM return_shipments sh
                           WHERE sh.submission_id IN ${ids} AND sh.order_id = ${orderId} AND sh.cancelled_at IS NULL
                             AND sh.registration_id IS DISTINCT FROM ${frozen}),
          ${`cancel-target-moved:command ${command.id} — a member is not its frozen member, or no longer travels in its frozen parcel`})`,
    sql`
      UPDATE return_submissions SET state = 'cancelled'
       WHERE id IN ${ids}
         AND order_id = ${orderId}
         AND holder = 'cancellation' AND holder_command = ${command.id}::uuid
         AND ${cancellableAccepted(sql`return_submissions`)}`,
    // Codex F5: the physical parcel goes with them — each cancelled
    // submission's shipment, and every parcel left with no live shipment
    // (a shared parcel never gets here: claimForCancellation refuses it). The
    // parcel lines follow the registration's state (ON UPDATE CASCADE), so the
    // rows are free for a later return.
    sql`
      UPDATE return_shipments sh SET cancelled_at = now()
       WHERE sh.submission_id IN ${ids} AND sh.order_id = ${orderId} AND sh.cancelled_at IS NULL
         AND sh.registration_id = ${frozen}
         AND EXISTS (SELECT 1 FROM return_submissions s WHERE s.id = sh.submission_id AND ${cancelledState(sql`s`)})`,
    sql`
      UPDATE parcel_registrations r SET state = 'cancelled', cancelled_at = now()
       WHERE r.order_id = ${orderId} AND r.state = 'live'
         AND r.id = ${frozen}
         AND NOT EXISTS (SELECT 1 FROM return_shipments other
                          WHERE other.registration_id = r.id AND other.cancelled_at IS NULL)`,
    resetSubmissionLinesStatement(orderId, ids),
    // F7: the notice, keyed by the submission it is about; a rerun finds it.
    sql`
      INSERT INTO shipment_effects (shipment_id, kind, command_key)
      SELECT sh.id, 'notify', 'cancelled:' || s.id::text
        FROM return_shipments sh
        JOIN return_submissions s ON s.id = sh.submission_id AND s.order_id = sh.order_id
       WHERE sh.submission_id IN ${ids} AND sh.order_id = ${orderId} AND ${cancelledState(sql`s`)}
      ON CONFLICT (shipment_id, kind, command_key) DO NOTHING
      RETURNING id`,
  ]);
  return rowsOf(results[results.length - 1]).map((r) => String(r.id));
}
