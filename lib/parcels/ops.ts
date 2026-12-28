import "server-only";
// F4-4a §6 table + R3-2/R3-3/R3-8/R3-9: the ONE audited command per refusal
// class, as functions `scripts/registration-ops.ts` runs (and the tests drive).
// Every command names who ran it (`by`) and, where it decides something, the
// evidence. Providers (Amphora, Shopify, Stripe) are injected.
//
//   sheet                  census CSV, one row per discovered return / Amphora
//                          record / label, with a SUGGESTED parcel (suggestion only)
//   decide                 the operator's edited sheet → one decision per parcel
//                          (nothing links without it; recorded by the import
//                          phase in the pause, by `record` afterwards)
//   record                 after the cutover: pending decisions → recordLegacyParcel
//   bind                   after drizzle/0023: the sheet's payment / notification
//   link                   join a submission to an existing parcel (a decision)
//   dispose                lib/parcels/dispositions.ts: ONE reviewed decision
//                          file for a row (`line_dispositions`), a discovered
//                          subject or a mapped notification (`parcel_dispositions`)
//                          — terminal, the decision kept as given (Rev 7.1 ch. 3/4)
//   allocate               split a short SKU: explicit reservations (trigger-capped)
//   awaiting-registration  starts the §4 investigation clock
//   release-stale          a stale `awaiting_payment` holder, abandoned only on
//                          Stripe's word (the existing settleCheckoutSession)
//   resolve-shortfall / bind-shortfall
//   reissue                a new parcel for a re-issued label; the old one superseded
//   cancel                 the registration command (R3-9): the whole parcel, once
//   resolve-investigation  settled | disposition:<id> | transferred:<id>, with evidence
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget } from "@/lib/server/identity";
import type { RefundTarget } from "@/lib/submissionCancellation";
import { paymentRefundKey } from "@/lib/server/refundPayment";
import { conditionalRefundsStatement, dispatchPaymentRefunds, refundReports, type RefundReport, type RefundSender } from "@/lib/payments/refundLedger";
import { recordCancelConfirmed, recordCancelEnded, recordCancelUnknown, type CancelCommand } from "@/lib/cancellation/commands";
import { SEND_FENCE_SECONDS } from "@/lib/lifecycle/effects";
import {
  cancellableAccepted,
  cancelledState,
  failedSubmission,
  isAwaitingPayment,
  isFailedSubmission,
  isReconciled,
  ownsItsLines,
} from "@/lib/submissionStates";
import { rowNotHeldBySettlement } from "@/lib/server/submissionScope";
import { parcelPhysicalVerdict, type ParcelDecisionPayload } from "./legacyParcel";
import { orderDecisionProblem, ordersWithUnplacedSubjects, pendingDecisionIds, recordOrderDecisions, type OrderParcelDecision } from "./orderDecision";
import {
  assertVerdict,
  bindLegacyPayment,
  bindNotificationHistory,
  capturedReturnRows,
  orderTrackingFact,
  decisionTerminal,
  verdictNow,
  isMappedTrackingKey,
  notificationBindingRefusal,
  publishedCensusRun,
  paymentBindingRefusal,
  recordPendingDecisions,
  type CapturedReturnRow,
  type DecisionOutcome,
  type BindingOutcome,
} from "./cutover";
import { MEMBERSHIP_CHANGED, orderLock, registrationLocks, registrationMembers, rowHolders, rowLocks, withFrozenMembers } from "./locks";
import { cancellationHeld } from "@/lib/cancellation/held";
import { targetLostAlerts, targetLostStatement } from "@/lib/methodChange/target";
import { collectionAskInFlight } from "@/lib/collection/predicates";
import { requestInvalidationStatement } from "@/lib/collection/outcomes";
import { noteQueued } from "@/lib/server/opsAlertOutbox";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const need = (value: string | undefined | null, what: string): string => {
  if (!value || !value.trim()) throw new Error(`${what} is required`);
  return value.trim();
};

/** A lock set refused because a submission joined the parcel after it was frozen (locks.ts). */
const REFUSED_MEMBERSHIP = `refused: ${MEMBERSHIP_CHANGED} — a submission joined the parcel meanwhile; nothing was written, run it again`;

// ── sheet / decide (R3-2) ────────────────────────────────────────────────────

export const SHEET_COLUMNS = [
  "order_id",
  "subject_kind",
  "subject_id",
  "suggested_parcel",
  "parcel",
  "method",
  "amphora_return_id",
  "label_id",
  "locator",
  "carrier",
  "carrier_url",
  "status",
  // Q1 / F4: on a `submission` row (one per legacy submission, listed once
  // `decide` has recorded its parcel) — the PaymentIntent (cutover evidence)
  // THAT submission was paid with, or `free`. A DECISION column (R1 round 2,
  // P1-1): `sheet` fills it only with the recorded binding; a person writes it.
  "payment",
  // Q4/R8: the order's notification-history key, kept on the rows of the ONE
  // parcel the customer was told about. A DECISION column: `sheet` fills it
  // only on the parcel the history is recorded as bound to.
  "notification",
  "evidence_note",
  // R1-A7 / Rev 7 B5: the STABLE id of the parcel decision these rows belong
  // to. On a decide sheet `sheet` issues one per suggested parcel not decided
  // yet (a person who regroups puts ONE of them on every row of the parcel):
  // `decide` records the decision under it, and a re-run names it. Once
  // recorded, `sheet` prints the recorded id; `bind` acts on it by id, with
  // its exact recorded membership.
  "decision_id",
  // R1 round 2 (P1-1): the suggestions, apart from the decisions — never
  // read by `bind`. A person copies one into its decision column to accept it.
  "suggested_payment",
  "suggested_notification",
  // Rev 7 B4: the published residual census run the decide sheet was printed
  // on — the reviewed snapshot a parcel decision is recorded against
  // (legacyParcel.ts recordParcelDecision). Empty on the bind sheet.
  "census_run_id",
  // R6-6: facts for the person deciding, filled from persisted data only and
  // never read as a decision. `shopify_status`: a `shopify_return` row's
  // captured status. `row_state` (refunded / done / open) and `residual`
  // (`admits:<basis>:<cap>` or `none:<class>` from the published census run;
  // empty: the run does not hold the row, so it is owned or disposed): on an
  // informational `row` line (see ROW_LINE_COLUMNS).
  "shopify_status",
  "row_state",
  "residual",
  // F-R4-2 (plan 2026-12-24 M5): more facts, never read as a decision.
  // `skus` (a Shopify return line: its manifest's SKUs), `order_locator` (the
  // order's own tracking as the snapshot holds it), `recorded` (what already
  // places the subject: `registration:<id>` or `disposition:<decision>:<value>`);
  // on a `row` line its return, return line, quantity and owning submission.
  "skus",
  "order_locator",
  "recorded",
  "return_gid",
  "return_line_item_id",
  "quantity",
  "owner_submission",
  // Addendum A2 (plan 2026-12-24, S2): facts, never read as a decision. On a
  // `row` line, each owner with its OWN return_method (`<submission id>:<method>`);
  // on every subject line, the order's legacy tracking attempt as the snapshot
  // holds it (`attempt <id> submitted <ts> verified <ts> by <who>`, or
  // `amphora-override verified <ts> by amphora`; empty: no attempt evidence).
  // An `amphora_record` line's `skus` are its items, `sku:quantity/received`.
  "owner_method",
  "order_tracking",
  // F-R5-3: a fact, never read by decide or bind. On the subject lines of an
  // order the count rule would group but decide refuses as one parcel (its
  // planning and order verdict, read when the sheet is printed): the refusal.
  // Those lines are printed ungrouped; the person groups them.
  "suggestion_refused",
] as const;

/**
 * R6-6 / Rev 7 B5: a `row` line (subject_id = productsorder id, one per local
 * row claiming a captured return) states facts. It is no subject: it carries
 * only these columns, and any other value on it is refused before grouping.
 */
const ROW_LINE_COLUMNS: ReadonlySet<string> = new Set([
  "order_id", "subject_kind", "subject_id", "census_run_id", "row_state", "residual",
  "return_gid", "return_line_item_id", "quantity", "owner_submission", "owner_method",
]);

