import "server-only";
// The ACTIVATION INVENTORY (F4 cutover B6: plan 2026-12-16 R2-5, Rev 3 D4-A).
//
// The barrier is the cutover pause itself: nothing executes until it ends,
// and every cron runs whatever its own selection finds the moment it does —
// `AUTO_APPROVE_ENABLED`, a deployment state or a settlement hold is NOT proof
// that any other executor is controlled. So before resume, EVERY executable
// population of EVERY cron (vercel.json) is read completely, by stable id,
// with its native authority, and every item must be named in the signed
// cutover record. Unexpected work is either named (it is meant to run on
// resume) or given its native disposition by its own verb (resolve-effect,
// resolve-hold, resolve-payment-refund, …) so it leaves its population —
// never fenced by a new flag or a borrowed hold.
//
// Each population is its cron's own selection, or a SUPERSET of it where the
// cron's selection carries a timing filter (a grace period, a send fence, an
// age): an item excluded only by time now would still run minutes after
// resume, so it is listed. Supersets only ever list more.
//
// The inventory runs after the last authorized writer (residual decisions,
// stock backfill, collection apply — work the cutover itself created is in
// these populations like any other) and again immediately before resume
// (lib/cutover/runbook.ts). Read-only: nothing here writes, sends or starts.
//
// Rev 4 (Santi 17 Dec, A6b = B): the gate also re-reads the OWNERSHIP
// postconditions a person decides after the last writer — a submission in a
// paid state with neither a bound payment nor `free` (postcondition j, the
// one definition in lib/parcels/cutover.ts). A residual approval creates such
// a submission; the runbook's `residual-payments` step binds it. And (A7
// remainder = B) a mapped historical notification neither bound to a parcel
// nor disposed as unbindable (postcondition l, drizzle/0037): an unbound one
// counts as resolved only through its `notification` disposition. Any row
// blocks resume, whatever the signed record says.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { approvalsAwaitingAdmission, outstandingOperations, settlementCandidates } from "@/lib/settlement/ledger";
import { openCancelCommands } from "@/lib/cancellation/recovery";
import { lifecycleCandidates, owedChangeWakes } from "@/lib/lifecycle/recovery";
import { registrationsToRefresh } from "@/lib/parcels/refresh";
import { correosParcelsToTrack } from "@/lib/parcels/correosTracking";
import { awaitingPayment } from "@/lib/submissionStates";
import { changeAwaitingPayment } from "@/lib/methodChange/states";
import { undecidedConflicts } from "@/lib/server/identityConflicts";
import { registrationsToObserve } from "@/lib/parcels/receipt";
import { collectionTargetCurrent } from "@/lib/collection/predicates";
import { POSTCONDITIONS } from "@/lib/parcels/cutover";
import { madridDate } from "@/lib/returnWindow";
import { activationMember } from "@/lib/pickup/proposalStates";
import { dispatchedOn, grantInForce, latestRunOnOrBefore, liveOrder, openReview, pendingItem, sendDigestKey } from "@/lib/pickup/selections";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** Rows a population is read with; reaching it makes the population INCOMPLETE (blocks). */
export const INVENTORY_LIMIT = 5000;

export type CronPath =
  | "/api/cron/amphora-sync"
  | "/api/cron/ops-alerts"
  | "/api/cron/receipt-shortfalls"
  | "/api/cron/settlement-recovery"
  | "/api/cron/lifecycle-recovery"
  | "/api/cron/auto-approve"
  | "/api/cron/tracking-sync"
  | "/api/cron/tracking-verify"
  | "/api/cron/pickup";

export type PopulationId =
  | "stale-proposals"
  | "pay-links"
  | "registrations-to-refresh"
  | "queued-communications"
  | "open-shortfalls"
  | "open-investigations"
  | "receipt-sweep-parcels"
  | "approvals-awaiting-admission"
  | "settlement-operations"
  | "payment-refunds"
  | "cancel-commands"
  | "lifecycle-effects"
  | "lifecycle-runs"
  | "change-wakes"
  | "stock-holds"
  | "collection-chases"
  | "identity-conflicts"
  | "settlement-candidates"
  | "correos-parcels"
  | "tracking-attempts"
  | "pickup-authorities"
  | "pickup-live-orders"
  | "pickup-reader-runs"
  | "pickup-reader-items"
  | "pickup-notice-proposals"
  | "pickup-dispatched-attempts"
  | "pickup-open-reviews";

/**
 * What every population of one inventory read shares: ONE Madrid business
 * date (plan 2026-12-23-f4-pickup-integration.md §3C), so a read that spans
 * midnight never mixes two days' selections.
 */
export type InventoryClock = { madridDate: string };

