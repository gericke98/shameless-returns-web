import "server-only";
// Change-method B1, R3-2 (plan rev 3): the refund ledger, owned by the PAYMENT
// (drizzle/0024 `payment_refunds`).
//
// Every refund we owe is ONE row, keyed by the payment it refunds. Planners
// only INSERT it (`refundObligationsStatement`, ON CONFLICT DO NOTHING — one
// payment is refunded once, whoever asks and however often); this executor
// sends it, with the effect engine's rules (lib/lifecycle/effects.ts):
//   - claim: ONE guarded UPDATE `undispatched → dispatched` with a fresh claim
//     token, written BEFORE the Stripe call — two runners never both send;
//   - outcome: written only while that claim holds (`claim_token` and
//     `state IN ('dispatched','unknown')`): a slow sender's truth clears an
//     `unknown`, an operator's decision (`resolved`) is never overwritten;
//   - provably not sent (Stripe refused before executing: rate limit, a
//     concurrent request under our key) → back to `undispatched`, the next
//     run sends it;
//   - blocked (refused before executing for a reason that will not heal: a
//     bad key, a missing permission, no configuration) → back to
//     `undispatched` with its error AND one alert per payment, in the same
//     statement; sent once the configuration is fixed;
//   - may have happened (no answer, a 5xx, a throw) → `unknown` with an alert,
//     never sent again automatically; a dispatched row with no outcome past the
//     send fence becomes `unknown` too. A human resolves it
//     (scripts/resolve-payment-refund.ts).
// Stripe's idempotency key is `payment-refund:<payment id>` (refundPayment.ts).
//
// It runs after the planner's commit, and the `settlement-recovery` cron runs
// every obligation nobody is running — independent of the submission, the
// shipment or the registration that asked for it.
//
// NOT "use server".
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import { noteQueued, opsAlertStatement } from "@/lib/server/opsAlertOutbox";
import { SEND_FENCE_SECONDS } from "@/lib/lifecycle/effects";
import { describeError } from "@/lib/describeError";
import { paymentRefundKey, sendPaymentRefund, type OwnedPayment, type RefundDispatch } from "@/lib/server/refundPayment";

/**
 * K1 (drizzle/0026): `conditional` — owed only if the cancellation command
 * that recorded it (`command_id`) cancels at Amphora; never dispatchable.
 * `void` — that command was rejected or refused: never owed, kept as audit.
 */
export type RefundState = "conditional" | "void" | "undispatched" | "dispatched" | "confirmed" | "rejected" | "unknown" | "resolved";

/** Sends ONE refund and classifies the answer (production: Stripe, refundPayment.ts `sendPaymentRefund`). */
export type RefundSender = (payment: OwnedPayment, key: string) => Promise<RefundDispatch>;

/** Production's sender: Stripe, keyed `payment-refund:<payment id>` (the key is derived there from the same id). */
export const stripeRefundSender: RefundSender = (payment) => sendPaymentRefund(payment);