/** The lanes a submission's own return_method can name (main's writer: SELF / AMPHORA / CORREOS). */
const LANE_METHODS: ReadonlySet<string> = new Set(["SELF", "AMPHORA", "CORREOS"]);

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * One row per discovered subject. The SUGGESTION groups an order's subjects
 * into one parcel when the order has exactly one Shopify return and at most
 * one Amphora record and one label AND decide would accept that parcel as
 * printed (F-R5-3: decide's own planning and order verdict, read when the
 * sheet is printed); otherwise every subject gets its own line and decision
 * id, `suggestion_refused` says why, and the operator groups them. `parcel` is left for the operator
 * until a decision exists.
 *
 * The flow (D1-A): `decide` records one decision per sheet parcel and nothing
 * else; the import phase (in the pause) or `record` (after it) records each
 * decision's parcel; `bind` (after drizzle/0023) binds payments and the
 * notification. Once a decision is recorded (R1-A7), the sheet prints its
 * rows with the recorded `parcel` and its `decision_id`, and `bind` acts on
 * that decision by id with its exact recorded membership.
 *
 * F4 (Codex review 35f2719): payment ownership is decided per SUBMISSION —
 * legacy reconstruction makes one per Shopify return × tender, so a return
 * is not a payment owner. Once a parcel is recorded, the sheet lists one
 * `submission` row per legacy submission linked to it (subject_id = its id,
 * with that parcel's decision_id); its `payment` is that submission's
 * decision, which `bind` records by that id.
 *
 * SUGGESTIONS (R1 round 2, P1-1: their own columns, never a decision; a
 * person copies one into its decision column to accept it):
 * `suggested_payment` only on an UNBOUND submission row of an order with ONE
 * legacy submission and ONE Stripe payment read; `suggested_notification`
 * only for an order's history neither bound nor disposed, when the whole
 * order is suggested as one parcel. Never by locator equality.
 *
 * RECORDED (re-printed by stable id, never re-derived — P1-1, P1-2): a
 * recorded parcel's rows carry its decision's `method`, `amphora_return_id`
 * and `label_id`; a bound submission's `payment` is `free` or its bound
 * PaymentIntent; a bound history row's key is on its parcel's evidence rows.
 */
/**
 * Which runbook step prints the sheet — named by the caller, never sniffed
 * from the schema (D1-A: a step reads only the schema at its boundary):
 *   decide  after drizzle/0018 (`decide`, and deciding again): no payment
 *           schema exists yet, so the payment columns are empty;
 *   bind    after drizzle/0023 (`bind`, `residual-payments`): each legacy
 *           submission's RECORDED payment (0020's provenance, its bound
 *           PaymentIntent) and its suggestion.
 */
export const SHEET_STAGES = ["decide", "bind"] as const;
export type SheetStage = (typeof SHEET_STAGES)[number];

export async function sheet(opts: { stage: SheetStage; order?: string }): Promise<string> {
  const { stage, order } = opts;
  // Rev 7 B4: a decide sheet is printed only on a published census run (the
  // runbook's residual-census step), and names it on every row.
  const census = stage === "decide" ? await publishedCensusRun() : null;
  if (stage === "decide" && !census) throw new Error("sheet --stage decide: no published residual census run (run the residual-census step first)");
  const runCell = census ? census.id : "";
  const evidence = rowsOf(
    await readQuery(sql`
      SELECT e.order_id, e.subject_kind, e.subject_id, e.payload,
             (SELECT s.order_columns ->> 'locator' FROM order_return_snapshots s WHERE s.order_id = e.order_id) AS order_locator,
             ${orderTrackingFact(sql`e.order_id`)} AS order_tracking,
             (SELECT 'disposition:' || x.decision_id || ':' || x.disposition FROM parcel_dispositions x
               WHERE x.subject_kind = e.subject_kind AND x.subject_id = e.subject_id) AS disposed,
             CASE e.subject_kind
               WHEN 'amphora_record' THEN (SELECT string_agg('registration:' || r.id, ' ') FROM parcel_registrations r
                                            WHERE r.amphora_return_id = e.subject_id AND r.order_id = e.order_id AND r.superseded_at IS NULL)
               WHEN 'label' THEN (SELECT 'registration:' || l.registration_id FROM return_labels l
                                   JOIN parcel_registrations r ON r.id = l.registration_id AND r.superseded_at IS NULL
                                  WHERE l.id::text = e.subject_id AND l.order_id = e.order_id)
               -- Codex code review 10: a return is registered through a link OR as a
               -- member of a recorded decision's registration (subjectRegistrations).
               ELSE (SELECT string_agg(DISTINCT 'registration:' || m.id, ' ' ORDER BY 'registration:' || m.id) FROM (
                       SELECT k.registration_id AS id FROM registration_links k
                         JOIN parcel_registrations r ON r.id = k.registration_id AND r.superseded_at IS NULL
                        WHERE k.shopify_return_id = e.subject_id AND r.order_id = e.order_id
                       UNION
                       SELECT r.id FROM parcel_registrations r JOIN parcel_decisions d ON d.id = r.decision_id
                        WHERE r.superseded_at IS NULL AND r.order_id = e.order_id AND jsonb_typeof(d.payload -> 'returns') = 'array'
                          AND (d.payload -> 'returns') ? e.subject_id) m) END AS registered
        FROM cutover_evidence e
       WHERE e.subject_kind IN ('shopify_return', 'amphora_record', 'label')
         ${order ? sql`AND e.order_id = ${order}` : sql``}
       ORDER BY e.order_id, e.subject_kind, e.subject_id`)
  );
  const byOrder = new Map<string, any[]>();
  for (const e of evidence) byOrder.set(String(e.order_id), [...(byOrder.get(String(e.order_id)) ?? []), e]);
  const payments = new Map<string, string[]>();
  for (const p of rowsOf(
    await readQuery(sql`SELECT order_id, subject_id FROM cutover_evidence WHERE subject_kind = 'stripe_payment'
                          ${order ? sql`AND order_id = ${order}` : sql``} ORDER BY subject_id`)
  )) {
    payments.set(String(p.order_id), [...(payments.get(String(p.order_id)) ?? []), String(p.subject_id)]);
  }
  // Q4: each order's history row, with what is RECORDED about it: the
  // registration it is bound to, or a `notification` disposition.
  const history = new Map(
    rowsOf(
      await readQuery(sql`
        SELECT n.order_id, n.key, n.registration_id,
               EXISTS (SELECT 1 FROM parcel_dispositions d WHERE d.subject_kind = 'notification' AND d.subject_id = n.order_id) AS disposed
          FROM notification_history n WHERE n.key IS NOT NULL
               ${order ? sql`AND n.order_id = ${order}` : sql``}`)
    ).map((h) => [String(h.order_id), { key: String(h.key), registrationId: h.registration_id ? String(h.registration_id) : null, disposed: h.disposed === true }])
  );
  // F4: the legacy submissions recorded so far, by the Shopify return they
  // travel in — and (R1-A7) the parcel decision of the registration they are
  // linked to.
  // R1 round 2 (P1-1): and each one's RECORDED payment decision.
  const legacySubs = new Map<string, Array<{ id: string; returnId: string; decisionId: string | null; payment: string }>>();
  for (const r of rowsOf(
    await readQuery(sql`
      SELECT DISTINCT s.order_id, s.id, k.shopify_return_id, pr.decision_id,
             ${
               stage === "bind"
                 ? sql`CASE s.payment_provenance WHEN 'free' THEN 'free'
                         WHEN 'paid' THEN (SELECT p.stripe_payment_intent FROM order_payments p WHERE p.id = s.payment_id) END`
                 : sql`NULL::text`
             } AS payment
        FROM return_submissions s
        JOIN registration_links k ON k.submission_id = s.id AND k.order_id = s.order_id
        LEFT JOIN parcel_registrations pr ON pr.id = k.registration_id AND pr.order_id = k.order_id
       WHERE s.provenance = 'legacy' ${order ? sql`AND s.order_id = ${order}` : sql``}
       ORDER BY s.order_id, k.shopify_return_id, s.id`)
  )) {
    const o = String(r.order_id);
    legacySubs.set(o, [
      ...(legacySubs.get(o) ?? []),
      { id: String(r.id), returnId: String(r.shopify_return_id), decisionId: r.decision_id ? String(r.decision_id) : null, payment: r.payment ? String(r.payment) : "" },
    ]);
  }
  // R1-A7: the operator's recorded decisions (`decide`), by the subjects they
  // name — the sheet round-trips their grouping and ids, never re-derives it.
  // R1 round 2 (P1-2): with the recorded payload and the registration it was recorded as.
  type Recorded = { id: string; sheetParcel: string; payload: ParcelDecisionPayload; registrationId: string | null; censusRunId: string };
  const decisions = new Map<string, Recorded>();
  const decisionById = new Map<string, Recorded>();
  for (const d of rowsOf(
    await readQuery(sql`
      SELECT d.id, d.order_id, d.payload, d.evidence, (SELECT r.id FROM parcel_registrations r WHERE r.decision_id = d.id) AS registration_id
        FROM parcel_decisions d
       WHERE d.evidence ? 'sheetParcel' AND d.evidence ? 'subjects' ${order ? sql`AND d.order_id = ${order}` : sql``}`)
  )) {
    const ev = typeof d.evidence === "string" ? JSON.parse(d.evidence) : d.evidence;
    const payload = (typeof d.payload === "string" ? JSON.parse(d.payload) : d.payload) as ParcelDecisionPayload;
    const entry: Recorded = { id: String(d.id), sheetParcel: String(ev.sheetParcel), payload, registrationId: d.registration_id ? String(d.registration_id) : null, censusRunId: String(ev.census?.run_id ?? "") };
    decisionById.set(entry.id, entry);
    for (const subject of (ev.subjects ?? []) as string[]) decisions.set(`${d.order_id}|${subject}`, entry);
  }
  // R6-6: the rows each captured return holds, with what is persisted about them.
  const rowLines = census ? await capturedReturnRows(census.id, order) : new Map<string, CapturedReturnRow[]>();
  const cellsOf = (values: Partial<Record<(typeof SHEET_COLUMNS)[number], unknown>>) => SHEET_COLUMNS.map((c) => csvCell(values[c])).join(",");
  type Values = Partial<Record<(typeof SHEET_COLUMNS)[number], unknown>>;
  /** Rev 7 B5: one fresh stable id per key not decided yet (decide sheet), kept per order across the evaluation and the print. */
  const issuedByOrder = new Map<string, Map<string, string>>();
  const issuedId = (orderId: string, key: string) => {
    if (stage !== "decide") return "";
    const issued = issuedByOrder.get(orderId) ?? new Map<string, string>();
    issuedByOrder.set(orderId, issued);
    if (!issued.has(key)) issued.set(key, randomUUID());
    return issued.get(key)!;
  };
  /** The subject lines of an order, grouped as ONE suggested parcel (`single`) or each on its own (M5). */
  const subjectLines = (orderId: string, items: any[], single: boolean, refusal: string): Values[] => {
    const amphora = items.find((i) => i.subject_kind === "amphora_record");
    const label = items.find((i) => i.subject_kind === "label");
    const h = history.get(orderId);
    // Addendum A2 (A4): a single return whose rows have ONE owner, recorded in a
    // lane, is suggested in that submission's OWN lane (a SELF return with an
    // Amphora ticket stays SELF); otherwise the physical rule below.
    // F-R5-3 (Codex B1): read from the owners as explicit data — every row of the
    // return held by exactly one submission, the same one, whose own method is a lane.
    const rows = rowLines.get(orderId) ?? [];
    const owner = rows.length > 0 && rows.every((r) => r.owners.length === 1) ? rows[0].owners[0] : null;
    const oneOwner = owner && rows.every((r) => r.owners[0].submissionId === owner.submissionId) ? owner : null;
    const ownerLane = single && oneOwner?.method && LANE_METHODS.has(oneOwner.method) ? oneOwner.method : "";
    return items.map((item) => {
      const recorded = decisions.get(`${orderId}|${item.subject_kind}:${item.subject_id}`) ?? null;
      const suggestion = recorded ? recorded.sheetParcel : single ? `${orderId}-1` : "";
      const ret = single ? amphora?.payload : item.subject_kind === "amphora_record" ? item.payload : null;
      // Suggested lane (one suggested parcel): the owner's own lane; else an Amphora
      // record → AMPHORA, a Correos label → CORREOS. F-R5-3 (Codex B1): ungrouped, the
      // method — a decision input — stays empty (a record can travel in a SELF parcel,
      // a label in an AMPHORA one); a line carries only its own subject's id.
      const suggestedFacts = {
        method: !single ? "" : ownerLane ? ownerLane : ret ? "AMPHORA" : label ? "CORREOS" : "",
        amphora: ret?.id ?? "",
        label: single ? label?.subject_id ?? "" : item.subject_kind === "label" ? item.subject_id : "",
      };
      // P1-2: a recorded parcel's facts are its decision's payload, never re-derived.
      const facts = recorded
        ? { method: recorded.payload.method, amphora: recorded.payload.amphoraReturnId ?? "", label: recorded.payload.labelId === null || recorded.payload.labelId === undefined ? "" : String(recorded.payload.labelId) }
        : suggestedFacts;
      // P1-1: the notification decision only where the history row is recorded as bound.
      const boundHere = !!(recorded && h?.registrationId && recorded.registrationId === h.registrationId);
      return {
        order_id: orderId,
        subject_kind: item.subject_kind,
        subject_id: item.subject_id,
        suggested_parcel: suggestion,
        parcel: recorded ? recorded.sheetParcel : "",
        method: facts.method,
        amphora_return_id: facts.amphora,
        label_id: facts.label,
        locator: item.subject_kind === "label" ? item.payload?.trackingNumber : item.subject_kind === "amphora_record" ? item.payload?.carrier_number : "",
        carrier: item.subject_kind === "label" ? "CORREOS" : ret?.carrier,
        status: ret?.internal_status,
        notification: boundHere ? h!.key : "",
        decision_id: recorded ? recorded.id : issuedId(orderId, single ? suggestion : `${item.subject_kind}:${item.subject_id}`),
        // A suggestion only while nothing is recorded about the history row.
        suggested_notification: single && h && !h.registrationId && !h.disposed ? h.key : "",
        // A recorded decision keeps the run it was made on.
        census_run_id: census && recorded ? recorded.censusRunId : runCell,
        shopify_status: item.subject_kind === "shopify_return" ? item.payload?.status : "",
        skus:
          item.subject_kind === "shopify_return"
            ? ((item.payload?.lines ?? []) as Array<{ sku?: string }>).map((l) => l.sku ?? "").join(" ")
            : item.subject_kind === "amphora_record"
              ? ((item.payload?.items ?? []) as Array<{ sku?: string; quantity?: unknown; quantity_received?: unknown }>)
                  .map((i) => `${i.sku ?? ""}:${i.quantity ?? ""}/${i.quantity_received ?? ""}`).join(" ")
              : "",
        order_locator: item.order_locator ?? "",
        order_tracking: item.order_tracking ?? "",
        recorded: item.disposed ?? item.registered ?? "",
        suggestion_refused: refusal,
      };
    });
  };
  const shapeSingle = (items: any[]) => {
    const count = (k: string) => items.filter((i) => i.subject_kind === k).length;
    return count("shopify_return") === 1 && count("amphora_record") <= 1 && count("label") <= 1;
  };
  const recordedCount = (orderId: string, items: any[]) => items.filter((i) => decisions.has(`${orderId}|${i.subject_kind}:${i.subject_id}`)).length;
  /**
   * F-R5-3 (Codex code review P2-1): ONE per-order grouping state for every
   * rendering. On a decide sheet an order is printed as one parcel only when it
   * is wholly recorded (its record is printed) or it is a candidate — the single
   * shape with nothing recorded — that decide's planning did not refuse. A
   * partly recorded order prints its recorded subjects from their record and
   * every other subject ungrouped. The bind sheet keeps the count rule (it
   * suggests no grouping decide reads).
   */
  const grouped = (orderId: string, items: any[], refusal: string) => {
    if (!shapeSingle(items) || refusal) return false;
    if (stage !== "decide") return true;
    const n = recordedCount(orderId, items);
    return n === 0 || n === items.length;
  };
  /**
   * The sheet's lines. `refusals`: the orders whose grouping decide refuses
   * (printed ungrouped, the refusal shown). `taking`: every suggestion copied
   * into `parcel`, as a person accepting them all would (the text decide's
   * planning judges below).
   */
  const render = (refusals: ReadonlyMap<string, string>, taking: boolean): string[] => {
    const lines = [SHEET_COLUMNS.join(",")];
    const take = (v: Values): Values => (taking && !v.parcel && v.suggested_parcel ? { ...v, parcel: v.suggested_parcel } : v);
    for (const [orderId, items] of Array.from(byOrder)) {
      const refusal = refusals.get(orderId) ?? "";
      const single = grouped(orderId, items, refusal);
      for (const values of subjectLines(orderId, items, single, refusal)) lines.push(cellsOf(take(values)));
      const subs = legacySubs.get(orderId) ?? [];
      for (const sub of subs) {
        // R1-A7: a submission row names the decision of the parcel it is linked to.
        const recorded = sub.decisionId ? decisionById.get(sub.decisionId) ?? null : null;
        const suggestion = recorded ? recorded.sheetParcel : single ? `${orderId}-1` : "";
        // P1-1: the recorded payment decision; a suggestion only while it is unbound.
        const suggested = stage === "bind" && !sub.payment && subs.length === 1 && payments.get(orderId)?.length === 1 ? payments.get(orderId)![0] : "";
        lines.push(
          cellsOf(take({
            order_id: orderId,
            subject_kind: "submission",
            subject_id: sub.id,
            suggested_parcel: suggestion,
            parcel: recorded ? recorded.sheetParcel : "",
            payment: sub.payment,
            decision_id: recorded ? recorded.id : "",
            suggested_payment: suggested,
            // Codex code review P2-2: a recorded parcel's member keeps the run its decision was made on.
            census_run_id: census && recorded ? recorded.censusRunId : runCell,
          }))
        );
      }
      for (const r of rowLines.get(orderId) ?? []) {
        lines.push(
          cellsOf({
            order_id: orderId, subject_kind: "row", subject_id: r.id, census_run_id: runCell, row_state: r.state, residual: r.residual,
            return_gid: r.returnGid, return_line_item_id: r.returnLineItemId, quantity: r.quantity, owner_submission: r.ownerSubmission,
            owner_method: r.ownerMethod,
          })
        );
      }
    }
    return lines;
  };
  // F-R5-3: an order's subjects are suggested as ONE parcel only when decide
  // would accept the sheet as a person takes it. The count rule (one Shopify
  // return, at most one Amphora record and one label, nothing recorded) only
  // builds the candidate; decide's own planning (planSheet: the global grouping,
  // the file rules, planOrder with the physical verdict) and its dry order
  // verdict (orderDecisionProblem) judge the whole sheet with every candidate
  // taken. One pass is SOUND at unchanged database state (not maximal): a
  // candidate is one whole order with nothing recorded and its own issued id,
  // so dropping a refused one removes all its parcel memberships (its lines
  // print with no parcel) and recorded parcels replay unchanged — the emitted
  // sheet's fresh claimants are a subset of those judged, each keeping its own
  // plan and verdict. A refused candidate is not re-tried in another grouping.
  const refusals = new Map<string, string>();
  if (stage === "decide") {
    const candidates = new Set(
      Array.from(byOrder)
        .filter(([orderId, items]) => shapeSingle(items) && recordedCount(orderId, items) === 0)
        .map(([orderId]) => orderId)
    );
    if (candidates.size > 0) {
      const entries = await planSheet(render(new Map(), true).join("\n") + "\n", { order });
      // A candidate is its order AND the decision id issued for it (explicit
      // identity: never the parcel text or a group's first member). Find the
      // planned parcel carrying that id, wherever decide's grouping put it.
      const carrying = new Map<string, { entry: Extract<SheetPlanEntry, { kind: "plan" }>; index: number }>();
      for (const e of entries) {
        if (e.kind !== "plan") continue;
        const planned = e.plan.planned;
        planned.forEach((pl, index) => {
          for (const id of distinct(pl.members, "decision_id")) if (!carrying.has(id)) carrying.set(id, { entry: e, index });
        });
      }
      await mapBounded(Array.from(candidates), PLAN_CONCURRENCY, async (orderId) => {
        const id = issuedId(orderId, `${orderId}-1`);
        const found = carrying.get(id);
        let refusal: string | null;
        if (!found) refusal = `suggested-parcel-not-planned:${id}`;
        else if (found.entry.plan.kind === "done") refusal = found.entry.plan.outcomes[found.index]?.refused[0] ?? `order-not-fresh:${orderId}`;
        else if (found.entry.orderId !== orderId) refusal = `suggested-parcel-planned-under:${found.entry.orderId}`;
        else refusal = found.entry.claimed ?? (await orderDecisionProblem(orderId, found.entry.plan.decisions));
        if (refusal) refusals.set(orderId, refusal);
      });
    }
  }
  const lines = render(refusals, false);
  return lines.join("\n") + "\n";
}

/** Parse the sheet strictly: the header, then rows of exactly its columns. */
export function parseSheet(text: string): Array<Record<(typeof SHEET_COLUMNS)[number], string>> {
  const records: string[][] = [];
  let cell = "";
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((c) => c !== "")) records.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    if (row.some((c) => c !== "")) records.push(row);
  }
  const [header, ...body] = records;
  if (!header || header.join(",") !== SHEET_COLUMNS.join(",")) throw new Error(`sheet header must be ${SHEET_COLUMNS.join(",")}`);
  return body.map((cells, n) => {
    if (cells.length !== SHEET_COLUMNS.length) throw new Error(`sheet line ${n + 2}: expected ${SHEET_COLUMNS.length} columns`);
    return Object.fromEntries(SHEET_COLUMNS.map((c, i) => [c, cells[i].trim()])) as any;
  });
}