export type Population = {
  id: PopulationId;
  cron: CronPath;
  /** The native authority that acts on an item (file and function), and the verb that disposes of one. */
  authority: string;
  /** Stable ids of every item, at most `limit`. */
  read: (limit: number, clock: InventoryClock) => Promise<string[]>;
};

const ids = async (query: ReturnType<typeof sql>) => rowsOf(await readQuery(query)).map((r) => String(r.id));

/**
 * The reader runs still able to act or be acted on for Madrid date `today`
 * (plan 2026-12-23 §3C), each by its own selection:
 *   - today's run (even with zero items: coverage and the morning digest read it);
 *   - the run the reader is given today and before 09:00 (the latest run on or
 *     before today, and on or before the previous calendar day — readerWork's
 *     own `latestRunOnOrBefore`; the union is the superset across the hour);
 *   - any run bound to a reader with an item still pending: the observations
 *     route accepts a submission for it whatever the run's age.
 * Historical runs with nothing pending, and unbound runs no longer selectable,
 * are out: no executor can reach them.
 */
const pickupRuns = (today: string) => sql`
  SELECT r.id, r.madrid_date = ${today}::date AS current FROM reader_runs r
   WHERE r.madrid_date = ${today}::date
      OR r.madrid_date = ${latestRunOnOrBefore(sql`${today}::date`)}
      OR r.madrid_date = ${latestRunOnOrBefore(sql`(${today}::date - 1)`)}
      OR (r.reader_id IS NOT NULL AND EXISTS (SELECT 1 FROM reader_run_items i WHERE i.run_id = r.id AND ${pendingItem(sql`i`)}))`;