/** Where an obligation stands after a run. `refunded`: Stripe took it, or an operator recorded that it did. */
export type RefundRun = { paymentId: string; state: RefundState; refunded: boolean; detail: string | null };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const uuidList = (ids: readonly string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

/** What the RG001 of a refund obligation that names no payment of its order says. */
export const REFUND_OBLIGATION_REFUSED = "refund-obligation-refused";

/**
 * The refund obligations of `paymentIds`, as ONE statement a planner runs
 * inside its own transaction: each payment of `orderId` gets its row once
 * (an existing row — this or another planner's — is kept as it is). Raises
 * (RG001) when a payment is not this order's.
 */
export function refundObligationsStatement(input: {
  orderId: string;
  paymentIds: readonly string[];
  reason: string;
  requestedBy: string;
  /**
   * Change-method R2-3: a condition an earlier statement of the caller's
   * transaction decided (a paid change refused) — the obligations and their
   * assertion apply only when it holds.
   */
  onlyIf?: SQL;
}): SQL {
  const ids = uuidList(input.paymentIds);
  const onlyIf = input.onlyIf ?? sql`true`;
  return sql`
    WITH p AS (
      SELECT id, order_id FROM order_payments WHERE id = ANY (${ids}) AND order_id = ${input.orderId} AND (${onlyIf})
    ),
    ins AS (
      INSERT INTO payment_refunds (payment_id, order_id, reason, requested_by)
      SELECT p.id, p.order_id, ${input.reason}, ${input.requestedBy} FROM p
      ON CONFLICT (payment_id) DO NOTHING
      RETURNING payment_id
    )
    SELECT assert_true(NOT (${onlyIf}) OR (SELECT count(*) FROM p) = cardinality(${ids}),
                       ${`${REFUND_OBLIGATION_REFUSED}:a payment is not order ${input.orderId}'s`}) AS ok,
           (SELECT count(*) FROM ins)::int AS inserted`;
}

/**
 * K1: a cancellation command's claim statement records, for every payment in
 * `payments` (a uuid[] SQL expression over the claim's own CTEs) of `orderId`,
 * an obligation `conditional` on THAT command (`command_id`). One payment is
 * still one row: an obligation that exists is kept as it is, except a `void`
 * one (an earlier command that did not cancel), which is re-armed for this
 * command — its history stays in `outcome.voided`.
 */
export function conditionalRefundsStatement(input: {
  commandId: SQL;
  orderId: string;
  payments: SQL;
  reason: SQL;
  requestedBy: string;
}): SQL {
  return sql`
    INSERT INTO payment_refunds (payment_id, order_id, reason, requested_by, state, command_id)
    SELECT p.id, p.order_id, ${input.reason}, ${input.requestedBy}, 'conditional', ${input.commandId}
      FROM order_payments p
     -- An array EXPRESSION (a bare scalar subquery inside ANY would be ANY's subquery form).
     WHERE p.id = ANY (COALESCE((${input.payments}), '{}'::uuid[])) AND p.order_id = ${input.orderId}
    ON CONFLICT (payment_id) DO UPDATE
       SET state = 'conditional', command_id = EXCLUDED.command_id, reason = EXCLUDED.reason,
           requested_by = EXCLUDED.requested_by, outcome_at = NULL, last_error = NULL
     WHERE payment_refunds.state = 'void'
    RETURNING payment_id`;
}

/** K1, inside the statement that records the command's Amphora cancel confirmed: its conditional obligations become owed. */
export function activateConditionalRefunds(commandId: string, onlyIf: SQL): SQL {
  return sql`UPDATE payment_refunds SET state = 'undispatched'
              WHERE command_id = ${commandId}::uuid AND state = 'conditional' AND (${onlyIf})
             RETURNING payment_id`;
}

/** K1, inside the statement that records the command rejected or refused: its conditional obligations are void, kept. */
export function voidConditionalRefunds(commandId: string, why: string, onlyIf: SQL): SQL {
  return sql`UPDATE payment_refunds
                SET state = 'void', outcome_at = now(),
                    outcome = COALESCE(outcome, '{}'::jsonb)
                              || jsonb_build_object('voided', COALESCE(outcome -> 'voided', '[]'::jsonb)
                                   || jsonb_build_array(jsonb_build_object('command', ${commandId}::text, 'why', ${why}::text, 'at', now())))
              WHERE command_id = ${commandId}::uuid AND state = 'conditional' AND (${onlyIf})
             RETURNING payment_id`;
}

/** Record the obligations on their own (a planner with no transaction of its own to put them in). */
export async function requestRefunds(
  cap: WriteCapability,
  input: { orderId: string; paymentIds: readonly string[]; reason: string; requestedBy: string }
): Promise<void> {
  if (input.paymentIds.length === 0) return;
  await writeDb(cap).transact([refundObligationsStatement(input)]);
}

type Row = {
  payment_id: string;
  order_id: string;
  state: RefundState;
  claim_token: string | null;
  resolution: "confirmed" | "rejected" | null;
  last_error: string | null;
  stripe_payment_intent: string;
  past_fence: boolean;
  reason: string;
};

async function load(paymentId: string): Promise<Row | null> {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT r.payment_id, r.order_id, r.state, r.claim_token, r.resolution, r.last_error, r.reason,
             p.stripe_payment_intent,
             COALESCE(r.dispatched_at + make_interval(secs => ${SEND_FENCE_SECONDS}) <= now(), false) AS past_fence
        FROM payment_refunds r
        JOIN order_payments p ON p.id = r.payment_id AND p.order_id = r.order_id
       WHERE r.payment_id = ${paymentId}`)
  );
  return row ? { ...row, payment_id: String(row.payment_id), past_fence: row.past_fence === true } : null;
}