/**
 * R1 round 2 (P1-3): every refusal as data. `refused` lists why the command
 * did not do what was asked (empty: it did, or would); `result` is for a person.
 */
export type OpOutcome = { result: string; refused: string[] };
export type DecideOutcome = OpOutcome & { parcel: string; orderId: string; decisionId: string | null };

/**
 * The operator's sheet, grouped by its `parcel` column (rows with no parcel
 * are not decided). Informational `row` lines never join a group; one that
 * carries anything but its facts is refused here, before grouping, whether or
 * not it names a parcel — `decide` and `bind` alike.
 */
function sheetParcels(text: string): {
  parcels: Map<string, Array<Record<(typeof SHEET_COLUMNS)[number], string>>>;
  informational: DecideOutcome[];
  /** F-R4-2 (M3): every order with a subject line in the sheet, placed in a parcel or not. */
  orders: Set<string>;
} {
  const parcels = new Map<string, ReturnType<typeof parseSheet>>();
  const informational: DecideOutcome[] = [];
  const orders = new Set<string>();
  for (const r of parseSheet(text)) {
    if (r.subject_kind !== "row" && r.subject_kind !== "submission") orders.add(r.order_id);
    if (r.subject_kind === "row") {
      const carried = SHEET_COLUMNS.filter((c) => !ROW_LINE_COLUMNS.has(c) && r[c]);
      if (carried.length) {
        const problem = `row-is-informational:${r.subject_id}:${carried.join("+")}`;
        informational.push({ parcel: r.parcel, orderId: r.order_id, decisionId: null, result: `refused: ${problem}`, refused: [problem] });
      }
    } else if (r.parcel) parcels.set(r.parcel, [...(parcels.get(r.parcel) ?? []), r]);
  }
  return { parcels, informational, orders };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const distinct = (members: Array<Record<string, string>>, k: (typeof SHEET_COLUMNS)[number]) =>
  Array.from(new Set(members.map((m) => m[k]).filter(Boolean)));

/** One sheet parcel's decision payload, or why the rows disagree. */
function payloadOf(members: Array<Record<string, string>>): { ok: true; orderId: string; payload: ParcelDecisionPayload } | { ok: false; orderId: string; problems: string[] } {
  const orders = new Set(members.map((m) => m.order_id));
  const one = (k: (typeof SHEET_COLUMNS)[number]) => distinct(members, k);
  const problems: string[] = [];
  if (orders.size !== 1) problems.push("rows of several orders");
  // locator / carrier / carrier_url / status are shown for the operator only:
  // the registration's facts come from the evidence (R3-4, Codex F16).
  for (const k of ["method", "amphora_return_id", "label_id"] as const) {
    if (one(k).length > 1) problems.push(`several ${k} values`);
  }
  const method = one("method")[0];
  if (!method || !["CORREOS", "AMPHORA", "SELF"].includes(method)) problems.push(`method ${method ?? "(none)"}`);
  const returns = members.filter((m) => m.subject_kind === "shopify_return").map((m) => m.subject_id);
  if (returns.length === 0) problems.push("no Shopify return");
  const orderId = members[0].order_id;
  if (problems.length) return { ok: false, orderId, problems };
  return {
    ok: true,
    orderId,
    payload: {
      returns: returns.sort(),
      method: method as ParcelDecisionPayload["method"],
      amphoraReturnId: one("amphora_return_id")[0] ?? null,
      labelId: one("label_id")[0] ? Number(one("label_id")[0]) : null,
    },
  };
}

/**
 * R1-A7 / Rev 7 B5: the recorded decision a sheet's parcel names, by its id
 * (the sheet's `decision_id`; `bind`, and `decide` run again), checked against EXACTLY what was recorded: the
 * same order and sheet parcel, an equal payload, and the same subjects (the
 * parcel's evidence rows; its submission rows must be linked to that
 * decision's registration). Problems, or the decision id.
 */
async function recordedDecisionOf(
  parcel: string,
  members: Array<Record<string, string>>,
  orderId: string,
  payload: ParcelDecisionPayload
): Promise<{ decisionId: string | null; problems: string[] }> {
  const ids = distinct(members, "decision_id");
  if (ids.length === 0) return { decisionId: null, problems: ["no decision_id on its rows (regenerate the sheet after the parcel was decided and recorded)"] };
  if (ids.length > 1) return { decisionId: null, problems: [`several decision_id values (${ids.join(", ")})`] };
  if (members.some((m) => !m.decision_id)) return { decisionId: null, problems: ["a row without the parcel's decision_id"] };
  const [d] = rowsOf(await readQuery(sql`SELECT id, order_id, payload, evidence FROM parcel_decisions WHERE id::text = ${ids[0]}`));
  if (!d) return { decisionId: null, problems: [`decision ${ids[0]} is not recorded`] };
  const problems: string[] = [];
  const ev = typeof d.evidence === "string" ? JSON.parse(d.evidence) : d.evidence ?? {};
  const recordedPayload = typeof d.payload === "string" ? JSON.parse(d.payload) : d.payload;
  if (String(d.order_id) !== orderId) problems.push(`decision ${ids[0]} is order ${d.order_id}'s`);
  if (String(ev.sheetParcel) !== parcel) problems.push(`decision ${ids[0]} was recorded as parcel ${ev.sheetParcel}, not ${parcel}`);
  const canon = (v: unknown) => JSON.stringify(v, Object.keys(v as object).sort());
  if (canon(recordedPayload) !== canon(payload)) problems.push(`the rows' parcel differs from decision ${ids[0]} as recorded`);
  const recordedSubjects = ((ev.subjects ?? []) as string[]).filter((x) => !x.startsWith("submission:")).sort();
  const sheetSubjects = members.filter((m) => m.subject_kind !== "submission").map((m) => `${m.subject_kind}:${m.subject_id}`).sort();
  if (JSON.stringify(recordedSubjects) !== JSON.stringify(sheetSubjects)) {
    problems.push(`membership differs from decision ${ids[0]}: recorded ${recordedSubjects.join(" ") || "(none)"}, sheet ${sheetSubjects.join(" ") || "(none)"}`);
  }
  return { decisionId: String(d.id), problems };
}

/**
 * The operator's sheet → decisions (F4 cutover B6, D1-A: deciding is
 * separated from recording and from binding). Rows sharing a `parcel` value
 * are ONE parcel: its Shopify returns, and at most one Amphora record, label,
 * method. Nothing is recorded here beyond the decisions: inside the cutover
 * pause the record phase records every pending decision through the
 * historical import writer (`cutover-registrations --phase record --write`);
 * after the cutover, `record` does it through the live writer.
 *
 * F-R4-2 (plan 2026-12-24 M3/M4): per ORDER, atomically. An order's parcels
 * are decided together or not at all (lib/parcels/orderDecision.ts: one
 * verdict, one transaction): every captured subject of the order placed
 * exactly once — in one of its parcels, disposed beforehand, or registered —
 * each parcel's method and carrier numbers agreeing, and no carrier number
 * claimed twice. A captured order with an unplaced subject that the sheet does
 * not name at all is refused `order-omitted`. drizzle/0018 schema only.
 */
export async function decide(job: SystemTarget, text: string, by: string, opts: { write: boolean; order?: string }): Promise<DecideOutcome[]> {
  need(by, "--by");
  const out: DecideOutcome[] = [];
  for (const entry of await planSheet(text, opts)) {
    if (entry.kind === "outcome") out.push(entry.outcome);
    else if (entry.kind === "named") {
      // Named, but no parcel: its subjects must already be placed (disposed or registered).
      const { orderId } = entry;
      const problem = await orderDecisionProblem(orderId, []);
      out.push(
        problem
          ? { parcel: "", orderId, decisionId: null, result: `refused: ${problem}`, refused: [problem] }
          : { parcel: "", orderId, decisionId: null, result: "nothing to decide", refused: [] }
      );
    } else if (entry.plan.kind === "done") out.push(...entry.plan.outcomes);
    else if (entry.claimed) out.push(...entry.plan.refuseAll(() => entry.claimed!));
    else out.push(...(await commitOrder(job, entry.orderId, entry.plan, by, opts)));
  }
  return out;
}

/** One step of a planned sheet, in decide's output order. */
type SheetPlanEntry =
  | { kind: "outcome"; outcome: DecideOutcome }
  | { kind: "named"; orderId: string }
  | { kind: "plan"; orderId: string; plan: OrderPlan; claimed: string | null };

/**
 * F-R5-3: decide's planning of a whole sheet — everything decide checks before
 * an order verdict, read-only, ONE function for decide and for the sheet's
 * suggestions: the parse and the global grouping by `parcel`; the scope
 * (outside it, or a captured order the sheet omits); orders named with no
 * parcel; a decision id on two parcels; a refused informational line; each
 * order's `planOrder`; then one carrier number in the fresh plans of two orders
 * (`numbersClaimedInFile`). The caller reads each fresh plan's order verdict
 * (`orderDecisionProblem`, dry) or records it (`commitOrder`).
 */
async function planSheet(text: string, opts: { order?: string }): Promise<SheetPlanEntry[]> {
  const { parcels, informational, orders: sheetOrders } = sheetParcels(text);
  const out: SheetPlanEntry[] = informational.map((outcome) => ({ kind: "outcome", outcome }));
  const refusedOutcome = (orderId: string, problem: string): SheetPlanEntry => ({
    kind: "outcome",
    outcome: { parcel: "", orderId, decisionId: null, result: `refused: ${problem}`, refused: [problem] },
  });
  // M3: the scope is explicit — every captured order, or the one --order — never the sheet's membership.
  const inScope = (orderId: string) => !opts.order || orderId === opts.order;
  for (const orderId of Array.from(sheetOrders)) {
    if (inScope(orderId)) continue;
    sheetOrders.delete(orderId);
    out.push(refusedOutcome(orderId, `order-outside-scope:${orderId}`));
  }
  const byOrder = new Map<string, Array<[string, Array<Record<(typeof SHEET_COLUMNS)[number], string>>]>>();
  for (const [parcel, members] of Array.from(parcels)) {
    const orderId = members[0].order_id;
    if (!inScope(orderId)) continue;
    byOrder.set(orderId, [...(byOrder.get(orderId) ?? []), [parcel, members]]);
  }
  for (const orderId of await ordersWithUnplacedSubjects(opts.order)) {
    if (!sheetOrders.has(orderId)) out.push(refusedOutcome(orderId, `order-omitted:${orderId}`));
  }
  for (const orderId of Array.from(sheetOrders).sort()) if (!byOrder.has(orderId)) out.push({ kind: "named", orderId });
  // Codex code review 6: the whole file is planned before anything is written, so
  // claims that collide across parcels or orders refuse every claimant — never
  // the later one by position. A decision id on two parcels, or one carrier
  // number in fresh decisions of two orders, is no allocation at all.
  const idParcels = new Map<string, Array<{ orderId: string; parcel: string }>>();
  for (const [orderId, group] of Array.from(byOrder))
    for (const [parcel, members] of group)
      for (const id of distinct(members, "decision_id")) idParcels.set(id, [...(idParcels.get(id) ?? []), { orderId, parcel }]);
  const fileProblem = new Map<string, string>();
  for (const [id, where] of Array.from(idParcels)) if (where.length > 1) for (const w of where) fileProblem.set(w.orderId, `decision-id-shared:${id}`);
  // Codex code review 8: a refused informational row of an order refuses the order.
  for (const i of informational) if (byOrder.has(i.orderId) && !fileProblem.has(i.orderId)) fileProblem.set(i.orderId, `order-not-decided:${i.orderId}:${i.refused[0]}`);
  // Planning only reads: orders are planned in bounded parallel, kept in the sheet's order.
  const groups = Array.from(byOrder);
  const plans = await mapBounded(groups, PLAN_CONCURRENCY, async ([orderId, group]) => ({ orderId, plan: await planOrder(orderId, group, fileProblem.get(orderId) ?? null) }));
  const claimedTwice = numbersClaimedInFile(
    plans.flatMap(({ orderId, plan }) => (plan.kind === "fresh" ? plan.decisions.map((d) => ({ orderId, numberKey: d.numberKey })) : []))
  );
  for (const { orderId, plan } of plans) out.push({ kind: "plan", orderId, plan, claimed: claimedTwice.get(orderId) ?? null });
  return out;
}

/** Orders planned at once (reads only; the database's connection limits, not correctness, bound it). */
const PLAN_CONCURRENCY = 8;

/** `fn` over `items`, at most `n` at a time; results in `items`' order. */
async function mapBounded<T, R>(items: readonly T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return results;
}

/**
 * Codex code review 6: one canonical carrier number in the fresh decisions of
 * two orders refuses every claimant (`number-claimed-in-file:<key>`) — never
 * the later one by position. Order id → refusal.
 */
export function numbersClaimedInFile(claims: ReadonlyArray<{ orderId: string; numberKey: string | null }>): Map<string, string> {
  const keyOrders = new Map<string, Set<string>>();
  for (const c of claims) if (c.numberKey) keyOrders.set(c.numberKey, new Set([...Array.from(keyOrders.get(c.numberKey) ?? []), c.orderId]));
  const refused = new Map<string, string>();
  for (const [key, os] of Array.from(keyOrders)) if (os.size > 1) for (const o of Array.from(os)) refused.set(o, `number-claimed-in-file:${key}`);
  return refused;
}

type SheetMembers = Array<Record<(typeof SHEET_COLUMNS)[number], string>>;
type Planned = { parcel: string; members: SheetMembers; decision: OrderParcelDecision | null; problems: string[]; recorded: boolean };
type OrderPlan =
  | { kind: "done"; outcomes: DecideOutcome[]; planned: Planned[] }
  | { kind: "fresh"; planned: Planned[]; decisions: OrderParcelDecision[]; refuseAll: (problemOf: (p: Planned) => string) => DecideOutcome[] };

/** An order's parcels checked as a whole: refused or replayed (`done`), or fresh decisions to record. */
async function planOrder(orderId: string, group: Array<[string, SheetMembers]>, fileProblem: string | null): Promise<OrderPlan> {
  const planned: Planned[] = [];
  for (const [parcel, members] of group) {
    const p: Planned = { parcel, members, decision: null, problems: [], recorded: false };
    planned.push(p);
    const decided = payloadOf(members);
    if (!decided.ok) {
      p.problems.push(...decided.problems);
      continue;
    }
    const { payload } = decided;
    // Rev 7 B4: the census run the person reviewed — carried from the sheet, one per parcel.
    const runs = distinct(members, "census_run_id");
    if (runs.length !== 1 || members.some((m) => !m.census_run_id)) {
      p.problems.push(`census_run_id: one published census run on every row of the parcel (found ${runs.join(", ") || "none"})`);
      continue;
    }
    // Rev 7 B5 (rule 4): the decision's identity is the id its rows carry.
    const ids = distinct(members, "decision_id");
    if (ids.length !== 1 || members.some((m) => !m.decision_id) || !UUID.test(ids[0])) {
      p.problems.push(`decision_id: one stable id (a uuid) on every row of the parcel (found ${ids.join(", ") || "none"})`);
      continue;
    }
    // M4: the parcel's subject lines ARE its record and label (no subject joins a parcel it does not name).
    const named = (kind: string) => members.filter((m) => m.subject_kind === kind).map((m) => m.subject_id).sort();
    const expectRecord = payload.amphoraReturnId ? [payload.amphoraReturnId] : [];
    const expectLabel = payload.labelId !== null ? [String(payload.labelId)] : [];
    if (JSON.stringify(named("amphora_record")) !== JSON.stringify(expectRecord) || JSON.stringify(named("label")) !== JSON.stringify(expectLabel)) {
      p.problems.push(`parcel-subject-mismatch:${parcel}`);
      continue;
    }
    const [recorded] = rowsOf(await readQuery(sql`SELECT evidence -> 'census' ->> 'run_id' AS run_id FROM parcel_decisions WHERE id = ${ids[0]}::uuid`));
    if (recorded) {
      // A replay: the id names the decision; everything else must equal it.
      p.recorded = true;
      const { decisionId, problems } = await recordedDecisionOf(parcel, members, orderId, payload);
      if (String(recorded.run_id) !== runs[0]) problems.push(`decision ${ids[0]} was recorded on census run ${recorded.run_id}, not ${runs[0]}`);
      p.problems.push(...problems);
      p.decision = { decisionId: decisionId ?? ids[0], payload, censusRunId: runs[0], numberKey: null, evidence: {} };
      continue;
    }
    const physical = await parcelPhysicalVerdict(orderId, payload);
    if (!physical.ok) {
      p.problems.push(physical.held);
      continue;
    }
    p.decision = {
      decisionId: ids[0],
      payload,
      censusRunId: runs[0],
      numberKey: physical.numberKey,
      evidence: { sheetParcel: parcel, subjects: members.map((m) => `${m.subject_kind}:${m.subject_id}`), note: distinct(members, "evidence_note") },
    };
  }
  /** Every parcel of the order refused: its own problems, or why the order as a whole was not decided. */
  const refuseAll = (problemOf: (p: Planned) => string): DecideOutcome[] =>
    planned.map((p) => {
      const problems = problemOf(p).split("; ");
      return { parcel: p.parcel, orderId, decisionId: null, result: `refused: ${problems.join("; ")}`, refused: problems };
    });
  // `planned[i]` is the parcel of `outcomes[i]` (refuseAll and the replay map planned in order).
  const done = (outcomes: DecideOutcome[]): OrderPlan => ({ kind: "done", outcomes, planned });
  if (fileProblem) return done(refuseAll(() => fileProblem));
  const first = planned.find((p) => p.problems.length > 0);
  // The order is decided whole or not at all.
  if (first) return done(refuseAll((p) => (p.problems.length ? p.problems.join("; ") : `order-not-decided:${orderId}:${first.parcel}`)));
  if (planned.every((p) => p.recorded)) {
    // Codex code review 7: a replay is the order's WHOLE recorded decision set —
    // every pending decision of the order is in the sheet — and the recorded
    // state still places every subject exactly once.
    const inSheet = new Set(planned.map((p) => p.decision!.decisionId));
    const missing = (await pendingDecisionIds(orderId)).find((id) => !inSheet.has(id));
    if (missing) return done(refuseAll(() => `order-partly-replayed:${orderId}:${missing}`));
    const placement = await orderDecisionProblem(orderId, []);
    if (placement) return done(refuseAll(() => placement));
    return done(planned.map((p) => ({ parcel: p.parcel, orderId, decisionId: p.decision!.decisionId, result: "decided", refused: [] })));
  }
  if (planned.some((p) => p.recorded)) return done(refuseAll(() => `order-partly-decided:${orderId}`));
  if ((await pendingDecisionIds(orderId)).length > 0) return done(refuseAll(() => `order-already-decided:${orderId}`));
  const keys = planned.map((p) => p.decision!.numberKey).filter((k): k is string => k !== null);
  const shared = keys.find((k, i) => keys.indexOf(k) !== i);
  if (shared) return done(refuseAll(() => `parcel-number-shared:${shared}`));
  return { kind: "fresh", planned, decisions: planned.map((p) => p.decision!), refuseAll };
}

/** A fresh order's decisions: the dry run reads the order verdict, the write records them in one transaction. */
async function commitOrder(
  job: SystemTarget,
  orderId: string,
  plan: Extract<OrderPlan, { kind: "fresh" }>,
  by: string,
  opts: { write: boolean }
): Promise<DecideOutcome[]> {
  const { planned, decisions, refuseAll } = plan;
  if (!opts.write) {
    const problem = await orderDecisionProblem(orderId, decisions);
    if (problem) return refuseAll(() => problem);
    return planned.map((p) => ({
      parcel: p.parcel, orderId, decisionId: null, result: `would decide ${JSON.stringify(p.decision!.payload)} on census run ${p.decision!.censusRunId}`, refused: [],
    }));
  }
  try {
    await recordOrderDecisions(job as any, orderId, by, decisions);
    return planned.map((p) => ({ parcel: p.parcel, orderId, decisionId: p.decision!.decisionId, result: "decided", refused: [] }));
  } catch (error: any) {
    // A named refusal of the order verdict under the locks, or an id taken meanwhile by another order's decision.
    const pg = error?.cause?.code ? error.cause : error;
    if (pg?.code === "RG001") return refuseAll(() => String(pg.message));
    if (pg?.code === "23505" && pg?.constraint === "parcel_decisions_pkey") return refuseAll(() => `decision-id-reused:${orderId}`);
    throw error;
  }
}

/** After the cutover (final schema): every pending decision recorded through the LIVE writer. */
export async function record(
  job: SystemTarget,
  only?: string
): Promise<Array<DecisionOutcome & { refused: string[] }>> {
  // Rev 5 R5-2a: a held decision is a refusal, so `registration-ops record` exits 1 (unresolvedOf).
  return (await recordPendingDecisions(job, only)).map((d) => ({ ...d, refused: d.kind === "held" ? [`decision ${d.decisionId}: ${d.reason}`] : [] }));
}

/**
 * The sheet's human bindings, AFTER drizzle/0023 (D1-A: payment ownership
 * needs 0020's columns and 0023's relation; a notification's historical
 * effect needs 0020's registration-owned effects):
 *   `payment`       on a `submission` row (one per legacy submission, listed
 *                   by `sheet` once the import recorded the parcels): the
 *                   PaymentIntent (cutover evidence) THAT submission was paid
 *                   with, or `free` (Q1/F4);
 *   `notification`  the order's notification-history key, on the rows of the
 *                   ONE parcel the customer was told about (Q4).
 * The parcel must already be recorded (its decision has a registration).
 */
export async function bind(job: SystemTarget, text: string, by: string, opts: { write: boolean }): Promise<DecideOutcome[]> {
  need(by, "--by");
  const { parcels, informational } = sheetParcels(text);
  const out: DecideOutcome[] = [...informational];
  for (const [parcel, members] of Array.from(parcels)) {
    // R1 round 2: the full sheet is bound (the runbook prints every order). A
    // parcel whose rows ask for nothing — no payment, no notification — is no
    // binding request: nothing to bind, nothing refused (e.g. a decided parcel
    // whose return was then disposed, so it was never recorded).
    if (!members.some((m) => m.payment || m.notification)) {
      out.push({ parcel, orderId: members[0].order_id, decisionId: null, result: "nothing to bind", refused: [] });
      continue;
    }
    const decided = payloadOf(members);
    if (!decided.ok) {
      out.push({ parcel, orderId: decided.orderId, decisionId: null, result: `refused: ${decided.problems.join("; ")}`, refused: decided.problems });
      continue;
    }
    const { orderId, payload } = decided;
    const problems: string[] = [];
    // Q1 / F4: a payment is bound per SUBMISSION, on its own row (its id):
    // `free` or a PaymentIntent this order's Stripe evidence holds. The
    // submission must be a legacy one travelling in one of THIS parcel's
    // Shopify returns.
    const intents = new Set(
      rowsOf(await readQuery(sql`SELECT subject_id FROM cutover_evidence WHERE subject_kind = 'stripe_payment' AND order_id = ${orderId}`))
        .map((r) => String(r.subject_id))
    );
    const subRows = members.filter((m) => m.subject_kind === "submission");
    const ofParcel = new Set(
      subRows.length === 0
        ? []
        : rowsOf(
            await readQuery(sql`
              SELECT s.id FROM return_submissions s
                JOIN registration_links k ON k.submission_id = s.id AND k.order_id = s.order_id
               WHERE s.order_id = ${orderId} AND s.provenance = 'legacy'
                 AND k.shopify_return_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(payload.returns)}::jsonb))`)
          ).map((r) => String(r.id))
    );
    for (const m of members) {
      if (m.subject_kind === "submission" && !ofParcel.has(m.subject_id)) {
        problems.push(`submission ${m.subject_id} is not a legacy submission of this parcel's Shopify returns`);
      }
      if (!m.payment) continue;
      if (m.subject_kind !== "submission") problems.push(`payment on a ${m.subject_kind} row (decide it on its submission row)`);
      else if (m.payment !== "free" && !intents.has(m.payment)) problems.push(`payment ${m.payment} is not a Stripe payment read for order ${orderId}`);
    }
    // Q4: the notification confirmation names the order's recorded key exactly.
    const notified = distinct(members, "notification");
    if (notified.length > 1) problems.push("several notification values");
    if (notified.length === 1) {
      const [h] = rowsOf(await readQuery(sql`SELECT key FROM notification_history WHERE order_id = ${orderId}`));
      if (!h || h.key !== notified[0]) problems.push(`notification ${notified[0]} is not order ${orderId}'s recorded key`);
    }
    const recorded = await recordedDecisionOf(parcel, members, orderId, payload);
    problems.push(...recorded.problems);
    const decisionId = recorded.problems.length === 0 ? recorded.decisionId : null;
    const [registration] = decisionId
      ? rowsOf(await readQuery(sql`SELECT id FROM parcel_registrations WHERE decision_id = ${decisionId}::uuid`))
      : [];
    if (decisionId && !registration) problems.push("the parcel is not recorded yet (decide, then the import phase or `record`)");
    if (problems.length) {
      out.push({ parcel, orderId, decisionId, result: `refused: ${problems.join("; ")}`, refused: problems });
      continue;
    }
    const paymentsOf = members.filter((m) => m.payment).map((m) => ({ submissionId: m.subject_id, payment: m.payment }));
    const notification = notified.length === 1 ? { orderId, registrationId: String(registration.id), key: notified[0] } : null;
    if (!opts.write) {
      // R1 round 2 (P2-2): the dry run reads the SAME refusal predicate the write asserts.
      const lines: string[] = [];
      const refused: string[] = [];
      for (const p of paymentsOf) {
        const why = await paymentBindingRefusal({ orderId, submissionId: p.submissionId, payment: p.payment });
        if (why) refused.push(`payment ${p.submissionId}: ${why}`);
        lines.push(`payment ${p.submissionId}: ${why ? `refused: ${why}` : `would bind ${p.payment}`}`);
      }
      if (notification) {
        const why = await notificationBindingRefusal(notification);
        if (why) refused.push(`notification: ${why}`);
        lines.push(`notification: ${why ? `refused: ${why}` : `would bind ${notification.key}`}`);
      }
      out.push({ parcel, orderId, decisionId, result: lines.join("; ") || "nothing to bind", refused });
      continue;
    }
    const lines: string[] = [];
    const refused: string[] = [];
    const record = (what: string, o: BindingOutcome) => {
      if (o.ok) lines.push(`${what}: ${o.text}`);
      else {
        refused.push(`${what}: ${o.refusal}`);
        lines.push(`${what}: refused: ${o.refusal}`);
      }
    };
    for (const p of paymentsOf) {
      const evidence = { sheetParcel: parcel, decisionId, note: distinct(members, "evidence_note")[0] ?? null };
      record(`payment ${p.submissionId}`, await bindLegacyPayment(job, { orderId, submissionId: p.submissionId, payment: p.payment, by, evidence }));
    }
    if (notification) record("notification", await bindNotificationHistory(job, { ...notification, by }));
    out.push({ parcel, orderId, decisionId, result: lines.join("; ") || "nothing to bind", refused });
  }
  return out;
}

// ── link / dispose / allocate / awaiting ─────────────────────────────────────

/**
 * The refusal predicate of `link` as ONE expression (null: it would link): the
 * registration still live; the submission this order's; the return captured
 * under this order, not disposed, travelling in no OTHER registration and named
 * by no pending decision (F-R4-2: a return is placed exactly once); not
 * already linked to this parcel.
 */
function linkVerdict(input: { registrationId: string; submissionId: string; shopifyReturnId: string }, orderId: string): SQL {
  const gid = input.shopifyReturnId;
  const rules: Array<[SQL, string]> = [
    [sql`EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.id = ${input.registrationId} AND r.order_id = ${orderId} AND r.state = 'live')`,
      `registration-not-live:${input.registrationId}`],
    [sql`EXISTS (SELECT 1 FROM return_submissions s WHERE s.id = ${input.submissionId} AND s.order_id = ${orderId})`, `submission-not-of-order:${input.submissionId}`],
    [sql`EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = 'shopify_return' AND e.subject_id = ${gid} AND e.order_id = ${orderId})`,
      `subject-not-of-order:shopify_return:${gid}`],
    [sql`NOT EXISTS (SELECT 1 FROM parcel_dispositions x WHERE x.subject_kind = 'shopify_return' AND x.subject_id = ${gid})`, `subject-disposed:shopify_return:${gid}`],
    [sql`NOT EXISTS (SELECT 1 FROM registration_links k JOIN parcel_registrations r ON r.id = k.registration_id
                      WHERE k.shopify_return_id = ${gid} AND r.order_id = ${orderId} AND r.superseded_at IS NULL AND r.id <> ${input.registrationId}::uuid)
         AND NOT EXISTS (SELECT 1 FROM parcel_registrations r JOIN parcel_decisions d ON d.id = r.decision_id
                          WHERE r.order_id = ${orderId} AND r.superseded_at IS NULL AND r.id <> ${input.registrationId}::uuid
                            AND jsonb_typeof(d.payload -> 'returns') = 'array' AND (d.payload -> 'returns') ? ${gid})`,
      `return-registered-elsewhere:${gid}`],
    [sql`NOT EXISTS (SELECT 1 FROM parcel_decisions pd
                      WHERE pd.order_id = ${orderId} AND pd.payload ? 'method' AND (pd.payload -> 'returns') ? ${gid}
                        AND NOT EXISTS (SELECT 1 FROM parcel_registrations r WHERE r.decision_id = pd.id)
                        AND NOT ${decisionTerminal(sql`pd`)})`,
      `return-in-pending-decision:${gid}`],
    [sql`NOT EXISTS (SELECT 1 FROM registration_links k WHERE k.registration_id = ${input.registrationId} AND k.submission_id = ${input.submissionId})`,
      `already-linked:${input.registrationId}:${input.submissionId}`],
  ];
  return sql`(SELECT CASE ${sql.join(rules.map(([ok, why]) => sql`WHEN (${ok}) IS NOT TRUE THEN ${why}`), sql` `)} END)`;
}

/** A typed refusal (Codex code review 8: registration-ops exits 1 on it, unresolvedOf). */
const refusedOutcome = (why: string): OpOutcome => ({ result: `refused: ${why}`, refused: [why] });

/** Join a submission to an existing live parcel (an operator decision, with its Shopify return). */
export async function link(
  job: SystemTarget,
  input: { registrationId: string; submissionId: string; shopifyReturnId: string; by: string; evidence: string },
  opts: { write: boolean }
): Promise<OpOutcome> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  const [reg] = rowsOf(await readQuery(sql`SELECT id, order_id, state FROM parcel_registrations WHERE id = ${input.registrationId}`));
  if (!reg || reg.state !== "live") return refusedOutcome(`registration-not-live:${input.registrationId}`);
  // F-R4-2 (M3): ONE verdict — the dry run reads it, the write asserts it under the locks.
  const verdict = linkVerdict(input, String(reg.order_id));
  if (!opts.write) {
    const problem = await verdictNow(verdict);
    return problem ? refusedOutcome(problem) : { result: `would link submission ${input.submissionId} to ${input.registrationId}`, refused: [] };
  }
  const decisionId = randomUUID();
  let linked: Awaited<ReturnType<typeof withFrozenMembers<unknown>>>;
  try {
  linked = await withFrozenMembers(() => registrationMembers(input.registrationId), (members) => writeDb(job).transact([
    // Rev 7.1 change 4 / Q8: the order row first, then the registration's
    // locks; under them the return is captured under this order and is not
    // disposed (dispositions.ts refuses the reverse under the same lock, and
    // counts this link as membership — subjectRegistrations).
    orderLock(String(reg.order_id)),
    ...registrationLocks(input.registrationId, members),
    // Review P1-6: the facts read before the locks, re-checked under them
    // (linkVerdict) — the same verdict the dry run read.
    assertVerdict(verdict),
    sql`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
        VALUES (${decisionId}, ${reg.order_id},
                ${JSON.stringify({ kind: "link", registrationId: input.registrationId, submissionId: input.submissionId, returns: [input.shopifyReturnId] })}::jsonb,
                ${input.by}, ${JSON.stringify({ note: input.evidence })}::jsonb)`,
    sql`INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
        VALUES (${input.registrationId}, ${input.submissionId}, ${reg.order_id}, ${input.shopifyReturnId}, ${input.by}, ${decisionId})`,
  ]));
  } catch (error: any) {
    const pg = error?.cause?.code ? error.cause : error;
    if (pg?.code === "RG001") return refusedOutcome(String(pg.message));
    throw error;
  }
  if (!linked.ok) return refusedOutcome(`${MEMBERSHIP_CHANGED} — a submission joined the parcel meanwhile; nothing was written, run it again`);
  return { result: `linked submission ${input.submissionId} to ${input.registrationId} (decision ${decisionId})`, refused: [] };
}