export const POPULATIONS: readonly Population[] = [
  {
    id: "stale-proposals",
    cron: "/api/cron/amphora-sync",
    authority: "lib/server/checkoutSettlement.ts settleStaleProposals (superset: every awaiting_payment submission; age only selects); registration-ops release-stale",
    read: (limit) => ids(sql`SELECT s.id FROM return_submissions s WHERE ${awaitingPayment(sql`s`)} ORDER BY s.created_at, s.id LIMIT ${limit}`),
  },
  {
    id: "pay-links",
    cron: "/api/cron/amphora-sync",
    authority: "lib/methodChange/payment.ts reconcilePayLinks (attach / apply / expire); scripts/resolve-method-change.ts",
    read: (limit) => ids(sql`SELECT mc.id FROM method_changes mc WHERE ${changeAwaitingPayment(sql`mc`)} ORDER BY mc.created_at, mc.id LIMIT ${limit}`),
  },
  {
    id: "registrations-to-refresh",
    cron: "/api/cron/amphora-sync",
    authority: "lib/parcels/refresh.ts refreshRegistrations → lib/lifecycle/dispatch.ts startParcelEffects",
    read: (limit) => registrationsToRefresh(limit),
  },
  {
    id: "queued-communications",
    cron: "/api/cron/ops-alerts",
    authority: "lib/server/opsAlertOutbox.ts dispatchOpsAlerts (every pending outbox row, evidence-health and identity-conflict alerts included)",
    read: (limit) => ids(sql`SELECT id FROM ops_alerts WHERE accepted_at IS NULL ORDER BY created_at, id LIMIT ${limit}`),
  },
  {
    id: "open-shortfalls",
    cron: "/api/cron/receipt-shortfalls",
    authority: "lib/server/receiptShortfallSweep.ts sweepReceiptShortfalls; registration-ops resolve-shortfall",
    read: (limit) => ids(sql`SELECT id FROM receipt_shortfalls WHERE resolved_at IS NULL ORDER BY id LIMIT ${limit}`),
  },
  {
    // R1-A12: an open investigation is a communication producer on its own —
    // the sweep advances its stages and queues its due alert, with or without
    // an outbox row today (superset: every open one, due or not).
    id: "open-investigations",
    cron: "/api/cron/receipt-shortfalls",
    authority: "lib/server/receiptShortfallSweep.ts advanceInvestigationStages → investigationAlert (superset: every open investigation, due or not); registration-ops resolve-investigation",
    read: (limit) => ids(sql`SELECT id FROM parcel_investigations WHERE resolved_at IS NULL ORDER BY id LIMIT ${limit}`),
  },
  {
    // R1-A12: the parcels the sweep observes — it opens investigations (and
    // their immediate alerts) and shortfalls from them: its own selection.
    id: "receipt-sweep-parcels",
    cron: "/api/cron/receipt-shortfalls",
    authority: "lib/server/receiptShortfallSweep.ts sweepReceiptShortfalls over lib/parcels/receipt.ts registrationsToObserve (opens investigations, shortfalls and their alerts)",
    read: async (limit) => (await registrationsToObserve([])).slice(0, limit),
  },
  {
    id: "approvals-awaiting-admission",
    cron: "/api/cron/settlement-recovery",
    authority: "lib/settlement/recovery.ts recoverSettlements → admit (an approval with NO operation yet: an inventory of operations cannot see it)",
    read: async () => (await approvalsAwaitingAdmission()).map((a) => a.submissionId),
  },
  {
    id: "settlement-operations",
    cron: "/api/cron/settlement-recovery",
    authority: "lib/settlement/recovery.ts recoverSettlements (claim, execute, finalize); scripts/resolve-operation.ts, resolve-hold.ts",
    read: async () => (await outstandingOperations()).map((o) => o.id),
  },
  {
    id: "payment-refunds",
    cron: "/api/cron/settlement-recovery",
    authority: "lib/payments/refundLedger.ts recoverPaymentRefunds (superset: undispatched and dispatched, fence or not) — independent of any settlement hold; scripts/resolve-payment-refund.ts",
    read: (limit) => ids(sql`SELECT payment_id AS id FROM payment_refunds WHERE state IN ('undispatched', 'dispatched') ORDER BY created_at, payment_id LIMIT ${limit}`),
  },
  {
    id: "cancel-commands",
    cron: "/api/cron/settlement-recovery",
    authority: "lib/cancellation/recovery.ts recoverCancelCommands; registration-ops resolve-cancel",
    read: async () => (await openCancelCommands()).map((c) => String(c.id)),
  },
  {
    id: "lifecycle-effects",
    cron: "/api/cron/lifecycle-recovery",
    authority: "lib/lifecycle/recovery.ts unplannedEffectsToRecover → the effect engine (superset: every undispatched or dispatched effect, grace or not, and every operator confirmation not applied — emails, approvals, reserves, releases, collection asks); scripts/resolve-effect.ts",
    read: (limit) =>
      ids(sql`
        SELECT e.id FROM shipment_effects e
         WHERE e.state IN ('undispatched', 'dispatched')
            OR (e.state = 'resolved' AND e.resolution = 'confirmed' AND e.applied_at IS NULL)
         ORDER BY e.created_at, e.id LIMIT ${limit}`),
  },
  {
    id: "lifecycle-runs",
    cron: "/api/cron/lifecycle-recovery",
    authority: "lib/lifecycle/recovery.ts lifecycleCandidates → Workflow start / wake",
    read: async (limit) => (await lifecycleCandidates(limit)).map((c) => c.submissionId),
  },
  {
    id: "change-wakes",
    cron: "/api/cron/lifecycle-recovery",
    authority: "lib/lifecycle/recovery.ts owedChangeWakes → Workflow resumeHook",
    read: async (limit) => (await owedChangeWakes(limit)).map((w) => w.changeId),
  },
  {
    id: "stock-holds",
    cron: "/api/cron/lifecycle-recovery",
    authority: "lib/stockHolds/observe.ts observeStockHolds (superset: every hold not released — ends, expiry, read-back, releases); scripts/resolve-stock-hold.ts",
    read: (limit) => ids(sql`SELECT id FROM amphora_stock_holds WHERE state <> 'released' ORDER BY created_at, id LIMIT ${limit}`),
  },
  {
    // R1-A12: a collection asked and not confirmed is chased by an alert
    // (superset: every asked request whose target is current and not yet
    // chased — the 3-day age only selects).
    id: "collection-chases",
    cron: "/api/cron/lifecycle-recovery",
    authority: "lib/collection/unconfirmed.ts alertUnconfirmedCollections (superset: age not applied); scripts/collection.ts confirm",
    read: (limit) =>
      ids(sql`
        SELECT c.id FROM collection_requests c
         WHERE c.state = 'asked' AND ${collectionTargetCurrent(sql`c`)}
           AND NOT EXISTS (SELECT 1 FROM ops_alerts a WHERE a.dedupe_key = 'collection-unconfirmed:' || c.registration_id::text)
         ORDER BY c.asked_at, c.id LIMIT ${limit}`),
  },
  {
    id: "identity-conflicts",
    cron: "/api/cron/lifecycle-recovery",
    authority: "an UNDECIDED conflict blocks its owner's release and status moves (lib/server/amphoraIdentity.ts); scripts/resolve-identity-conflict.ts",
    read: async (limit) => (await undecidedConflicts(limit)).map((c) => c.id),
  },
  {
    id: "settlement-candidates",
    cron: "/api/cron/auto-approve",
    authority: "lib/settlement/autoApprove.ts runAutoApprove (armed: observe, admit — settlement_admissions — execute); the pre-arm report decides each in manual-dry",
    read: async () => (await settlementCandidates()).map((c) => c.submissionId),
  },
  {
    id: "correos-parcels",
    cron: "/api/cron/tracking-sync",
    authority: "lib/parcels/correosTracking.ts recordCorreosMilestone → startParcelEffects",
    read: async () => (await correosParcelsToTrack()).map((p) => p.registrationId),
  },
  {
    id: "tracking-attempts",
    cron: "/api/cron/tracking-verify",
    authority: "lib/track17Check.ts runTrack17Check (register, check, confirm → approval dispatch and lifecycle wake)",
    read: (limit) =>
      ids(sql`SELECT t.id FROM tracking_attempts t WHERE t.auto_check AND t.state = 'submitted' ORDER BY t.submitted_at, t.id LIMIT ${limit}`),
  },
  // Pickup-point notices (drizzle/0016c; plan 2026-12-23-f4-pickup-integration.md
  // §5.5, sections 3B/3C): seven populations, each by its own stable id, each
  // the executor's own predicate (lib/pickup/selections.ts, proposalStates.ts).
  // Every read returns DISTINCT ids before its limit.
  {
    // P1. The go-live policy starts the whole cron (discovery, the daily run,
    // the digests); a standing approval creates versions `approved`. Tagged
    // ids keep them apart: a policy never stands for a grant, and a revoked
    // grant followed by a new one is a new item.
    id: "pickup-authorities",
    cron: "/api/cron/pickup",
    authority:
      "app/api/cron/pickup/route.ts (pickup_policy: discovery, ensureRun, coverage, digests — `policy:1`) and lib/server/pickupStore.ts insertProposal under the grant in force (`grant:<uuid>`); scripts/pickup-admin.ts policy, standing [--revoke]",
    read: (limit) =>
      ids(sql`
        SELECT id FROM (
          SELECT 'policy:' || p.id::text AS id FROM pickup_policy p
          UNION
          SELECT 'grant:' || sa.id::text FROM pickup_standing_approvals sa WHERE ${grantInForce(sql`sa`)}
        ) a ORDER BY id LIMIT ${limit}`),
  },
  {
    // P2. Every order the cron still works on, by Amphora order id: the by-id
    // reread, run assignment, aged reviews, the manual-carrier and incidence
    // lists, and the superset of proposal candidates — BOTH purposes (a first
    // notice and a future reminder) for every live order, with or without a
    // version yet. Signing an order does not sign an existing version: P5
    // lists those by their own id.
    id: "pickup-live-orders",
    cron: "/api/cron/pickup",
    authority:
      "lib/server/pickupStore.ts liveOrderIds → refreshOrders; ensureRun; proposalCandidates → insertProposal (first and reminder); openAgedReviews; readDigest (manual carriers, incidences); a review closes or reopens it (scripts/pickup-admin.ts review)",
    read: (limit) => ids(sql`SELECT o.amphora_order_id AS id FROM outbound_orders o WHERE ${liveOrder(sql`o`)} ORDER BY o.amphora_order_id LIMIT ${limit}`),
  },
  {
    // P3. Runs that can still be started, assigned, covered, reported or
    // receive an assigned submission (pickupRuns above). A run is never hidden
    // inside its items: it may have none.
    id: "pickup-reader-runs",
    cron: "/api/cron/pickup",
    authority:
      "lib/server/pickupStore.ts ensureRun, runCoverage, readDigest (today's run); lib/server/pickupReaderStore.ts readerWork (today or the catch-up run), recordGlsObservation / recordReadFailure (a bound run's pending items)",
    read: (limit, clock) => ids(sql`SELECT DISTINCT r.id FROM (${pickupRuns(clock.madridDate)}) r ORDER BY r.id LIMIT ${limit}`),
  },
  {
    // P4. Items, by `<run uuid>:<amphora order id>` (lossless: a uuid is 36
    // characters with no `:`, so the first `:` splits it). Every item of
    // today's run (coverage counts each outcome; the digest lists failures),
    // and the pending items of every other run in P3 (assignable to the
    // reader, or already assigned and submittable). Answered items of older
    // runs have no remaining role.
    id: "pickup-reader-items",
    cron: "/api/cron/pickup",
    authority:
      "lib/server/pickupReaderStore.ts readerWork (pending items), recordGlsObservation (parcel_state, reviews, stage), recordReadFailure; lib/server/pickupStore.ts runCoverage, readDigest (today's outcomes)",
    read: (limit, clock) =>
      ids(sql`
        SELECT DISTINCT i.run_id::text || ':' || i.amphora_order_id AS id
          FROM reader_run_items i JOIN (${pickupRuns(clock.madridDate)}) r ON r.id = i.run_id
         WHERE r.current OR ${pendingItem(sql`i`)}
         ORDER BY id LIMIT ${limit}`),
  },
  {
    // P5. Every version that can still be approved, claimed, dispatched or
    // settled as abandoned, and both digests' unsent lists — `proposed`
    // included (it is reported, and a person may approve it). Independent of
    // PICKUP_EMAILS_ENABLED: a kill switch is not a disposition.
    id: "pickup-notice-proposals",
    cron: "/api/cron/pickup",
    authority:
      "lib/server/pickupNotices.ts dispatchDue → claimProposal, dispatchProposal, recordOutcome; lib/server/pickupStore.ts settleAbandonedDispatches, readDigest, readSendDigest; scripts/pickup-admin.ts approve; superseded natively — by discovery and the by-id reread (lib/server/pickupStore.ts recordDiscovered / refreshOrders → factStatements: a changed tracking link, and supersedeUnlessOpen when the order leaves `open`, including to review on a second Amphora carrier number), by the Mac reader (lib/server/pickupReaderStore.ts recordGlsObservation: evidence moved, or the order left `open`) and at dispatch (supersedeClaimed)",
    read: (limit) => ids(sql`SELECT p.id FROM pickup_proposals p WHERE ${activationMember(sql`p`)} ORDER BY p.id LIMIT ${limit}`),
  },
  {
    // P6. Dispatched attempts, by attempt id: every one with no outcome yet,
    // at any age (abandoned-dispatch settlement), and every one dispatched on
    // today's Madrid date while the evening digest's marker is not queued —
    // whatever its outcome (an accepted attempt's proposal has left P5).
    id: "pickup-dispatched-attempts",
    cron: "/api/cron/pickup",
    authority:
      "lib/server/pickupStore.ts settleAbandonedDispatches (no outcome recorded), readSendDigest → the evening digest `pickup-sent:<Madrid date>` (app/api/cron/pickup/route.ts)",
    read: (limit, clock) =>
      ids(sql`
        SELECT DISTINCT a.id FROM pickup_attempts a
         WHERE (a.dispatched_at IS NOT NULL AND a.outcome IS NULL)
            OR (${dispatchedOn(sql`a`, clock.madridDate)}
                AND NOT EXISTS (SELECT 1 FROM ops_alerts m WHERE m.dedupe_key = ${sendDigestKey(clock.madridDate)}))
         ORDER BY a.id LIMIT ${limit}`),
  },
  {
    // P7. Every unresolved review, whatever its order's stage or age: the
    // morning digest lists it, and its resolution closes or reopens the order.
    id: "pickup-open-reviews",
    cron: "/api/cron/pickup",
    authority: "lib/server/pickupStore.ts readDigest (open reviews); scripts/pickup-admin.ts review → resolveReview (collected, returned, customer_told, no_action, reopen)",
    read: (limit) => ids(sql`SELECT r.id FROM parcel_reviews r WHERE ${openReview(sql`r`)} ORDER BY r.id LIMIT ${limit}`),
  },
];