const answer = (row: Row): RefundRun => ({
  paymentId: row.payment_id,
  state: row.state,
  refunded: row.state === "confirmed" || (row.state === "resolved" && row.resolution === "confirmed"),
  detail: row.last_error,
});

const CLAIMANT = sql.raw(`'dispatched', 'unknown'`);

/** A state change and the alert that reports it, as ONE statement (the alert only if the change matched). */
async function changeWithAlert(
  cap: WriteCapability,
  change: SQL,
  alert: { dedupeKey: string; subject: string; body: string } | null
): Promise<boolean> {
  const [row] = rowsOf(
    await writeDb(cap).execute(sql`
      WITH changed AS (${change}),
           q AS (${alert ? opsAlertStatement(alert, sql`EXISTS (SELECT 1 FROM changed)`) : sql`SELECT NULL::uuid AS id WHERE false`})
      SELECT (SELECT count(*) FROM changed)::int AS changed, (SELECT count(*) FROM q)::int AS queued`)
  );
  if (alert && Number(row?.queued ?? 0) > 0) noteQueued(alert);
  return Number(row?.changed ?? 0) === 1;
}

const resolveLines = (paymentId: string) => [
  `Check the payment in Stripe, then record what is true:`,
  `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-payment-refund.ts --payment ${paymentId} --confirmed <refund id> --by <you> --evidence "<what you saw>" --write`,
  `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-payment-refund.ts --payment ${paymentId} --rejected --by <you> --evidence "<what you saw>" --write`,
  `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-payment-refund.ts --payment ${paymentId} --redispatch --by <you> --evidence "<proof it never happened>" --write`,
];

function unknownAlert(row: Row, why: string) {
  return {
    dedupeKey: `payment-refund-unknown:${row.payment_id}`,
    subject: `[returns] REFUND UNKNOWN — payment ${row.payment_id} (order ${row.order_id})`,
    body: [
      `We asked Stripe to refund a payment and cannot tell whether it happened. It will NOT be sent again automatically.`,
      ``,
      `Order:       ${row.order_id}`,
      `Payment:     ${row.payment_id} (intent ${row.stripe_payment_intent})`,
      `Owed for:    ${row.reason}`,
      `Why:         ${why}`,
      ``,
      ...resolveLines(row.payment_id),
    ].join("\n"),
  };
}

function blockedAlert(row: Row, why: string) {
  return {
    dedupeKey: `payment-refund-blocked:${row.payment_id}`,
    subject: `[returns] REFUND BLOCKED — payment ${row.payment_id} (order ${row.order_id})`,
    body: [
      `Stripe refused a refund we owe back BEFORE executing it, for a reason that will not fix itself`,
      `(an invalid key, a missing permission, or no Stripe configuration). Nothing was refunded.`,
      ``,
      `Order:       ${row.order_id}`,
      `Payment:     ${row.payment_id} (intent ${row.stripe_payment_intent})`,
      `Owed for:    ${row.reason}`,
      `Why:         ${why}`,
      ``,
      `Fix the Stripe configuration of this environment. The refund stays owed: settlement-recovery`,
      `sends it on its next run (every 15 minutes), once. This alert is sent once per payment.`,
    ].join("\n"),
  };
}