// dispose: one typed decision contract, lib/parcels/dispositions.ts (Rev 7.1
// changes 3 + 4, Q7) — rows, discovered subjects and notifications alike.

/**
 * Split a short SKU by hand: one `allocation` reservation per named row, of
 * that row's WHOLE parcel quantity (a reservation is never partial — Codex
 * F1); the capacity trigger caps them.
 */
export async function allocate(
  job: SystemTarget,
  input: { registrationId: string; sku: string; rows: number[]; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  if (input.rows.length === 0) return "refused: --rows names no row";
  const [reg] = rowsOf(await readQuery(sql`SELECT id, order_id FROM parcel_registrations WHERE id = ${input.registrationId}`));
  if (!reg) return `refused: no registration ${input.registrationId}`;
  if (!opts.write) return `would allocate ${JSON.stringify(input.rows)} of ${input.sku}`;
  try {
    const allocated = await withFrozenMembers(() => registrationMembers(input.registrationId), (members) => writeDb(job).transact([
      ...registrationLocks(input.registrationId, members),
      sql`
        INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by, evidence)
        SELECT v.po, ${input.registrationId}::uuid, ${reg.order_id}, ${input.sku},
               (SELECT l.quantity FROM parcel_lines l
                 WHERE l.registration_id = ${input.registrationId}::uuid AND l.productsorder_id = v.po AND l.sku = ${input.sku}),
               'allocation', ${input.by}, ${JSON.stringify({ note: input.evidence })}::jsonb
          FROM unnest(${`{${input.rows.map(Number).join(",")}}`}::int[]) AS v(po)`,
    ]));
    if (!allocated.ok) return REFUSED_MEMBERSHIP;
  } catch (error: any) {
    const pg = error?.cause?.code ? error.cause : error;
    if (["23514", "23503", "23505", "23502"].includes(pg?.code)) return `refused: ${pg.message}`;
    throw error;
  }
  return `allocated rows ${input.rows.join(", ")} of ${input.sku}`;
}

/** Not registered at Amphora yet: starts the investigation clock (set once). */
export async function awaitingRegistration(
  job: SystemTarget,
  input: { registrationId: string; by: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  if (!opts.write) return `would mark ${input.registrationId} awaiting registration`;
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE parcel_registrations SET awaiting_registration_since = now()
       WHERE id = ${input.registrationId} AND state = 'live' AND amphora_return_id IS NULL
         AND awaiting_registration_since IS NULL
      RETURNING id`)
  );
  return rows.length ? `${input.registrationId} awaiting registration` : `refused or already marked: ${input.registrationId}`;
}

// ── release-failed (§6, T9 R1-8) ─────────────────────────────────────────────

/**
 * A `failed` submission an operator has decided to let go: `failed →
 * cancelled` (audited by --by / --evidence), its shipment cancelled, its parcel
 * too when no other live shipment travels in it, its lines freed. Refused
 * while any of its effects may still be landing (`dispatched | unknown`) or
 * once settlement planned an operation for it. Money stays a human decision:
 * nothing is refunded here.
 */
export async function releaseFailed(
  job: SystemTarget,
  input: { submissionId: string; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  const id = input.submissionId;
  const [sub] = rowsOf(
    await readQuery(sql`
      SELECT s.id, s.state, s.order_id,
             (SELECT count(*) FROM shipment_effects e JOIN return_shipments sh ON sh.id = e.shipment_id
               WHERE sh.submission_id = s.id AND e.state IN ('dispatched', 'unknown'))::int AS in_flight,
             EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = s.id) AS ledger
        FROM return_submissions s WHERE s.id = ${id}`)
  );
  if (!sub) return `refused: no submission ${id}`;
  if (!isFailedSubmission(String(sub.state))) return `refused: submission ${id} is ${sub.state}, not failed`;
  if (Number(sub.in_flight) > 0) return `refused: ${sub.in_flight} effect(s) of ${id} are dispatched or unknown — resolve them first`;
  if (sub.ledger === true) return `refused: settlement planned operations for ${id} — a human decides its money`;
  if (!opts.write) return `would release failed submission ${id} (order ${sub.order_id}) as cancelled`;

  const sh = sql`(SELECT sh.id FROM return_shipments sh WHERE sh.submission_id = ${id})`;
  try {
    await writeDb(job).transact([
      // R3-5: submission, its shipment, its parcel.
      sql`SELECT id FROM return_submissions WHERE id = ${id} FOR UPDATE`,
      sql`SELECT id FROM return_shipments WHERE submission_id = ${id} FOR UPDATE`,
      sql`SELECT r.id FROM parcel_registrations r
           WHERE r.id IN (SELECT sh.registration_id FROM return_shipments sh WHERE sh.submission_id = ${id}) FOR UPDATE`,
      // The decision, re-checked under the locks — and THIS transaction's
      // consequences are bound to it (D5): if the CAS changed no row (another
      // release, or anything else, got there first), the assertion aborts the
      // whole transaction, so nothing below runs on a submission someone
      // else already released (and whose lines may since belong to a new one).
      sql`
        WITH released AS (
          UPDATE return_submissions
             SET state = 'cancelled', cancelled_by = ${input.by}, cancel_evidence = ${input.evidence}
           WHERE id = ${id} AND ${failedSubmission(sql`return_submissions`)} AND holder IS NULL
             AND NOT EXISTS (SELECT 1 FROM shipment_effects e WHERE e.shipment_id IN ${sh} AND e.state IN ('dispatched', 'unknown'))
             AND NOT EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = ${id})
          RETURNING id)
        SELECT assert_true(EXISTS (SELECT 1 FROM released), 'release-changed')`,
      sql`
        UPDATE return_shipments sh SET cancelled_at = now()
         WHERE sh.submission_id = ${id} AND sh.cancelled_at IS NULL`,
      sql`
        UPDATE parcel_registrations r SET state = 'cancelled', cancelled_at = now()
         WHERE r.state = 'live'
           AND r.id IN (SELECT sh.registration_id FROM return_shipments sh WHERE sh.submission_id = ${id})
           AND NOT EXISTS (SELECT 1 FROM return_shipments other WHERE other.registration_id = r.id AND other.cancelled_at IS NULL)`,
      sql`
        UPDATE productsorder p
           SET confirmed = false, return_id = NULL, return_line_item_id = NULL, action = NULL,
               reason = NULL, notes = NULL, new_variant_id = NULL, new_variant_title = NULL, changed = false
         WHERE p.id IN (SELECT sl.productsorder_id FROM submission_lines sl WHERE sl.submission_id = ${id})
           AND ${rowNotHeldBySettlement(sql`p`)}`,
    ]);
  } catch (error: any) {
    const pg = error?.cause?.code ? error.cause : error;
    if (pg?.code === "RG001") return `refused: ${id} changed while it was being released — read it again`;
    throw error;
  }
  return `released ${id}: cancelled by ${input.by}; its lines are free`;
}

// ── release-stale (R3-3) ─────────────────────────────────────────────────────

export type StaleSettler = (submissionId: string) => Promise<{ kind: "released" | "paid" | "unsettled"; detail?: string }>;

/** A stale `awaiting_payment` holder: settled on Stripe's word only (released only if the session expired). */
export async function releaseStale(
  input: { submissionId: string; by: string },
  settle: StaleSettler,
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  const [sub] = rowsOf(await readQuery(sql`SELECT id, state FROM return_submissions WHERE id = ${input.submissionId}`));
  if (!sub) return `refused: no submission ${input.submissionId}`;
  if (!isAwaitingPayment(String(sub.state))) return `refused: submission is ${sub.state}, not awaiting payment`;
  if (!opts.write) return `would settle ${input.submissionId} on Stripe's evidence`;
  const out = await settle(input.submissionId);
  return `${out.kind}${out.detail ? `: ${out.detail}` : ""}`;
}