/**
 * Every durable writer of executable work in this tree, and the
 * population(s) that list what it creates. A writer added without a
 * population fails tests/activationInventory.test.ts.
 */
export const WRITERS: ReadonlyArray<{ table: string; writers: string; listedBy: readonly PopulationId[] }> = [
  { table: "return_submissions (awaiting_payment)", writers: "portal submit; method change", listedBy: ["stale-proposals"] },
  { table: "method_changes", writers: "gateway change route", listedBy: ["pay-links", "change-wakes"] },
  { table: "settlement_approvals", writers: "dashboard approve, reconcile-legacy residual approvals (cutover)", listedBy: ["approvals-awaiting-admission"] },
  { table: "settlement_admissions (drizzle/0031, B3)", writers: "admission commit (auto-approve, settlement-recovery, dashboard)", listedBy: ["settlement-operations", "settlement-candidates"] },
  { table: "settlement_operations", writers: "admission commit", listedBy: ["settlement-operations"] },
  { table: "payment_refunds", writers: "customer cancel, registration cancel, method change", listedBy: ["payment-refunds"] },
  { table: "registration_commands", writers: "registration-ops cancel, customer cancel", listedBy: ["cancel-commands"] },
  { table: "shipment_effects", writers: "lifecycle intent, refresh, tracking, collection apply (cutover), stock-hold start/release, notification binding", listedBy: ["lifecycle-effects"] },
  { table: "lifecycle_wakes", writers: "method change, tracking confirm", listedBy: ["lifecycle-runs", "change-wakes"] },
  { table: "amphora_stock_holds", writers: "acceptance, legacy record, backfill-stock-holds (cutover)", listedBy: ["stock-holds", "lifecycle-effects"] },
  { table: "provider_identity_conflicts (drizzle/0032, B4)", writers: "amphora create/reserve/release confirmations, stock-hold observe and attach", listedBy: ["identity-conflicts"] },
  { table: "ops_alerts", writers: "every alert, evidence-health alerts (B5), identity-conflict alerts (B4), the pickup cron's alerts and digests", listedBy: ["queued-communications"] },
  { table: "receipt_shortfalls", writers: "receipt sweep", listedBy: ["open-shortfalls"] },
  { table: "parcel_investigations", writers: "refresh (D1/D6 causes), receipt sweep, auto-approve holds", listedBy: ["open-investigations"] },
  { table: "collection_requests", writers: "collection apply (cutover), method change", listedBy: ["lifecycle-effects", "collection-chases"] },
  { table: "tracking_attempts", writers: "portal SELF tracking, legacy SELF attempts (cutover)", listedBy: ["tracking-attempts"] },
  { table: "parcel_registrations", writers: "lifecycle intent, legacy import (cutover)", listedBy: ["registrations-to-refresh", "correos-parcels", "receipt-sweep-parcels"] },
  // Pickup (drizzle/0016c; plan 2026-12-23 §5.5). reader_nonces is replay
  // protection for the reader's signed requests: no executor acts on a nonce.
  { table: "pickup_policy", writers: "scripts/pickup-admin.ts policy (pickupStore setPolicy)", listedBy: ["pickup-authorities"] },
  { table: "pickup_standing_approvals", writers: "scripts/pickup-admin.ts standing [--revoke] (pickupStore grantStandingApproval, revokeStandingApproval)", listedBy: ["pickup-authorities"] },
  { table: "outbound_orders", writers: "pickup cron recordDiscovered, refreshOrders; Mac reader recordGlsObservation (review, closed); pickup-admin review (resolveReview)", listedBy: ["pickup-live-orders", "pickup-notice-proposals", "pickup-open-reviews"] },
  { table: "outbound_carrier_refs", writers: "pickup cron recordDiscovered, refreshOrders; Mac reader recordGlsObservation (GLS expedition) — a second reference moves an open order to review and supersedes its live version", listedBy: ["pickup-live-orders", "pickup-notice-proposals", "pickup-open-reviews"] },
  { table: "reader_runs", writers: "pickup cron ensureRun; Mac reader readerWork (start, bind)", listedBy: ["pickup-reader-runs", "pickup-reader-items"] },
  { table: "reader_run_items", writers: "pickup cron ensureRun; Mac reader recordGlsObservation, recordReadFailure", listedBy: ["pickup-reader-runs", "pickup-reader-items"] },
  { table: "parcel_observations", writers: "Mac reader recordGlsObservation", listedBy: ["pickup-live-orders", "pickup-reader-items", "pickup-notice-proposals", "pickup-open-reviews"] },
  { table: "parcel_state", writers: "Mac reader recordGlsObservation", listedBy: ["pickup-live-orders", "pickup-reader-items", "pickup-notice-proposals", "pickup-open-reviews"] },
  { table: "pickup_entitlements", writers: "pickup cron proposeDue (insertProposal), recordOutcome, settleAbandonedDispatches", listedBy: ["pickup-live-orders", "pickup-notice-proposals"] },
  { table: "pickup_proposals", writers: "pickup cron proposeDue (insertProposal), dispatchDue (claimProposal, dispatchProposal, supersedeClaimed, recordOutcome), settleAbandonedDispatches; supersession by discovery and the by-id reread (recordDiscovered / refreshOrders → factStatements: link change, supersedeUnlessOpen) and by the Mac reader (recordGlsObservation); pickup-admin approve", listedBy: ["pickup-notice-proposals"] },
  { table: "pickup_attempts", writers: "pickup cron claimProposal, dispatchProposal, recordOutcome, settleAbandonedDispatches", listedBy: ["pickup-notice-proposals", "pickup-dispatched-attempts"] },
  { table: "parcel_reviews", writers: "pickup cron openAgedReviews, openNoRecipientReview, recordOutcome (refused, uncertain), settleAbandonedDispatches, recordDiscovered / refreshOrders; Mac reader recordGlsObservation; pickup-admin review (resolveReview: closes or reopens the order)", listedBy: ["pickup-open-reviews", "pickup-live-orders"] },
];