function rejectedAlert(row: Row, why: string) {
  return {
    dedupeKey: `payment-refund-rejected:${row.payment_id}`,
    subject: `[returns] REFUND REFUSED BY STRIPE — payment ${row.payment_id} (order ${row.order_id})`,
    body: [
      `Stripe refused to refund a payment we owe back. It will not be sent again; the customer is still owed it.`,
      ``,
      `Order:       ${row.order_id}`,
      `Payment:     ${row.payment_id} (intent ${row.stripe_payment_intent})`,
      `Owed for:    ${row.reason}`,
      `Stripe said: ${why}`,
      ``,
      `Refund them by hand in Stripe (or find why it was refused), then record it:`,
      `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-payment-refund.ts --payment ${row.payment_id} --confirmed <refund id> --by <you> --evidence "<what you did>" --write`,
    ].join("\n"),
  };
}

/** A dispatched row with no outcome past the send fence: `unknown`, never re-sent (§1a). */
async function markStale(cap: WriteCapability, row: Row): Promise<void> {
  const why = "no outcome recorded before the send fence";
  await changeWithAlert(
    cap,
    sql`UPDATE payment_refunds SET state = 'unknown', last_error = ${why}, outcome_at = now()
         WHERE payment_id = ${row.payment_id} AND state = 'dispatched' AND claim_token = ${row.claim_token}
           AND dispatched_at + make_interval(secs => ${SEND_FENCE_SECONDS}) <= now()
        RETURNING payment_id`,
    unknownAlert(row, why)
  );
}

/**
 * Run ONE obligation to an outcome. Safe to call any number of times: an
 * obligation with an outcome returns it; one in flight (inside its send fence)
 * is left to its sender; one past the fence becomes `unknown`; only an
 * `undispatched` one is sent.
 */
export async function runPaymentRefund(
  cap: WriteCapability,
  paymentId: string,
  send: RefundSender = stripeRefundSender
): Promise<RefundRun> {
  const row = await load(paymentId);
  if (!row) throw new Error(`no refund obligation for payment ${paymentId}`);
  if (row.state === "dispatched") {
    if (row.past_fence) await markStale(cap, row);
    return answer((await load(paymentId))!);
  }
  if (row.state !== "undispatched") return answer(row);

  const token = randomUUID();
  const [claimed] = rowsOf(
    await writeDb(cap).execute(sql`
      UPDATE payment_refunds SET state = 'dispatched', claim_token = ${token}, dispatched_at = now(), last_error = NULL
       WHERE payment_id = ${paymentId} AND state = 'undispatched'
      RETURNING payment_id`)
  );
  if (!claimed) return answer((await load(paymentId))!); // another runner took it

  let outcome: RefundDispatch;
  try {
    outcome = await send({ id: paymentId, paymentIntent: row.stripe_payment_intent }, paymentRefundKey(paymentId));
  } catch (error) {
    outcome = { kind: "ambiguous", reason: `sender threw after send: ${error instanceof Error ? error.message : String(error)}` };
  }
  const mine = sql`payment_id = ${paymentId} AND claim_token = ${token}`;
  switch (outcome.kind) {
    case "confirmed":
      await changeWithAlert(
        cap,
        sql`UPDATE payment_refunds
               SET state = 'confirmed', external_id = ${outcome.externalId},
                   outcome = COALESCE(outcome, '{}'::jsonb) || ${JSON.stringify({ stripe: outcome.evidence ?? null })}::jsonb, outcome_at = now(), last_error = NULL
             WHERE ${mine} AND state IN (${CLAIMANT})
            RETURNING payment_id`,
        null
      );
      break;
    case "rejected":
      await changeWithAlert(
        cap,
        sql`UPDATE payment_refunds
               SET state = 'rejected', last_error = ${outcome.reason}, outcome_at = now(),
                   outcome = COALESCE(outcome, '{}'::jsonb) || ${JSON.stringify({ stripe: outcome.evidence ?? null })}::jsonb
             WHERE ${mine} AND state IN (${CLAIMANT})
            RETURNING payment_id`,
        rejectedAlert(row, outcome.reason)
      );
      break;
    case "not-sent":
      await writeDb(cap).execute(sql`
        UPDATE payment_refunds
           SET state = 'undispatched', claim_token = NULL, dispatched_at = NULL, outcome_at = NULL,
               last_error = ${`not-sent: ${outcome.reason}`}
         WHERE ${mine} AND state IN (${CLAIMANT})`);
      break;
    case "blocked":
      // Nothing executed: the claim is given back (sent once the configuration
      // is fixed), and a human hears of it once per payment — same statement.
      await changeWithAlert(
        cap,
        sql`UPDATE payment_refunds
               SET state = 'undispatched', claim_token = NULL, dispatched_at = NULL, outcome_at = NULL,
                   last_error = ${`blocked: ${outcome.reason}`}
             WHERE ${mine} AND state IN (${CLAIMANT})
            RETURNING payment_id`,
        blockedAlert(row, outcome.reason)
      );
      break;
    case "ambiguous":
      await changeWithAlert(
        cap,
        sql`UPDATE payment_refunds
               SET state = 'unknown', last_error = ${outcome.reason}, outcome_at = now(),
                   outcome = COALESCE(outcome, '{}'::jsonb) || ${JSON.stringify({ stripe: outcome.evidence ?? null })}::jsonb
             WHERE ${mine} AND state = 'dispatched'
            RETURNING payment_id`,
        unknownAlert(row, outcome.reason)
      );
      break;
  }
  return answer((await load(paymentId))!);
}