// ── shortfalls ───────────────────────────────────────────────────────────────

export async function resolveShortfall(
  job: SystemTarget,
  input: { shortfallId: string; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  if (!opts.write) return `would resolve shortfall ${input.shortfallId}`;
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE receipt_shortfalls
         SET resolved_at = now(), resolved_by = ${input.by}, resolution_evidence = ${JSON.stringify({ note: input.evidence })}::jsonb
       WHERE id = ${input.shortfallId} AND resolved_at IS NULL
      RETURNING id`)
  );
  return rows.length ? `resolved ${input.shortfallId}` : `not open: ${input.shortfallId}`;
}

export async function bindShortfall(
  job: SystemTarget,
  input: { shortfallId: string; registrationId: string; by: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  if (!opts.write) return `would bind shortfall ${input.shortfallId} to ${input.registrationId}`;
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE receipt_shortfalls rs SET registration_id = r.id
        FROM parcel_registrations r
       WHERE rs.id = ${input.shortfallId} AND r.id = ${input.registrationId} AND r.order_id = rs.order_id
         AND rs.registration_id IS NULL
      RETURNING rs.id`)
  );
  return rows.length ? `bound ${input.shortfallId} to ${input.registrationId}` : `refused: ${input.shortfallId} (other order, or already bound)`;
}