/**
 * R1-A12: every module that queues an operational communication, and what
 * starts it — the populations whose items it alerts about (a cron's work,
 * so the inventory lists it), or an inbound request (a webhook, the portal,
 * an operator's command: nothing runs it on resume by itself). A module that
 * queues alerts and is not here fails tests/activationInventory.test.ts.
 */
export const ALERT_PRODUCERS: Readonly<Record<string, readonly PopulationId[] | "request">> = {
  "app/api/client-error/route.ts": "request",
  "app/api/cron/amphora-sync/route.ts": ["registrations-to-refresh", "stale-proposals", "pay-links"],
  // Plan 2026-12-23 §5.6: the union of what each of its communications is
  // about — step failures (the step's own population), discovery unreadable
  // and the missing daily run (P1), reread unreadable or missing ids (P2),
  // incomplete coverage (P3, P4), the morning digest (P2, P3, P4, P5, P7), the
  // evening digest (P5, P6; P1 for a day with nothing dispatched), budget
  // exhaustion (proposals: P2; dispatch: P5). Pending delivery of any of them
  // is queued-communications, as for every producer.
  "app/api/cron/pickup/route.ts": [
    "pickup-authorities",
    "pickup-live-orders",
    "pickup-reader-runs",
    "pickup-reader-items",
    "pickup-notice-proposals",
    "pickup-dispatched-attempts",
    "pickup-open-reviews",
  ],
  "app/api/cron/receipt-shortfalls/route.ts": ["receipt-sweep-parcels", "open-shortfalls", "open-investigations"],
  "app/api/webhooks/amphora/route.ts": "request",
  "app/api/webhooks/stripe/route.ts": "request",
  "lib/cancellation/commands.ts": ["cancel-commands"],
  "lib/cancellation/customer.ts": "request",
  "lib/collection/unconfirmed.ts": ["collection-chases"],
  "lib/gateway/fence.ts": "request",
  "lib/lifecycle/effects.ts": ["lifecycle-effects"],
  "lib/lifecycle/providers/correosLabel.ts": ["lifecycle-effects"],
  "lib/lifecycle/recovery.ts": ["lifecycle-runs", "lifecycle-effects"],
  "lib/lifecycle/steps.ts": ["lifecycle-runs"],
  "lib/methodChange/payment.ts": ["pay-links"],
  "lib/parcels/refresh.ts": ["registrations-to-refresh"],
  "lib/payments/refundLedger.ts": ["payment-refunds"],
  "lib/selfTracking.ts": "request",
  "lib/server/actions.ts": "request",
  "lib/server/checkoutSettlement.ts": ["stale-proposals"],
  "lib/server/handlers/customer/submitReturn.ts": "request",
  "lib/server/opsAlert.ts": "request",
  "lib/server/opsAlertOutbox.ts": ["queued-communications"],
  "lib/server/receiptShortfallSweep.ts": ["receipt-sweep-parcels", "open-shortfalls", "open-investigations"],
  // The residual acceptance's no-SKU alert: an operator's approval command (reconcile-legacy --approve-file).
  "lib/settlement/legacy.ts": "request",
  "lib/settlement/autoApproveCapabilities.ts": ["settlement-candidates"],
  "lib/settlement/recovery.ts": ["settlement-operations", "approvals-awaiting-admission"],
  "lib/stockHolds/backfill.ts": "request",
  "lib/stockHolds/blocked.ts": ["settlement-operations", "stock-holds"],
  "lib/stockHolds/observe.ts": ["stock-holds"],
  "lib/track17Check.ts": ["tracking-attempts"],
};