/**
 * Where an obligation stands as a planner reports it: a run's answer, or
 * `not-run` when this dispatch could not run it (a read or write failed) —
 * it stays in the ledger and `settlement-recovery` runs it.
 */
export type RefundReport = Omit<RefundRun, "state"> & { state: RefundState | "not-run" };

/** The obligations of `paymentIds` as they stand now, read without acting. */
export async function refundReports(paymentIds: readonly string[]): Promise<RefundReport[]> {
  const out: RefundReport[] = [];
  for (const id of paymentIds) {
    const row = await load(id);
    out.push(row ? answer(row) : { paymentId: id, state: "not-run", refunded: false, detail: "no refund obligation recorded" });
  }
  return out;
}

/**
 * A planner's dispatch, AFTER the commit that recorded its obligations: run
 * each once. Never throws — a failure leaves the obligation to
 * `settlement-recovery`, and says so.
 */
export async function dispatchPaymentRefunds(
  cap: WriteCapability,
  paymentIds: readonly string[],
  send: RefundSender = stripeRefundSender
): Promise<RefundReport[]> {
  const out: RefundReport[] = [];
  for (const id of Array.from(new Set(paymentIds))) {
    try {
      out.push(await runPaymentRefund(cap, id, send));
    } catch (error) {
      // describeError: never a failed query's bound values (drizzle's own message lists them).
      const why = describeError(error);
      console.error(`Refund of payment ${id} not dispatched (settlement-recovery owns it): ${why}`);
      out.push({ paymentId: id, state: "not-run", refunded: false, detail: `not dispatched: ${why}` });
    }
  }
  return out;
}

/**
 * The obligations recovery would move now (read-only): the ONE selection
 * `recoverPaymentRefunds` runs on, and the pre-arm report reads (R2-9).
 */