// ── reissue (R3-8) ───────────────────────────────────────────────────────────

/** Who holds a parcel's member, as reissue's refusal names it (the row read by cancellationHeld). */
function heldBy(row: any): string {
  if (row.holder === "cancellation") return `cancel command ${row.holder_command ?? "(unrecorded)"}`;
  if (row.holder === "method_change") return `method change ${row.holder_method_change}`;
  if (row.asking === true) return "this parcel's collection ask (being sent, or its send is unknown)";
  return `a settlement hold on submission ${row.id}`;
}

/**
 * A re-issued label is a NEW parcel: one transaction under the parcel locks —
 * the old registration becomes `superseded` (its lines follow by the cascading
 * FK and stay as history with its labels and links), the new one gets the
 * links and the unreserved lines, every live shipment moves to it, and the new
 * label (if named) is bound to it. Reserved rows stay in the old parcel: their
 * received units were spent there.
 */
export async function reissue(
  job: SystemTarget,
  input: { registrationId: string; labelId: number | null; locator: string | null; carrier: string | null; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  const [reg] = rowsOf(await readQuery(sql`SELECT * FROM parcel_registrations WHERE id = ${input.registrationId}`));
  if (!reg || reg.state !== "live") return `refused: ${input.registrationId} is not live`;
  // cm-plan Q2: the SAME held predicate as both cancel claims
  // (lib/cancellation/held.ts) — an open cancellation, a method change, a
  // settlement hold or the parcel's collection ask in flight. Read here to
  // name the holder; decided again under the locks below.
  const [held] = rowsOf(await readQuery(sql`
    SELECT s.id, s.holder, s.holder_method_change, s.holder_command,
           ${collectionAskInFlight(sql`${input.registrationId}::uuid`)} AS asking
      FROM return_shipments sh JOIN return_submissions s ON s.id = sh.submission_id
     WHERE sh.registration_id = ${input.registrationId} AND sh.cancelled_at IS NULL AND ${cancellationHeld(sql`s`)}
     ORDER BY s.id LIMIT 1`));
  if (held) return `refused: held — ${heldBy(held)} holds this parcel; resolve it first`;
  if (!opts.write) return `would supersede ${input.registrationId} with a new parcel`;
  const next = randomUUID();
  const decisionId = randomUUID();
  let reissued;
  try {
    reissued = await withFrozenMembers(() => registrationMembers(input.registrationId), (members) => writeDb(job).transact([
      ...registrationLocks(input.registrationId, members),
      // cm-plan Q2 (with R3-7 and N1 R3-a): under the locks, no live member
      // is held — the one predicate both cancel claims read.
      sql`SELECT assert_true(NOT EXISTS (SELECT 1 FROM return_shipments sh JOIN return_submissions s ON s.id = sh.submission_id
                                          WHERE sh.registration_id = ${input.registrationId} AND sh.cancelled_at IS NULL
                                            AND ${cancellationHeld(sql`s`)}),
                          ${`held — a cancellation, a method change, a settlement hold or the collection ask holds this parcel; resolve it first`})`,
      sql`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
          VALUES (${decisionId}, ${reg.order_id},
                  ${JSON.stringify({ kind: "reissue", from: input.registrationId, to: next, labelId: input.labelId })}::jsonb,
                  ${input.by}, ${JSON.stringify({ note: input.evidence })}::jsonb)`,
      // D11-A (drizzle/0030): the re-issued parcel keeps the superseded one's
      // language decision — the same parcel's customer, the same choice.
      sql`INSERT INTO parcel_registrations (id, order_id, origin, decision_id, locator, carrier, email_locale, email_locale_basis)
          SELECT ${next}::uuid, r.order_id, 'legacy', ${decisionId}::uuid, ${input.locator}::text, ${input.carrier}::text, r.email_locale, r.email_locale_basis
            FROM parcel_registrations r WHERE r.id = ${input.registrationId} AND r.order_id = ${reg.order_id}`,
      sql`UPDATE parcel_registrations SET state = 'superseded', superseded_by = ${next}, superseded_at = now()
           WHERE id = ${input.registrationId}`,
      sql`INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
          SELECT ${next}::uuid, k.submission_id, k.order_id, COALESCE(k.shopify_return_id, s.shopify_return_id), ${input.by}, ${decisionId}::uuid
            FROM registration_links k JOIN return_submissions s ON s.id = k.submission_id
           WHERE k.registration_id = ${input.registrationId}`,
      sql`UPDATE return_shipments SET registration_id = ${next}
           WHERE registration_id = ${input.registrationId} AND cancelled_at IS NULL`,
      sql`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                                    shopify_return_line_item_id, sku, quantity, source)
          SELECT ${next}::uuid, 'live', l.order_id, l.productsorder_id, l.submission_id, l.shopify_return_line_item_id,
                 l.sku, l.quantity, l.source
            FROM parcel_lines l
           WHERE l.registration_id = ${input.registrationId}
             AND NOT EXISTS (SELECT 1 FROM receipt_reservations x WHERE x.productsorder_id = l.productsorder_id)`,
      input.labelId !== null
        ? sql`UPDATE return_labels SET registration_id = ${next} WHERE id = ${input.labelId} AND order_id = ${reg.order_id}`
        : sql`SELECT 1`,
      // cm-plan N1 R3-a: the OLD parcel's collection request no longer names
      // the live parcel — invalidated here (its confirmation evidence kept).
      requestInvalidationStatement(sql`c.registration_id = ${input.registrationId}::uuid`, "target-replaced"),
      // K4: a method change bound to the OLD parcel no longer has it — failed
      // (`target-replaced`), its unsent emails superseded, ops alerted, here.
      targetLostStatement(sql`mc.registration_id = ${input.registrationId}::uuid`, "target-replaced",
        `parcel ${input.registrationId} was re-issued as ${next}`),
    ]));
  } catch (error) {
    const refused = refusalOf(error);
    if (refused) return refused;
    throw error;
  }
  if (!reissued.ok) return REFUSED_MEMBERSHIP;
  const [lost] = rowsOf(reissued.value[reissued.value.length - 1]);
  for (const a of targetLostAlerts(lost)) noteQueued(a);
  const failed = (typeof lost?.failed === "string" ? JSON.parse(lost.failed) : lost?.failed ?? []) as string[];
  return `superseded ${input.registrationId} by ${next}` + (failed.length ? `; method change(s) failed (target-replaced): ${failed.join(", ")}` : "");
}

// ── cancel: the registration command (R3-9) ─────────────────────────────────

export type CancelProviders = {
  /** Cancel the parcel's Amphora record once. */
  amphoraCancel(returnId: string): Promise<{ kind: "confirmed" } | { kind: "rejected"; detail: string } | { kind: "unknown"; detail: string }>;
  /** Cancel one Shopify return (each distinct return once). */
  shopifyCancel(returnGid: string): Promise<{ ok: boolean; detail?: string }>;
  /**
   * cm R3-2: the refund ledger's sender (production: Stripe, keyed
   * `payment-refund:<payment id>`). The cancel never refunds by itself: it
   * records one obligation per payment (payment_refunds) and the LEDGER
   * sends each, after the commit that recorded it.
   */
  refundSender: RefundSender;
  /**
   * The final write: `finishCancellation` for the frozen members, fenced by
   * the command (its `confirmed → finished` in the same transaction) — its
   * capability minted by the caller (rule 4: scripts mint, lib does not).
   */
  finish(orderId: string, submissionIds: string[], commandId: string): Promise<void>;
};

type CancelPlan = {
  members: string[];
  /** Every fee refund the cancel owes, each with its own stable key. */
  refunds: Array<{ key: string; payment: RefundTarget }>;
  /** Every DISTINCT Shopify return the members are on: each cancelled once. */
  returns: string[];
};
type Outcome = { ok: boolean; detail?: string };
/**
 * A planned refund's record on the command, by its key: the ledger's state
 * (cm R3-2) — or, for a command a pre-ledger follow-up already ran, its
 * `{ ok }` (`ok: true` = Stripe refunded it then; no obligation is recorded
 * for it again).
 */
type RefundRecord = RefundReport | Outcome;
type CommandOutcome = {
  plan?: CancelPlan;
  amphora?: unknown;
  shopify?: Record<string, Outcome>;
  refunds?: Record<string, RefundRecord>;
  operator?: unknown;
};

/**
 * The whole parcel, once (R3-9; Codex F4 and its verification), as a
 * resumable command whose holds it OWNS (`return_submissions.holder_command`):
 *  1. CLAIM — the parcel's members frozen once (`withFrozenMembers`), locked in
 *     R3-5 order; the command row, then every live member held BY THIS
 *     command. A member settled, held by anyone (the customer's own cancel
 *     included) or already cancelled refuses the whole parcel.
 *  2. PLAN — each lifecycle member's own fee; the legacy members' ONE portal
 *     payment, refunded once for the parcel; the DISTINCT Shopify returns. An
 *     unplannable member refuses the command and gives its holds back.
 *  3. DISPATCH the Amphora cancel ONCE under the claim token. Rejected → holds
 *     back. Unknown (or a crash past the send fence) → `unknown`, never sent
 *     again: `resolve-cancel` records what a human saw.
 *  4. FOLLOW-UPS, each persisted as it lands.
 *  5. FINISH only when every follow-up succeeded: `confirmed → finished` and
 *     `finishCancellation`, in ONE transaction. A finished command is never
 *     resumed. Every hold release is the same statement as the command's own
 *     fenced transition, and touches only this command's holds.
 */
export async function cancelRegistration(
  job: SystemTarget,
  input: { registrationId: string; by: string },
  providers: CancelProviders,
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  const [reg] = rowsOf(await readQuery(sql`SELECT * FROM parcel_registrations WHERE id = ${input.registrationId}`));
  if (!reg) return `refused: no parcel ${input.registrationId}`;
  const [open] = rowsOf(
    await readQuery(sql`
      SELECT c.*, c.dispatched_at + make_interval(secs => ${SEND_FENCE_SECONDS}) <= now() AS past_fence
        FROM registration_commands c
       WHERE c.registration_id = ${input.registrationId} AND c.kind = 'amphora_cancel'
         AND c.state NOT IN ('rejected', 'refused', 'resolved', 'finished')`)
  );
  if (!open && reg.state !== "live") return `refused: ${input.registrationId} is not live`;
  if (!opts.write) {
    return open
      ? `would resume cancel command ${open.id} (${open.state}) of parcel ${input.registrationId}`
      : `would cancel parcel ${input.registrationId} (Amphora ${reg.amphora_return_id ?? "none"})`;
  }

  let command = open;
  if (!command) {
    const claimed = await claimRegistrationCancel(job, reg, input.by);
    if (typeof claimed === "string") return claimed;
    command = claimed;
  }
  switch (String(command.state)) {
    case "undispatched":
      return dispatchRegistrationCancel(job, reg, command, providers);
    case "dispatched":
      if (command.past_fence !== true) return `refused: cancel command ${command.id} is in flight (inside its send fence)`;
      await recordCancelUnknown(job, command, sql`state = 'dispatched' AND claim_token = ${command.claim_token}::uuid`,
        "no outcome recorded before the send fence");
      return `Amphora outcome unknown: command ${command.id} is unknown, holds kept — resolve-cancel records what was seen`;
    case "unknown":
      return `refused: cancel command ${command.id} is unknown — resolve-cancel --command ${command.id} --confirmed|--rejected first`;
    case "confirmed":
      return followUpRegistrationCancel(job, reg, command, providers);
    default:
      return `refused: cancel command ${command.id} is ${command.state}`;
  }
}

const refusalOf = (error: any): string | null => {
  const pg = error?.cause?.code ? error.cause : error;
  if (pg?.code === "RG001") return `refused: ${pg.message}`;
  if (pg?.code === "23505") return "refused: a cancel command for this parcel is already open";
  return null;
};

async function claimRegistrationCancel(job: SystemTarget, reg: any, by: string): Promise<any | string> {
  const commandId = randomUUID();
  const live = sql`(SELECT sh.submission_id FROM return_shipments sh
                     WHERE sh.registration_id = ${reg.id} AND sh.cancelled_at IS NULL)`;
  try {
    const claimed = await withFrozenMembers(
      () => registrationMembers(reg.id),
      (members) =>
        writeDb(job).transact([
          ...registrationLocks(reg.id, members),
          // The command first (registration → command, R3-5): the holds name it.
          sql`
            INSERT INTO registration_commands (id, registration_id, order_id, kind, members, state, decided_by, payments)
            SELECT ${commandId}, r.id, r.order_id, 'amphora_cancel',
                   (SELECT array_agg(m.submission_id ORDER BY m.submission_id) FROM ${live} m), 'undispatched', ${by},
                   -- K1: the payment set, frozen by the claim (under the members' locks).
                   COALESCE((SELECT array_agg(DISTINCT sp.payment_id ORDER BY sp.payment_id)
                               FROM submission_payments sp WHERE sp.submission_id IN ${live}), '{}'::uuid[])
              FROM parcel_registrations r
             WHERE r.id = ${reg.id}
               AND assert_true(r.state = 'live', ${`cancel-refused:the parcel is not live`})
               AND assert_true(EXISTS ${live}, ${`cancel-refused:the parcel has no live member`})`,
          // K1: a held member (lib/cancellation/held.ts — a method change, a
          // settlement hold) refuses the parcel, by name.
          sql`SELECT assert_true(
                NOT EXISTS (SELECT 1 FROM return_submissions s WHERE s.id IN ${live} AND ${cancellationHeld(sql`s`)}),
                ${`cancel-refused:held — a cancellation, a method change, a settlement hold or the collection ask holds a member; resolve it first`})`,
          sql`
            UPDATE return_submissions
               SET holder = 'cancellation', holder_since = now(), holder_command = ${commandId}
             WHERE id IN ${live} AND ${cancellableAccepted(sql`return_submissions`)} AND holder IS NULL
               AND NOT EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = return_submissions.id)`,
          // Every live member is held by THIS command — a hold another
          // cancellation took is not this command's, and refuses it.
          sql`SELECT assert_true(
                NOT EXISTS (SELECT 1 FROM return_submissions s
                             WHERE s.id IN ${live} AND s.holder_command IS DISTINCT FROM ${commandId}::uuid),
                ${`cancel-refused:a member is settled, held or already cancelled`})`,
          // K1: one refund obligation per frozen payment, conditional on THIS
          // command: owed only when Amphora confirms the cancel.
          conditionalRefundsStatement({
            commandId: sql`${commandId}::uuid`,
            orderId: String(reg.order_id),
            payments: sql`(SELECT c.payments FROM registration_commands c WHERE c.id = ${commandId}::uuid)`,
            reason: sql`${`registration-cancel:${commandId}`}::text`,
            requestedBy: by,
          }),
          // N1 REV 3 R3-a: the parcel's collection request is invalidated in
          // the claim (only if the claim took every hold: the asserts above).
          requestInvalidationStatement(sql`c.registration_id = ${reg.id}::uuid`, "cancelled"),
          // N1 REV 3 R3-a (K1): from the claim on, the parcel is being
          // cancelled — a member's method change still bound to it fails
          // (`cancelled`) HERE, with its unsent notices, never at the
          // confirmation (a confirm or a booked email could slip between).
          // A rejected cancel leaves it failed; the customer may ask again.
          targetLostStatement(
            sql`mc.order_id = ${String(reg.order_id)}
                AND mc.submission_id IN (SELECT s.id FROM return_submissions s WHERE s.holder_command = ${commandId}::uuid)`,
            "cancelled",
            `the parcel's cancellation was claimed (cancel command ${commandId})`
          ),
        ])
    );
    // Nothing was claimed (the transaction rolled back): the parcel stays
    // claimable, and the next run freezes and plans the new member set.
    if (!claimed.ok) return REFUSED_MEMBERSHIP;
    for (const a of targetLostAlerts(rowsOf(claimed.value[claimed.value.length - 1])[0])) noteQueued(a);
  } catch (error: any) {
    const refused = refusalOf(error);
    if (refused) return refused;
    throw error;
  }
  const [row] = rowsOf(await readQuery(sql`SELECT * FROM registration_commands WHERE id = ${commandId}`));
  return row;
}

/**
 * The command's own transition to `rejected` / `refused`: its conditional
 * obligations `void` and the holds IT owns released, in the same statement
 * (lib/cancellation/commands.ts). A late writer whose transition lost changes nothing.
 */
function releaseWithTransition(
  job: SystemTarget,
  command: any,
  to: "rejected" | "refused",
  fence: SQL,
  outcome: CommandOutcome,
  why: string
): Promise<boolean> {
  return recordCancelEnded(job, command as CancelCommand, to, fence, outcome, why);
}

async function planOf(reg: any, command: any): Promise<{ ok: true; plan: CancelPlan } | { ok: false; detail: string }> {
  const members = command.members as string[];
  const ids = sql`${`{${members.join(",")}}`}::uuid[]`;
  // R2-2/R3-1: each member's COMPLETE payment set (`submission_payments`: its
  // original and any method change's). The members are held by THIS command
  // (holder_command), so no binder can change their sets while it runs.
  const rows = rowsOf(
    await readQuery(sql`
      SELECT s.id, s.payment_provenance,
             COALESCE(k.shopify_return_id, s.shopify_return_id) AS return_gid,
             COALESCE((SELECT jsonb_agg(jsonb_build_object('id', p.id, 'paymentIntent', p.stripe_payment_intent) ORDER BY p.id)
                         FROM submission_payments sp
                         JOIN order_payments p ON p.id = sp.payment_id AND p.order_id = sp.order_id
                        WHERE sp.submission_id = s.id), '[]'::jsonb) AS payments
        FROM return_submissions s
        LEFT JOIN registration_links k ON k.registration_id = ${reg.id} AND k.submission_id = s.id
       WHERE s.id = ANY (${ids}) AND s.order_id = ${reg.order_id}
       ORDER BY s.id`)
  );
  if (rows.length !== members.length) return { ok: false, detail: "a frozen member is not of the parcel's order" };
  const plan: CancelPlan = { members, refunds: [], returns: [] };
  for (const r of rows) {
    if (!r.return_gid) return { ok: false, detail: `submission ${r.id} is on no Shopify return` };
    if (!plan.returns.includes(String(r.return_gid))) plan.returns.push(String(r.return_gid));
    // R6: the one rule the customer's cancel uses — every payment the member
    // owns, or nothing when it was free; an unbound one is a human's.
    const payments = (typeof r.payments === "string" ? JSON.parse(r.payments) : r.payments) as Array<{ id: string; paymentIntent: string }>;
    if (payments.length === 0 && r.payment_provenance !== "free") {
      return { ok: false, detail: `submission ${r.id} has no payment binding (paid or free is not on record)` };
    }
    for (const payment of payments) {
      // One refund per PAYMENT, keyed payment-refund:<payment id>: members that
      // paid together are refunded once.
      const key = paymentRefundKey(String(payment.id));
      if (!plan.refunds.some((f) => f.key === key)) {
        plan.refunds.push({ key, payment: { kind: "payment", payment: { id: String(payment.id), paymentIntent: String(payment.paymentIntent) } } });
      }
    }
  }
  // A payment that also funds a live submission outside this parcel is not
  // ours to refund whole: part of it pays for a return that stays.
  const [other] = rowsOf(
    await readQuery(sql`
      SELECT theirs.submission_id AS id, theirs.payment_id
        FROM submission_payments mine
        JOIN submission_payments theirs ON theirs.payment_id = mine.payment_id
        JOIN return_submissions o ON o.id = theirs.submission_id
       WHERE mine.submission_id = ANY (${ids})
         AND NOT (theirs.submission_id = ANY (${ids}))
         AND ${ownsItsLines(sql`o`)}
       LIMIT 1`)
  );
  if (other) {
    return { ok: false, detail: `payment ${other.payment_id} also paid for live submission ${other.id}, which is not in this parcel` };
  }
  return { ok: true, plan };
}

async function dispatchRegistrationCancel(job: SystemTarget, reg: any, command: any, providers: CancelProviders): Promise<string> {
  const planned = await planOf(reg, command);
  if (!planned.ok) {
    await releaseWithTransition(job, command, "refused", sql`state = 'undispatched'`, { operator: { refused: planned.detail } }, planned.detail);
    return `refused: ${planned.detail} — nothing sent, holds given back`;
  }
  const token = randomUUID();
  const [claimed] = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE registration_commands
         SET state = 'dispatched', claim_token = ${token}, dispatched_at = now(),
             outcome = ${JSON.stringify({ plan: planned.plan } satisfies CommandOutcome)}::jsonb
       WHERE id = ${command.id} AND state = 'undispatched'
      RETURNING id`)
  );
  if (!claimed) return `refused: cancel command ${command.id} was taken by another run`;
  const amphora = reg.amphora_return_id
    ? await providers.amphoraCancel(String(reg.amphora_return_id))
    : ({ kind: "confirmed", detail: "no Amphora record" } as const);
  const sent = sql`state = 'dispatched' AND claim_token = ${token}::uuid`;
  if (amphora.kind === "rejected") {
    const mine = await releaseWithTransition(job, command, "rejected", sent, { amphora }, `Amphora refused: ${amphora.detail}`);
    return mine
      ? `Amphora refused (${amphora.detail}): nothing cancelled, holds released`
      : `cancel command ${command.id} changed while its outcome was written (an operator decided it); nothing released`;
  }
  if (amphora.kind === "unknown") {
    const mine = await recordCancelUnknown(job, command, sent, amphora.detail);
    return mine
      ? `Amphora outcome unknown (${amphora.detail}): command ${command.id} stays unknown, holds kept, refunds conditional`
      : `cancel command ${command.id} changed while its outcome was written; read it again`;
  }
  // K1: confirmed and its refunds owed, ONE statement.
  if (!(await recordCancelConfirmed(job, command, sent, { amphora }))) {
    return `cancel command ${command.id} changed while its outcome was written; read it again`;
  }
  const [written] = rowsOf(await readQuery(sql`SELECT * FROM registration_commands WHERE id = ${command.id}`));
  return followUpRegistrationCancel(job, reg, written, providers);
}

/** A `confirmed` registration cancel's follow-ups (also settlement-recovery's, lib/cancellation/recovery.ts). */
export async function followUpRegistrationCancel(job: SystemTarget, reg: any, command: any, providers: CancelProviders): Promise<string> {
  const outcome = (command.outcome ?? {}) as CommandOutcome;
  if (!outcome.plan) return `refused: cancel command ${command.id} has no plan`;
  // The command's follow-up record: written while it is confirmed, and its
  // refunds also after it finished (their dispatch follows that commit).
  const persist = (path: "shopify" | "refunds", key: string, value: Outcome | RefundRecord) =>
    writeDb(job).execute(sql`
      UPDATE registration_commands
         SET outcome = jsonb_set(jsonb_set(outcome, ${`{${path}}`}::text[], COALESCE(outcome -> ${path}, '{}'::jsonb)),
                                 ${`{${path},${key}}`}::text[], ${JSON.stringify(value)}::jsonb)
       WHERE id = ${command.id} AND state IN ('confirmed', ${path === "refunds" ? "finished" : "confirmed"})`);

  // 1. K1: the frozen payment set's obligations were recorded at claim,
  //    conditional, and became owed in the statement that recorded Amphora's
  //    cancel (recordCancelConfirmed); they are dispatched after the finishing
  //    commit below.
  const ids = ((command.payments ?? []) as string[]).map(String);
  const record = async (reports: RefundReport[]) => {
    for (const r of reports) await persist("refunds", paymentRefundKey(r.paymentId), r);
  };
  await record(await refundReports(ids));

  // 2. Every distinct Shopify return, each persisted as it lands.
  const failures: string[] = [];
  for (const gid of outcome.plan.returns) {
    if (outcome.shopify?.[gid]?.ok) continue;
    const r = await providers.shopifyCancel(gid);
    await persist("shopify", gid, { ok: r.ok, detail: r.detail });
    if (!r.ok) failures.push(`Shopify ${gid}: ${r.detail ?? "refused"}`);
  }

  // 3. Finish only when every Shopify cancel landed.
  let finished = false;
  if (failures.length === 0) {
    try {
      await providers.finish(String(reg.order_id), command.members as string[], String(command.id));
      finished = true;
    } catch (error: any) {
      const refused = refusalOf(error);
      if (!refused) throw error; // the obligations stay; settlement-recovery sends them
      failures.push(refused);
    }
  }

  // 4. After the commit: the ledger sends each obligation once (a resumed
  //    command reads the outcome it already has). Not finished is not a
  //    reason to hold the customer's money.
  const refunds = await dispatchPaymentRefunds(job, ids, providers.refundSender);
  await record(refunds);
  const refundLine = refunds.length
    ? `; refunds: ${refunds.map((r) => `${r.paymentId} ${r.state}${r.detail ? ` (${r.detail})` : ""}`).join(", ")}`
    : "";

  if (!finished) {
    return `cancel command ${command.id}: Amphora cancelled, NOT finished — ${failures.join("; ")}. ` +
      `Holds kept; re-run cancel to retry only these${refundLine}`;
  }
  return `cancelled parcel ${reg.id} (${(command.members as string[]).length} member(s))${refundLine}`;
}

/**
 * A human's decision on an `unknown` cancel command (they looked at
 * Amphora): `confirmed` → the follow-ups run on the next `cancel` or settlement-recovery run;
 * `rejected` → nothing was cancelled, every hold of the command is given back.
 * Both are fenced on `unknown`: a late sender's outcome cannot undo them.
 */
export async function resolveCancel(
  job: SystemTarget,
  input: { commandId: string; verdict: "confirmed" | "rejected"; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  const [command] = rowsOf(await readQuery(sql`SELECT * FROM registration_commands WHERE id = ${input.commandId}`));
  if (!command) return `refused: no command ${input.commandId}`;
  if (command.state !== "unknown") return `refused: command ${input.commandId} is ${command.state}, not unknown`;
  if (!opts.write) return `would record ${input.verdict} on command ${input.commandId}`;
  const operator = { verdict: input.verdict, by: input.by, evidence: input.evidence, at: new Date().toISOString() };
  if (input.verdict === "rejected") {
    const mine = await releaseWithTransition(job, command, "rejected", sql`state = 'unknown'`, { operator }, `rejected by ${input.by}: ${input.evidence}`);
    return mine ? `command ${input.commandId} rejected: holds given back, refunds void` : `refused: command ${input.commandId} changed; read it again`;
  }
  const done = await recordCancelConfirmed(job, command as CancelCommand, sql`state = 'unknown'`, { operator });
  return done
    ? `command ${input.commandId} confirmed: its refunds are owed; settlement-recovery (or cancel again) finishes the follow-ups`
    : `refused: command ${input.commandId} changed; read it again`;
}

// ── investigations (R3-6) ────────────────────────────────────────────────────

export async function resolveInvestigation(
  job: SystemTarget,
  input: { investigationId: string; resolution: string; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  const [kind, ref] = input.resolution.split(":", 2) as [string, string | undefined];
  if (!["settled", "disposition", "transferred"].includes(kind)) return "refused: --resolution settled | disposition:<id> | transferred:<id>";
  if (kind !== "settled" && !ref) return `refused: ${kind} names its id (${kind}:<id>)`;
  if (!opts.write) return `would resolve ${input.investigationId} as ${input.resolution}`;
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE parcel_investigations
         SET resolved_at = now(), resolution = ${kind}, resolution_ref = ${ref ?? null}, resolved_by = ${input.by},
             resolution_evidence = ${JSON.stringify({ note: input.evidence })}::jsonb
       WHERE id = ${input.investigationId} AND resolved_at IS NULL
      RETURNING id`)
  );
  return rows.length ? `resolved ${input.investigationId} as ${input.resolution}` : `not open: ${input.investigationId}`;
}

/**
 * Every refusal in a command's typed outcome(s) (R1-A7; R1 round 2 P1-3: the
 * `refused` field, never the text): one entry per refusal, labelled by its
 * parcel when it has one. registration-ops exits 1 when this is not empty.
 */
export function unresolvedOf(result: unknown): string[] {
  const outcomes = Array.isArray(result) ? result : [result];
  return outcomes.flatMap((r) =>
    r && typeof r === "object" && Array.isArray((r as OpOutcome).refused)
      ? (r as OpOutcome).refused.map((why) => ((r as any).parcel ? `${(r as any).parcel}: ${why}` : why))
      : []
  );
}