export type PopulationRead = { id: PopulationId; cron: CronPath; authority: string; items: string[]; complete: boolean };

/**
 * Rev 4: the cutover postconditions of OWNERSHIP a person decides (who paid
 * for a submission; which parcel a past notification was about, or that none
 * can be), re-read by the gate. Each is the postcondition's own
 * query (lib/parcels/cutover.ts POSTCONDITIONS), never a second definition.
 */
export const OWNERSHIP_POSTCONDITIONS = ["j", "l"] as const satisfies ReadonlyArray<keyof typeof POSTCONDITIONS>;
export type OwnershipGap = { postcondition: (typeof OWNERSHIP_POSTCONDITIONS)[number]; problem: string; id: string };

export type Inventory = { takenAt: string; madridDate: string; populations: PopulationRead[]; ownershipGaps: OwnershipGap[] };

/** Read every population and every ownership postcondition (read-only). A read that reaches `limit` is INCOMPLETE. */
export async function takeInventory(limit = INVENTORY_LIMIT, populations: readonly Population[] = POPULATIONS, now = new Date()): Promise<Inventory> {
  const clock: InventoryClock = { madridDate: madridDate(now) };
  const out: PopulationRead[] = [];
  for (const p of populations) {
    const items = Array.from(new Set(await p.read(limit, clock)));
    out.push({ id: p.id, cron: p.cron, authority: p.authority, items, complete: items.length < limit });
  }
  const ownershipGaps: OwnershipGap[] = [];
  for (const key of OWNERSHIP_POSTCONDITIONS) {
    for (const r of rowsOf(await readQuery(POSTCONDITIONS[key].query()))) {
      ownershipGaps.push({ postcondition: key, problem: String(r.problem), id: String(r.id) });
    }
  }
  return { takenAt: now.toISOString(), madridDate: clock.madridDate, populations: out, ownershipGaps };
}