export async function recoverablePaymentRefunds(limit: number): Promise<string[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT payment_id FROM payment_refunds
       WHERE state = 'undispatched'
          OR (state = 'dispatched' AND dispatched_at + make_interval(secs => ${SEND_FENCE_SECONDS}) <= now())
       ORDER BY created_at, payment_id
       LIMIT ${limit}`)
  ).map((r) => String(r.payment_id));
}

/**
 * The `settlement-recovery` cron's part: every obligation nobody finished —
 * `undispatched` (a crash between the planner's commit and the send, or a
 * not-sent answer), and `dispatched` past its send fence (→ `unknown`).
 */
export async function recoverPaymentRefunds(
  cap: WriteCapability,
  options: { deadline: number; limit?: number },
  send: RefundSender = stripeRefundSender
): Promise<{ runs: RefundRun[]; budgetExhausted: boolean }> {
  const runs: RefundRun[] = [];
  for (const paymentId of await recoverablePaymentRefunds(options.limit ?? 50)) {
    if (Date.now() >= options.deadline) return { runs, budgetExhausted: true };
    runs.push(await runPaymentRefund(cap, paymentId, send));
  }
  return { runs, budgetExhausted: false };
}

/**
 * A human's decision on an `unknown` obligation (they looked at Stripe):
 * `confirmed` (with the refund id; also for a `rejected` one refunded by
 * hand) or `rejected` → `resolved`; `redispatch`
 * (proof it never happened) → `undispatched`, only past the send fence, so a
 * slow sender can never be overtaken by a second send. Fenced on `unknown`.
 */
export async function resolvePaymentRefund(
  cap: WriteCapability,
  input: { paymentId: string; verdict: "confirmed" | "rejected" | "redispatch"; externalId?: string | null; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  if (!input.by.trim()) return "refused: --by names who decided";
  if (!input.evidence.trim()) return "refused: --evidence says what was seen";
  if (input.verdict === "confirmed" && !input.externalId) return "refused: --confirmed names the Stripe refund id";
  const row = await load(input.paymentId);
  if (!row) return `refused: no refund obligation for payment ${input.paymentId}`;
  // A refusal Stripe gave may since have been paid by hand: `confirmed` also closes a `rejected` one.
  const from = input.verdict === "confirmed" ? ["unknown", "rejected"] : ["unknown"];
  if (!from.includes(row.state)) return `refused: the refund of ${input.paymentId} is ${row.state}, not ${from.join(" or ")}`;
  if (input.verdict === "redispatch" && !row.past_fence) return `refused: the refund of ${input.paymentId} is inside its send fence`;
  if (!opts.write) return `would record ${input.verdict} on the refund of ${input.paymentId}`;
  const decision = JSON.stringify({ operator: { verdict: input.verdict, by: input.by, evidence: input.evidence, at: new Date().toISOString() } });
  const [done] = rowsOf(
    await writeDb(cap).execute(
      input.verdict === "redispatch"
        ? sql`UPDATE payment_refunds
                 SET state = 'undispatched', claim_token = NULL, dispatched_at = NULL, outcome_at = NULL,
                     last_error = ${`redispatch by ${input.by}: ${input.evidence}`},
                     outcome = COALESCE(outcome, '{}'::jsonb) || ${decision}::jsonb
               WHERE payment_id = ${input.paymentId} AND state = 'unknown'
                 AND dispatched_at + make_interval(secs => ${SEND_FENCE_SECONDS}) <= now()
              RETURNING payment_id`
        : sql`UPDATE payment_refunds
                 SET state = 'resolved', resolution = ${input.verdict}, resolved_by = ${input.by},
                     resolution_evidence = ${input.evidence}, external_id = ${input.externalId ?? null},
                     outcome = COALESCE(outcome, '{}'::jsonb) || ${decision}::jsonb, outcome_at = now()
               WHERE payment_id = ${input.paymentId} AND state = ANY (${`{${from.join(",")}}`}::text[])
              RETURNING payment_id`
    )
  );
  return done ? `recorded ${input.verdict} on the refund of ${input.paymentId}` : `refused: the refund of ${input.paymentId} changed; read it again`;
}
