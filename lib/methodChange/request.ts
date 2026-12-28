import "server-only";
// Change-method C1 + C2 + C3 + R2-3 + R3-8 items 2/4: the request.
//
//   1. Replay: the change id is the caller's idempotency key. A stored row
//      answers; the same id with another request is `idempotency-conflict`,
//      never a second row.
//   2. Snapshot, lock-free: the submission, its shipment and parcel, its
//      frozen agreement inputs → the collection's terms (terms.ts); Amphora's
//      record of the parcel's return, read BY ITS ID (its explicit `order_id`
//      is frozen for the ticket, R3-5). An Amphora read that fails decides
//      nothing and writes nothing (`unavailable`): the caller asks again with
//      the same id.
//   3. ONE transaction, under the lifecycle locks (R3-5): the eligibility
//      expression (eligibility.ts) decides, and the SAME statement persists
//      the answer with the immutable request — `refused` with its code,
//      `awaiting_payment` (a pay link; its email effect inserted with it), or
//      `committed` (a deduction or a waiver, W-10) followed by C4's statements (commit.ts) in
//      the same transaction.
//   4. After the commit: a pay link is created and attached by
//      compare-and-set (payLink.ts); a commit's effects are started and its
//      wake delivered (afterCommit.ts).
//
// cm-plan G2-2, the key fence: the transaction in 3 starts with the change
// id's CLAIM (lib/gateway/commandKeys.ts), before its locks. A key fenced by
// POST /api/returns/commands/{id}/fence rolls the decision back (`fenced`:
// nothing decided, charged or sent); a stored fence is answered before
// Amphora is read (the pre-check).
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";
import { Budget } from "@/lib/budget";
import { getAmphoraReturnsByIds } from "@/lib/server/amphora";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { describeError } from "@/lib/describeError";
import { claimStatements, isFencedRefusal, keyFenced } from "@/lib/gateway/commandKeys";
import { commitStatements } from "./commit";
import { refusalQuery } from "./eligibility";
import { payLinkKey } from "./keys";
import type { MethodChangeRefusal } from "./refusals";
import { changeAwaitingPayment, isChangeTerminal, type ChangeCompletion, type ChangeFailure, type MethodChangeState } from "./states";
import { CHANGE_SETTLEMENTS, changeTerms, type ChangeSettlement, type ChangeTerms } from "./terms";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** What the caller sends (B3's POST body, minus the id). */
export type MethodChangeRequest = {
  method: "AMPHORA";
  /** Europe/Madrid calendar date, YYYY-MM-DD. */
  pickupDate: string;
  reason: string;
  expectedState: { method: string; state: string };
  /** R3-8 item 2: what the preview showed. */
  expected: {
    agreementVersion: number;
    oldChargedFeeCents: number;
    newChargedFeeCents: number;
    settlement: ChangeSettlement;
    amountCents: number;
  };
};

/**
 * The request as a caller is shown it (Codex 283822e K8): its CLOSED fields
 * only — ids, the lane, a calendar date and money. The caller's free text
 * (`reason`, and `expectedState`'s strings) is part of the stored immutable
 * request (`method_changes.request`, which replay and conflict compare) and
 * never leaves the server: free text can carry customer data, and no
 * redaction of it is attempted — it is simply not part of any answer.
 */
export type PublicMethodChangeRequest = {
  submissionId: string;
  method: "AMPHORA";
  /** Europe/Madrid calendar date, YYYY-MM-DD. */
  pickupDate: string;
  expected: MethodChangeRequest["expected"];
};

/** A change as the caller sees it (R3-8 item 4): ids and money, never customer data. */
export type MethodChangeView = {
  id: string;
  submissionId: string;
  state: MethodChangeState;
  refusal: MethodChangeRefusal | null;
  /** K7: why a `failed` change failed (closed). */
  failure: ChangeFailure | null;
  terminal: boolean;
  request: PublicMethodChangeRequest;
  settlement: ChangeSettlement | null;
  amountCents: number | null;
  payUrl: string | null;
  payExpiresAt: string | null;
  /** cm-plan N1: the change's collection request (the id the confirm route takes), once committed. */
  collectionRequestId: string | null;
  /** That request's `ticket_id`: the Amphora ticket its ask wrote on (the confirm route's `amphoraTicketId`); null until the ask is confirmed. */
  askTicketId: string | null;
  /** The date confirmed on that request (confirmCollection), while it stands. */
  confirmedDate: string | null;
  /** R2-6: how a `done` change was completed (closed). */
  completion: ChangeCompletion | null;
};

export type RequestOutcome =
  | { kind: "answered"; change: MethodChangeView; replayed: boolean }
  | { kind: "idempotency-conflict"; changeId: string }
  /** G2-2: the key is fenced — this command did not happen and never will; nothing was decided or written. */
  | { kind: "fenced"; changeId: string }
  | { kind: "invalid"; detail: string }
  | { kind: "not-found" }
  | { kind: "unavailable"; detail: string };

export type PreviewOutcome =
  | {
      kind: "preview";
      eligible: boolean;
      refusal: MethodChangeRefusal | null;
      agreementVersion: number;
      oldChargedFeeCents: number;
      newChargedFeeCents: number;
      settlement: ChangeSettlement;
      amountCents: number;
      currency: "EUR";
    }
  | { kind: "invalid"; detail: string }
  | { kind: "not-found" }
  | { kind: "unavailable"; detail: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

const int = (v: unknown) => typeof v === "number" && Number.isInteger(v);

/** The request's shape, checked before anything is read or written. */
export function invalidRequest(r: any): string | null {
  if (!r || typeof r !== "object") return "the request is not an object";
  if (r.method !== "AMPHORA") return "method must be AMPHORA";
  if (!isCalendarDate(r.pickupDate)) return "pickupDate must be a YYYY-MM-DD calendar date";
  if (typeof r.reason !== "string" || r.reason.trim() === "") return "reason is required";
  const s = r.expectedState;
  if (!s || typeof s.method !== "string" || typeof s.state !== "string") return "expectedState {method, state} is required";
  const e = r.expected;
  if (!e || !int(e.agreementVersion) || !int(e.oldChargedFeeCents) || !int(e.newChargedFeeCents) || !int(e.amountCents)) {
    return "expected {agreementVersion, oldChargedFeeCents, newChargedFeeCents, settlement, amountCents} is required";
  }
  if (!(CHANGE_SETTLEMENTS as readonly unknown[]).includes(e.settlement)) return `expected.settlement must be one of ${CHANGE_SETTLEMENTS.join(", ")}`;
  return null;
}

/** The stored request: exactly the fields the caller's answer depends on (jsonb compares them by value). */
function canonical(r: MethodChangeRequest, requestedBy: string) {
  return {
    method: r.method,
    pickupDate: r.pickupDate,
    reason: r.reason,
    expectedState: { method: r.expectedState.method, state: r.expectedState.state },
    expected: {
      agreementVersion: r.expected.agreementVersion,
      oldChargedFeeCents: r.expected.oldChargedFeeCents,
      newChargedFeeCents: r.expected.newChargedFeeCents,
      settlement: r.expected.settlement,
      amountCents: r.expected.amountCents,
    },
    requestedBy,
  };
}

/** The stored request's closed fields, built field by field (never a copy minus some). */
function publicRequest(row: any): PublicMethodChangeRequest {
  const r = row.request ?? {};
  const e = r.expected ?? {};
  return {
    submissionId: String(row.submission_id),
    method: "AMPHORA",
    pickupDate: String(r.pickupDate),
    expected: {
      agreementVersion: Number(e.agreementVersion),
      oldChargedFeeCents: Number(e.oldChargedFeeCents),
      newChargedFeeCents: Number(e.newChargedFeeCents),
      settlement: e.settlement as ChangeSettlement,
      amountCents: Number(e.amountCents),
    },
  };
}

export function viewOf(row: any): MethodChangeView {
  const state = String(row.state) as MethodChangeState;
  return {
    id: String(row.id),
    submissionId: String(row.submission_id),
    state,
    refusal: row.refusal ? (String(row.refusal) as MethodChangeRefusal) : null,
    failure: row.failure ? (String(row.failure) as ChangeFailure) : null,
    terminal: isChangeTerminal(state),
    request: publicRequest(row),
    settlement: row.settlement ?? null,
    amountCents: row.amount_cents === null || row.amount_cents === undefined ? null : Number(row.amount_cents),
    payUrl: row.pay_url ?? null,
    payExpiresAt: row.session_expires_at ? new Date(row.session_expires_at).toISOString() : null,
    collectionRequestId: row.collection_request_id ? String(row.collection_request_id) : null,
    askTicketId: row.request_ticket_id ? String(row.request_ticket_id) : null,
    confirmedDate: row.request_confirmed_date ? String(row.request_confirmed_date) : null,
    completion: row.completion ? (String(row.completion) as ChangeCompletion) : null,
  };
}

export async function readChange(changeId: string): Promise<any | null> {
  if (!UUID.test(changeId)) return null;
  // The booking is the change's collection request's (cm-plan N1 R2-5): its
  // id, the ticket its ask wrote on, and its date while it is confirmed.
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT mc.*, c.id AS collection_request_id, c.ticket_id AS request_ticket_id,
             CASE WHEN c.state = 'confirmed' THEN to_char(c.confirmed_date, 'YYYY-MM-DD') END AS request_confirmed_date
        FROM method_changes mc LEFT JOIN collection_requests c ON c.method_change_id = mc.id
       WHERE mc.id = ${changeId}::uuid`)
  );
  return row ?? null;
}

/** What the request and the preview read before deciding. */
type Snapshot = {
  submissionId: string;
  orderId: string;
  returnMethod: string;
  agreementVersion: number;
  shipmentId: string | null;
  registrationId: string | null;
  amphoraReturnId: string | null;
  terms: ChangeTerms;
};

async function readSnapshot(submissionId: string): Promise<Snapshot | null> {
  if (!UUID.test(submissionId)) return null;
  const [s] = rowsOf(
    await readQuery(sql`
      SELECT s.id, s.order_id, s.return_method, s.admission_seq, s.tender, s.return_leg_cents, s.outbound_leg_cents,
             s.charged_fee_cents, s.stripe_charge_cents, s.waived_cents, sh.id AS shipment_id, sh.registration_id, r.amphora_return_id
        FROM return_submissions s
        LEFT JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
        LEFT JOIN parcel_registrations r ON r.id = sh.registration_id AND r.order_id = s.order_id
       WHERE s.id = ${submissionId}::uuid`)
  );
  if (!s) return null;
  const lines = rowsOf(
    await readQuery(sql`
      SELECT productsorder_id, action, quantity, returned_cents, replacement_cents
        FROM submission_lines WHERE submission_id = ${submissionId}::uuid ORDER BY productsorder_id`)
  );
  const terms = changeTerms({
    tender: s.tender,
    returnLegCents: Number(s.return_leg_cents),
    outboundLegCents: Number(s.outbound_leg_cents),
    chargedFeeCents: Number(s.charged_fee_cents),
    stripeChargeCents: Number(s.stripe_charge_cents),
    waivedCents: Number(s.waived_cents),
    lines: lines.map((l) => ({
      id: Number(l.productsorder_id),
      action: String(l.action),
      quantity: Number(l.quantity),
      returnedCents: Number(l.returned_cents),
      replacementCents: Number(l.replacement_cents),
    })),
  });
  return {
    submissionId: String(s.id),
    orderId: String(s.order_id),
    returnMethod: String(s.return_method),
    agreementVersion: Number(s.admission_seq),
    shipmentId: s.shipment_id ? String(s.shipment_id) : null,
    registrationId: s.registration_id ? String(s.registration_id) : null,
    amphoraReturnId: s.amphora_return_id ? String(s.amphora_return_id) : null,
    terms,
  };
}

/** Amphora's record of the frozen return, by its id: PENDING, and the order it belongs to. */
type AmphoraFacts = { notPending: boolean; orderId: string | null };

export type AmphoraReader = (ids: readonly string[]) => Promise<Array<{ id: string; order_id?: string | null; internal_status: string }>>;

const AMPHORA_READ_MS = 8_000;
const productionReader: AmphoraReader = (ids) => getAmphoraReturnsByIds(ids, { caller: "method-change", budget: Budget.of(AMPHORA_READ_MS) });

async function amphoraFacts(snap: Snapshot, read: AmphoraReader): Promise<AmphoraFacts | { unavailable: string }> {
  // Nothing to ask Amphora about: the parcel clauses refuse it (not-registered).
  if (!snap.amphoraReturnId || snap.returnMethod !== "SELF") return { notPending: false, orderId: null };
  let records;
  try {
    records = await read([snap.amphoraReturnId]);
  } catch (error) {
    return { unavailable: `Amphora read of ${snap.amphoraReturnId} failed: ${describeError(error)}` };
  }
  const record = records.find((r) => String(r.id) === snap.amphoraReturnId);
  const orderId = record?.order_id ? String(record.order_id) : null;
  return { notPending: !record || String(record.internal_status).toUpperCase() !== "PENDING" || !orderId, orderId };
}

const EXPECTED_STATE = { method: "SELF", state: "accepted" } as const;

/** R3-8 item 2: the preview's answer, lock-free and writing nothing. */
export async function previewMethodChange(
  submissionId: string,
  query: { method: unknown; pickupDate: unknown },
  deps: { readAmphora?: AmphoraReader } = {}
): Promise<PreviewOutcome> {
  if (query.method !== "AMPHORA") return { kind: "invalid", detail: "method must be AMPHORA" };
  if (!isCalendarDate(query.pickupDate)) return { kind: "invalid", detail: "pickupDate must be a YYYY-MM-DD calendar date" };
  const snap = await readSnapshot(submissionId);
  if (!snap) return { kind: "not-found" };
  const facts = await amphoraFacts(snap, deps.readAmphora ?? productionReader);
  if ("unavailable" in facts) return { kind: "unavailable", detail: facts.unavailable };
  const [row] = rowsOf(
    await readQuery(
      refusalQuery({
        submissionId: snap.submissionId,
        orderId: snap.orderId,
        shipmentId: snap.shipmentId,
        registrationId: snap.registrationId,
        amphoraReturnId: snap.amphoraReturnId,
        agreementVersion: snap.agreementVersion,
        requestedDate: query.pickupDate,
        payLinkLeadTime: snap.terms.settlement === "pay-link",
        self: null,
        amphoraNotPending: facts.notPending,
        stateChanged: false,
        moneyMismatch: false,
      })
    )
  );
  if (!row) return { kind: "not-found" };
  const refusal = (row.refusal ?? null) as MethodChangeRefusal | null;
  return {
    kind: "preview",
    eligible: refusal === null,
    refusal,
    agreementVersion: snap.agreementVersion,
    oldChargedFeeCents: snap.terms.oldChargedFeeCents,
    newChargedFeeCents: snap.terms.newChargedFeeCents,
    settlement: snap.terms.settlement,
    amountCents: snap.terms.amountCents,
    currency: "EUR",
  };
}

export type RequestDeps = {
  readAmphora?: AmphoraReader;
  /** After the decision commits (afterCommit.ts); tests replace it. */
  after?: (job: VerifiedOrderId, change: any) => Promise<void>;
};

/**
 * `mint`: the entry point's credential for the submission's order (F1 rule 4 —
 * the gateway route, the CLI script), never minted here.
 */
export async function requestMethodChange(
  mint: (orderId: string) => VerifiedOrderId,
  input: { changeId: string; submissionId: string; request: MethodChangeRequest; requestedBy: string },
  deps: RequestDeps = {}
): Promise<RequestOutcome> {
  if (!UUID.test(input.changeId)) return { kind: "invalid", detail: "the command id must be a uuid" };
  const shape = invalidRequest(input.request);
  if (shape) return { kind: "invalid", detail: shape };
  if (typeof input.requestedBy !== "string" || input.requestedBy.trim() === "") return { kind: "invalid", detail: "requestedBy is required" };
  const request = canonical(input.request, input.requestedBy);

  const answer = async (replayed: boolean): Promise<RequestOutcome | null> => {
    const row = await readChange(input.changeId);
    if (!row) return null;
    const same = row.submission_id === input.submissionId && JSON.stringify(sortKeys(row.request)) === JSON.stringify(sortKeys(request));
    if (!same) return { kind: "idempotency-conflict", changeId: input.changeId };
    return { kind: "answered", change: viewOf(row), replayed };
  };

  const stored = await answer(true);
  if (stored) {
    if (stored.kind !== "answered") return stored;
    return finish(mint(String((await readChange(input.changeId)).order_id)), true);
  }
  // G2-2 pre-check (the claim below is the authority): a fenced key reads nothing more.
  if (await keyFenced("method-change", input.changeId)) return { kind: "fenced", changeId: input.changeId };

  const snap = await readSnapshot(input.submissionId);
  if (!snap) return { kind: "not-found" };
  const facts = await amphoraFacts(snap, deps.readAmphora ?? productionReader);
  if ("unavailable" in facts) return { kind: "unavailable", detail: facts.unavailable };

  const t = snap.terms;
  const e = input.request.expected;
  const moneyMismatch =
    e.agreementVersion !== snap.agreementVersion ||
    e.oldChargedFeeCents !== t.oldChargedFeeCents ||
    e.newChargedFeeCents !== t.newChargedFeeCents ||
    e.settlement !== t.settlement ||
    e.amountCents !== t.amountCents;
  const stateChanged =
    input.request.expectedState.method !== EXPECTED_STATE.method || input.request.expectedState.state !== EXPECTED_STATE.state;

  const decision = refusalQuery({
    submissionId: snap.submissionId,
    orderId: snap.orderId,
    shipmentId: snap.shipmentId,
    registrationId: snap.registrationId,
    amphoraReturnId: snap.amphoraReturnId,
    agreementVersion: snap.agreementVersion,
    requestedDate: input.request.pickupDate,
    payLinkLeadTime: t.settlement === "pay-link",
    self: null,
    amphoraNotPending: facts.notPending,
    stateChanged,
    moneyMismatch,
  });
  const scope = { submissionId: snap.submissionId, orderId: snap.orderId };
  const locks = snap.shipmentId
    ? lifecycleLockPrefix(scope, snap.shipmentId)
    : [sql`SELECT s.id FROM return_submissions s WHERE s.id = ${snap.submissionId} AND s.order_id = ${snap.orderId} FOR UPDATE`];

  const decide = sql`
    WITH d AS (${decision}),
    ins AS (
      INSERT INTO method_changes (id, submission_id, order_id, from_method, to_method, request, requested_by, requested_date,
                                  state, refusal, shipment_id, registration_id, amphora_return_id, amphora_order_id,
                                  agreement_version, old_charged_fee_cents, new_charged_fee_cents, settlement, amount_cents,
                                  new_agreement, committed_at)
      SELECT ${input.changeId}::uuid, ${snap.submissionId}::uuid, ${snap.orderId}, 'SELF', 'AMPHORA', ${JSON.stringify(request)}::jsonb,
             ${input.requestedBy}, ${input.request.pickupDate}::date,
             CASE WHEN d.refusal IS NOT NULL THEN 'refused'
                  WHEN ${t.settlement} = 'pay-link' THEN 'awaiting_payment' ELSE 'committed' END,
             d.refusal, ${snap.shipmentId}::uuid, ${snap.registrationId}::uuid, ${snap.amphoraReturnId}::text, ${facts.orderId}::text,
             ${snap.agreementVersion}::int, ${t.oldChargedFeeCents}::int, ${t.newChargedFeeCents}::int, ${t.settlement}, ${t.amountCents}::int,
             ${JSON.stringify(t.agreement)}::jsonb,
             CASE WHEN d.refusal IS NULL AND ${t.settlement} <> 'pay-link' THEN now() END
        FROM d
      ON CONFLICT (id) DO NOTHING
      RETURNING id, state
    ),
    pl AS (
      INSERT INTO shipment_effects (shipment_id, kind, command_key, method_change_id)
      SELECT ${snap.shipmentId}::uuid, 'notify', ${payLinkKey(input.changeId)}, ins.id FROM ins WHERE ${changeAwaitingPayment(sql`ins`)}
      RETURNING id
    )
    SELECT (SELECT count(*) FROM ins)::int AS inserted`;

  // The key's claim first, before the locks (G2-2).
  const statements = [...claimStatements("method-change", input.changeId), ...locks, decide];
  // Nothing to pay (deducted or waived): C4 commits in this transaction.
  if (snap.shipmentId && t.settlement !== "pay-link") {
    statements.push(
      ...commitStatements({
        changeId: input.changeId,
        submissionId: snap.submissionId,
        orderId: snap.orderId,
        shipmentId: snap.shipmentId,
        agreement: t.agreement,
      })
    );
  }
  const job = mint(snap.orderId);
  try {
    await writeDb(job).transact(statements);
  } catch (error) {
    if (isFencedRefusal(error, "method-change", input.changeId)) return { kind: "fenced", changeId: input.changeId };
    throw error;
  }

  const decided = await answer(false);
  if (!decided) return { kind: "not-found" };
  if (decided.kind !== "answered") return decided;
  return finish(job, false);

  /**
   * After the decision committed: its follow-up (a pay link attached, a
   * commit's effects started). A failure there is logged, never the answer:
   * the decision stands, a replay runs the follow-up again, and recovery
   * (amphora-sync's reconcile, the unplanned-effect phase) covers a crash.
   */
  async function finish(job: VerifiedOrderId, replayed: boolean): Promise<RequestOutcome> {
    try {
      await (deps.after ?? defaultAfter)(job, await readChange(input.changeId));
    } catch (error) {
      console.error(`[method-change] ${input.changeId}: follow-up not run (replay or recovery will):`, describeError(error));
    }
    return { kind: "answered", change: viewOf(await readChange(input.changeId)), replayed };
  }
}

/** jsonb returns keys in its own order; compare by value. */
function sortKeys(v: any): any {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}

/** Production's after-decision work: wired in afterCommit.ts (a pay link, a commit's effects and wake). */
async function defaultAfter(job: VerifiedOrderId, change: any): Promise<void> {
  const { afterDecision } = await import("./afterCommit");
  await afterDecision(job, change);
}