/**
 * The signed cutover record: every item meant to run on resume, by
 * population and stable id, with why. Written from a draft (`draftRecord`),
 * reviewed and signed by a person.
 */
export type CutoverRecord = {
  signedBy: string;
  evidence: string;
  expected: Partial<Record<PopulationId, { why: string; ids: string[] }>>;
};

export function draftRecord(inv: Inventory): CutoverRecord {
  const expected: CutoverRecord["expected"] = {};
  for (const p of inv.populations) if (p.items.length) expected[p.id] = { why: "", ids: [...p.items] };
  return { signedBy: "", evidence: "", expected };
}

const blank = (v: unknown) => typeof v !== "string" || !/\S/.test(v);

/** A signed record, or every reason it is not one. */
export function parseCutoverRecord(raw: unknown): { ok: true; record: CutoverRecord } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const r = raw as CutoverRecord;
  if (!r || typeof r !== "object") return { ok: false, problems: ["not an object"] };
  if (blank(r.signedBy)) problems.push("signedBy: who signs the record");
  if (blank(r.evidence)) problems.push("evidence: what was reviewed");
  const known = new Set<string>(POPULATIONS.map((p) => p.id));
  for (const [pop, entry] of Object.entries(r.expected ?? {})) {
    if (!known.has(pop)) problems.push(`unknown population ${pop}`);
    if (!entry || blank(entry.why)) problems.push(`${pop}: why these run on resume`);
    if (!entry || !Array.isArray(entry.ids) || entry.ids.some((id) => blank(id))) problems.push(`${pop}: ids must be a list of ids`);
  }
  return problems.length ? { ok: false, problems } : { ok: true, record: r };
}

export type ActivationVerdict = {
  pass: boolean;
  /** Populations not read completely: resume is blocked until they are. */
  incomplete: PopulationId[];
  /** Executable items the record does not name: each needs its native disposition, or a signed entry. */
  unexpected: Array<{ population: PopulationId; id: string; authority: string }>;
  /** Named items no longer in their population (disposed or finished): listed, never blocking. */
  gone: Array<{ population: PopulationId; id: string }>;
  /** Rev 4: ownership a person has not decided yet (postconditions j, l): blocks, whatever the record names. */
  ownershipGaps: OwnershipGap[];
};

/** D4-A: the inventory against the signed record. Pure. */
export function judgeActivation(inv: Inventory, record: CutoverRecord): ActivationVerdict {
  const incomplete = inv.populations.filter((p) => !p.complete).map((p) => p.id);
  const unexpected: ActivationVerdict["unexpected"] = [];
  const gone: ActivationVerdict["gone"] = [];
  for (const p of inv.populations) {
    const named = new Set(record.expected[p.id]?.ids ?? []);
    for (const id of p.items) if (!named.has(id)) unexpected.push({ population: p.id, id, authority: p.authority });
    const present = new Set(p.items);
    for (const id of named) if (!present.has(id)) gone.push({ population: p.id, id });
  }
  const ownershipGaps = inv.ownershipGaps;
  return { pass: incomplete.length === 0 && unexpected.length === 0 && ownershipGaps.length === 0, incomplete, unexpected, gone, ownershipGaps };
}

/** Presentation only. */
export function renderActivation(inv: Inventory, verdict: ActivationVerdict | null): string {
  const lines = [`F4 ACTIVATION INVENTORY ${inv.takenAt} (Madrid ${inv.madridDate})${verdict ? `: ${verdict.pass ? "PASS" : "BLOCKED"}` : ""}`, ""];
  for (const p of inv.populations) {
    lines.push(`${p.complete ? "    " : "INCOMPLETE "}${p.cron} ${p.id}: ${p.items.length}`);
    lines.push(`      ${p.authority}`);
  }
  if (verdict) {
    if (verdict.incomplete.length) lines.push("", `Incomplete (blocks): ${verdict.incomplete.join(", ")}`);
    lines.push("", `Unexpected executable items (block resume): ${verdict.unexpected.length}`);
    for (const u of verdict.unexpected) lines.push(`  ${u.population} ${u.id}`);
    lines.push("", `Undecided ownership (blocks resume): ${verdict.ownershipGaps.length}`);
    for (const g of verdict.ownershipGaps) lines.push(`  (${g.postcondition}) ${g.problem}: ${g.id}`);
    lines.push("", `Named but gone (listed only): ${verdict.gone.length}`);
    for (const g of verdict.gone) lines.push(`  ${g.population} ${g.id}`);
  }
  return lines.join("\n");
}
