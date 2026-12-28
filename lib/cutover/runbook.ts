// THE F4 cutover runbook, as data (F4 cutover B6: plan 2026-12-16 R2-1,
// R2-5, R2-11, R2-13; Rev 3 D1-A, D4-A, D5-A, D10-A).
//
// D1-A: one complete dependency graph. Every step names the migrations whose
// schema it reads or writes (`needs`) and, where a later migration depends on
// what the step completes, the migration it must precede (`before`).
// `runbookProblems` checks the graph against itself and against drizzle/ on
// disk (tests/cutoverRunbook.test.ts); tests/cutoverRegistrations.test.ts
// RUNS it on PGlite (its "D1-A: the cutover sequence") — every migration file
// at its place, the command steps' code at their boundaries — and
// tests/strayCancelMigration.test.ts runs main → 0016a → stray gate → 0017+.
//
// Historical import is separated from live acceptance (lib/cutover/
// writerSchema.ts): the registration import writes only drizzle/0018 schema;
// payment ownership is bound after 0023; historical stock initialization has
// ONE owner after 0029 (the backfill), whose own plan must be empty before
// activation; residual decisions (admissions, holds) run on the final schema,
// and the payments of the submissions they create are bound right after them
// (`residual-payments`, Rev 4 A6b = B).
//
// D4-A / D5-A: nothing executes until activation. Collection apply plans
// durable work and starts nothing; the activation inventory is taken after the
// last authorized writer and again immediately before resume, and any
// executable item not named in the signed cutover record blocks resume.
//
// Pure data and a pure check. scripts/f4-cutover-runbook.ts prints it.

/** A migration file, by its name in drizzle/. */
export type MigrationFile = string;

/** Which code a step runs: main pinned at the cutover sha, or the F4 build that ships. */
export type Sha = "main@cutover" | "f4@cutover" | "none";

export type RunbookStep =
  | { kind: "migration"; file: MigrationFile; checks: string; aborts: string }
  | {
      kind: "step";
      id: string;
      sha: Sha;
      runs: string;
      /** Migrations whose schema this step reads or writes: each must be applied before it. */
      needs: readonly MigrationFile[];
      /** A migration that depends on what this step completes: it must come after the step. */
      before?: MigrationFile;
      /**
       * Codex r2 B8: the migrations applied BEFORE this runbook (main's, below
       * 0017) that this step proves against the database. A file name on disk
       * proves nothing; a later step may need one only once a step proved it.
       */
      proves?: readonly MigrationFile[];
      checks: string;
      aborts: string;
    };

const M = {
  m0016a: "0016a_submission_cancel_audit.sql",
  m0016b: "0016b_legacy_terms_approvals.sql",
  // Main's pickup-point notices (plan 2026-12-23-f4-pickup-integration.md
  // appendix D): a main-schema prerequisite, proven by verify-0016b, never
  // applied by this runbook (the F4 sequence starts at 0017).
  m0016c: "0016c_outbound_pickup.sql",
  m0017: "0017_return_lifecycle.sql",
  m0018: "0018_parcel_registrations.sql",
  m0019: "0019_parcel_registrations_validate.sql",
  m0020: "0020_customer_paths_and_observation.sql",
  m0021: "0021_track17_auto_check.sql",
  m0022: "0022_self_woken_attempt.sql",
  m0023: "0023_submission_payments.sql",
  m0024: "0024_payment_refunds.sql",
  m0025: "0025_method_changes.sql",
  m0026: "0026_cancel_commands_and_collection.sql",
  m0027: "0027_collection_requests.sql",
  m0028: "0028_gateway_key_fences.sql",
  m0029: "0029_amphora_stock_holds.sql",
  m0030: "0030_email_language_and_command_payload.sql",
  m0031: "0031_settlement_admissions.sql",
  m0032: "0032_provider_identity.sql",
  m0033: "0033_identity_conflict_resolution.sql",
  m0034: "0034_receipt_count_authority.sql",
  m0035: "0035_admission_run_slots.sql",
  m0036: "0036_recovery_rotation.sql",
  m0037: "0037_notification_dispositions.sql",
} as const;

/** Every migration from 0017 on is applied in the pause (psql --single-transaction, ON_ERROR_STOP). */
const migration = (file: MigrationFile, checks = "exit 0, then its own information_schema check", aborts = "any error: the file rolled back; stop and decide"): RunbookStep => ({
  kind: "migration",
  file,
  checks,
  aborts,
});

const TSX = "npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json";

/**
 * S3 = A (plan 2026-12-24 Addendum A4): the reviewed list of returns declined
 * on 19 Dec — input DATA, pinned by the sha256 of its bytes (the CLI refuses a
 * file that differs). A new reviewed list is a new file and a new digest here.
 */
export const DECLINED_LIST = {
  file: "docs/superpowers/plans/2026-12-19-declined17.tsv",
  sha256: "7a61b7e9439fb78a53dd836121547effddde304951a964ebd43d9d7621f26258",
} as const;

export const CUTOVER_RUNBOOK: readonly RunbookStep[] = [
  {
    kind: "step",
    id: "pause",
    sha: "none",
    runs: "PAUSE the Vercel project (the write barrier). Note who paused it and when (UTC).",
    needs: [],
    checks: "drain: the maximum function duration has passed since the pause; per the Vercel logs the crons are idle (the pickup cron included); the Stripe webhook is held by Stripe; the Amphora webhook is unregistered; the pickup Mac reader is stopped on the Mac (its signed /api/pickup requests are refused while paused, and none is in flight); no script runs (scripts/pickup-admin.ts included: no policy, standing-approval, approve or review verb in progress); no preview points at prod; F-R4-3 Shopify freeze: no person, agent (the shameless-agent session included) or automation acts in the Shopify admin or the Admin API (no return, refund, order edit, cancellation or gift card) until resume, each one's acknowledgment and the freeze's UTC start recorded in the cutover record, nothing of theirs in flight; this applies to rehearsals too",
    aborts: "any writer still active; a Shopify change made during the freeze is drift: it stops the cutover at evidence-drift, where Santi decides it by hand (R5-D2 = A) — captures are write-once, so a fresh capture means restarting from a fresh pause",
  },
  {
    kind: "step",
    id: "verify-0016a",
    sha: "none",
    runs: "SELECT column_name FROM information_schema.columns WHERE table_name = 'return_submissions' AND column_name IN ('cancelled_by', 'cancel_evidence')",
    needs: [],
    proves: [M.m0016a],
    checks: "2 rows (0016a applied by #58's runbook: documented, verified here)",
    aborts: "fewer than 2 rows: apply drizzle/0016a first",
  },
  {
    // F4 merge R6-8 / Rev 7.1 change 1 / Codex r2 B8: main's 0016b is in
    // production (verified here, not assumed from its file name), and F4's
    // 0018 — edited in place by Rev 7 — has never been applied to the target.
    // Plan 2026-12-23 §5.4: main's 0016c (pickup) is proven by the same
    // preflight, from the catalog — the merged baseline F4 starts from.
    kind: "step",
    id: "verify-0016b",
    sha: "f4@cutover",
    runs: `${TSX} scripts/f4-verify-preflight.ts --json <preflight.json> (read-only SQL: lib/cutover/preflight.ts)`,
    needs: [M.m0016a],
    proves: [M.m0016b, M.m0016c],
    before: M.m0017,
    checks: "exit 0: drizzle/0016c's pickup schema exactly (its thirteen tables: columns, validated constraints and FKs, keys, the one-live-proposal, one-standing-approval and one-open-review partial indexes; lib/cutover/preflight.ts SCHEMA_0016C); drizzle/0016b's schema exactly (lib/cutover/preflight.ts) and its backfill (a line carries its returned value, or returned − pay under an approval); NO legacy_terms_approvals row (Rev 7.1 Q5 = A: W4 frozen, its writer retired); no submission holds a submit command without its request (0030's CHECK); parcel_dispositions, line_dispositions, residual_census, residual_census_runs and carrier_observations do not exist (0018 never applied to this database)",
    aborts: "exit ≠ 0: apply 0016b / 0016c first (a pickup table missing or altered: stop and decide) / a W4 approval or a command without its request exists (Santi decides) / 0018 was applied (its edited-in-place form cannot run: stop)",
  },
  {
    kind: "step",
    id: "stray-command",
    sha: "main@cutover",
    runs: `${TSX} scripts/cancel-stray-submission.ts --list; per order to cancel: --order <id> --by --evidence (dry), then the same with --barrier "<pause evidence>" --write; keep every output`,
    needs: [M.m0016a, M.m0016b],
    before: M.m0017,
    checks: "main's own runbook steps 3–6: dry run, write, re-run prints already-cancelled, --list relisted",
    aborts: "a refusal on an order meant to be cancelled: decide it by hand, record its disposition",
  },
  {
    kind: "step",
    id: "stray-gate",
    sha: "f4@cutover",
    runs: `${TSX} scripts/f4-stray-gate.ts --dispositions <stray dispositions.json>`,
    needs: [M.m0016a],
    before: M.m0017,
    checks: "D10-A: main's COMPLETE census (every accepted submission lacking complete return identity, every lane) has zero rows or a named disposition for each; every operator-cancelled submission keeps both audit columns and its stray-cancelled alert; 0017's one-holder and (order_id, line_item) duplicate checks are empty",
    aborts: "exit ≠ 0",
  },
  migration(M.m0017),
  migration(M.m0018),
  {
    kind: "step",
    id: "import-evidence",
    sha: "f4@cutover",
    runs: `${TSX} scripts/cutover-registrations.ts --phase import --json <import-dry.json> (dry), then --write --json <import.json>`,
    needs: [M.m0017, M.m0018],
    before: M.m0019,
    checks: "Rev 5: exit 0 — every census order (RETURN_STATE) CAPTURED: its Shopify returns, Amphora records (batched, owned by order_id) and labels read completely, stored with its snapshot and notification history in ONE transaction per order",
    aborts: "a listing failure (typed, e.g. http 429: nothing stored, re-run), or an order whose capture failed (fix its cause, re-run: captured orders are not rewritten)",
  },
  {
    // S3 = A / F-R4-5 (plan 2026-12-24 Addendum A4): the returns a reviewed
    // decision DECLINED, as explicit input data pinned by its digest
    // (DECLINED_LIST), each read live by Return GID and reconciled with the
    // census and capture. Read-only; the JSON report is the evidence.
    kind: "step",
    id: "declined-returns",
    sha: "f4@cutover",
    runs: `${TSX} scripts/cutover-registrations.ts --phase declined --list ${DECLINED_LIST.file} --sha256 ${DECLINED_LIST.sha256} --json <declined.json>`,
    needs: [M.m0018],
    before: M.m0019,
    checks: "exit 0: the list's bytes are the pinned digest and parse whole; every listed return read live by id is DECLINED on its listed order; outside the census and captured nowhere, or captured under its order as DECLINED (disposed, if at all, declined-request); no capture marker without it",
    aborts: "exit 1 — a listed return not DECLINED live (unreadable, not-found, other-return, other-order, not-declined) or contradicting the capture: Santi decides it by hand before decide",
  },
  {
    // F-R4-1 (plan 2026-12-24 M1): what each carrier says about each captured
    // parcel, stored with stable ids; a physical disposition cites one.
    kind: "step",
    id: "carrier-evidence",
    sha: "f4@cutover",
    runs: `${TSX} scripts/cutover-registrations.ts --phase carriers --json <carriers-dry.json> (dry: reads Correos, stores nothing), then --write --json <carriers.json>; a person observes each parcel a physical disposition needs (interpreting a matched Correos read by its id, or independently from the carrier's own record, with where it was captured) and stores them with --phase carriers --observations <observations.json> --write`,
    needs: [M.m0018],
    before: M.m0019,
    checks: "exit 0: every Correos read answered (stored as read, outcome unknown, its number check kept) and every observation stored or already stored; the list of subjects with no affirmative observation is what never-shipped / closed-return-parcel cannot yet be decided on",
    aborts: "a read failed (nothing stored for it: re-run) or an observation refused (fix the file: a refused file stores nothing)",
  },
  {
    // Rev 7 B4 (R6-6): the residual census, early — one immutable run with its
    // operator, published only on exact two-way coverage of the residual
    // population. The decide sheet is printed on it and every parcel decision
    // keeps its snapshot (lib/parcels/legacyParcel.ts recordParcelDecision).
    kind: "step",
    id: "residual-census",
    sha: "f4@cutover",
    runs: `${TSX} scripts/reconcile-legacy.ts --population residual-census --out <residual-census.csv> --by <name> --write`,
    needs: [M.m0017, M.m0018],
    before: M.m0019,
    checks: "exit 0 and \"residual census run <id> published\": one full run recorded by <name>, covering the residual population exactly (lib/parcels/cutover.ts publishResidualCensus)",
    aborts: "exit 1 (census-coverage:<missing>|<extra> — the population moved while it ran: re-run; the unpublished run is kept, never used)",
  },
  {
    kind: "step",
    id: "decide",
    sha: "f4@cutover",
    runs: `${TSX} scripts/registration-ops.ts sheet --stage decide --out <sheet.csv> (refused without a published census run; every line names it in census_run_id, and each undecided parcel carries the decision_id it will be recorded under; row lines are facts: edit nothing on them); a person edits it, seeing what each decision leaves to do: a disposed return's rows with residual admits:… can only get a row disposition later (no-payment-decided, or paid-outside / not-a-return as the facts are; an approval needs a parcel), its open rows need a line disposition (postcondition a), its mapped notification an unbindable disposition (postcondition l); F-R4-2: an order of several subjects carries no grouping suggestion, and F-R5-3: neither does one whose single parcel decide would refuse (its subject lines show why in suggestion_refused; method left empty) — the person places EVERY subject of an order exactly once (one decision_id on every line of a parcel), and every subject left out of the order's parcels is disposed FIRST (registration-ops.ts dispose --decision <file> --write: dispositions are fixed placements); then registration-ops.ts decide --file <sheet.csv> --by <name> (dry), then --write: each order decided whole or not at all`,
    needs: [M.m0018],
    before: M.m0019,
    checks: "every order decided whole on the published census run (its rows' classification kept as each decision's snapshot) — every captured subject placed exactly once, each parcel's method and carrier numbers agreeing, no carrier number claimed twice — or refused with its reason (order-omitted for a captured order the sheet leaves out); nothing registered yet",
    aborts: "a refused order: fix the sheet (or dispose what it leaves out) and decide again; census-run-not-published (the census was re-published): print the sheet again and decide again",
  },
  {
    kind: "step",
    id: "import-record",
    sha: "f4@cutover",
    runs: `${TSX} scripts/cutover-registrations.ts --phase record --write --json <record.json>; registration-ops link / dispose / awaiting-registration / bind-shortfall per remaining row; repeat until exit 0`,
    needs: [M.m0017, M.m0018],
    before: M.m0019,
    checks: "Rev 5: no census re-discovery (refuses while any census order is not captured); every pending decision recorded through the HISTORICAL IMPORT writer from the captured evidence (no language, no stock hold), none held; postconditions b–h empty (f is what 0019 validates)",
    aborts: "exit 1 (a held decision, or a postcondition returns a row)",
  },
  {
    // Rev 5 R5-4b (D4-A): the capture is the cutoff; a change of membership,
    // ownership or a decision-relevant fact since then stops the cutover here.
    kind: "step",
    id: "evidence-drift",
    sha: "f4@cutover",
    runs: `${TSX} scripts/cutover-registrations.ts --phase carriers --write --json <carriers-recheck.json> (a fresh Correos read of every parcel, stored as read); then --phase verify --json <verify.json> (read-only: the captured population against the census now, both ways, every captured order re-read and compared with its capture, and every physical disposition's carrier evidence against every observation since — postcondition n); then --phase declined-cutoff --list ${DECLINED_LIST.file} --sha256 ${DECLINED_LIST.sha256} --json <declined-cutoff.json> (S3: the same pinned list read live again, every captured listed return disposed declined-request under its order)`,
    needs: [M.m0018],
    before: M.m0019,
    checks: "exit 0: every census order captured, no captured order left the census, no drift (refresh-owned Amphora fields excluded, lib/parcels/cutover.ts DRIFT_FACTS; a registered or disposed Shopify return still has the status it was decided on; postcondition n empty: no carrier observation contradicts a physical disposition and no newer matched Correos read shows other events; declined-cutoff: every listed return still DECLINED live and each captured one disposed declined-request — not-disposed otherwise)",
    aborts: "any drifted order: Santi decides it by hand (R5-D2 = A) before 0019",
  },
  migration(M.m0019, "exit 0 (every open shortfall bound)", "an open shortfall is unbound: back to import-record"),
  migration(M.m0020),
  {
    kind: "step",
    id: "tracking-collisions",
    sha: "none",
    runs: "drizzle/0021's guard query, read-only: attempts claiming one carrier number under the canonical key",
    needs: [M.m0017, M.m0020],
    before: M.m0021,
    checks: "zero rows",
    aborts: "a collision: release or decide the number by hand (registration-ops release-number) before 0021",
  },
  migration(M.m0021),
  migration(M.m0022),
  migration(M.m0023),
  {
    kind: "step",
    id: "payment-evidence",
    sha: "f4@cutover",
    runs: `${TSX} scripts/cutover-registrations.ts --phase payments (dry), then --write`,
    needs: [M.m0020, M.m0023],
    checks: "every census order's frozen PaymentIntent read at Stripe by id and stored",
    aborts: "a PaymentIntent unreadable (no partial evidence)",
  },
  {
    kind: "step",
    id: "bind",
    sha: "f4@cutover",
    runs: `${TSX} scripts/registration-ops.ts sheet --stage bind --out <sheet.csv> (now one row per legacy submission; suggestions in their own columns); a person writes payment / notification; registration-ops.ts bind --file <sheet.csv> --by <name> --write; then cutover-registrations --phase payments until exit 0`,
    needs: [M.m0020, M.m0023],
    checks: "postconditions j and k empty; unbound payments listed for a person",
    aborts: "exit 1",
  },
  migration(M.m0024),
  migration(M.m0025),
  {
    kind: "step",
    id: "drain-registration-commands",
    sha: "none",
    runs: "SELECT id, kind, state FROM registration_commands WHERE state IN ('undispatched', 'dispatched', 'confirmed', 'unknown') (drizzle/0026's own guard)",
    needs: [M.m0018],
    before: M.m0026,
    checks: "zero rows",
    aborts: "an unfinished command: registration-ops resolve-cancel first",
  },
  migration(M.m0026),
  migration(M.m0027),
  migration(M.m0028),
  migration(M.m0029),
  migration(M.m0030, "exit 0; every submission and parcel has its language (the census rule for the historical import)"),
  migration(M.m0031),
  migration(M.m0032, "the census in its header returns zero rows first"),
  migration(M.m0033),
  migration(M.m0034, "exit 0; every registration with a stored count is `counted` (the census in its header)"),
  migration(M.m0035, "the census in its header returns 0 first"),
  migration(M.m0036),
  migration(M.m0037),
  {
    kind: "step",
    id: "residual-decisions",
    sha: "f4@cutover",
    runs: `${TSX} scripts/reconcile-legacy.ts --population residual-census --out <residual.csv> --by <name> --write; that records a new run, published only on exact coverage, which supersedes the early one (a row decided on the early run keeps its decision only if its facts still equal that run's, else the publication refuses and names it — Q11 A); a person writes approvals.csv (productsorder_id,amount_cents,approved_by,census_run_id — the published run they reviewed) for the admitted rows they approve; ${TSX} scripts/reconcile-legacy.ts --population residual-census --out <residual-approved.csv> --approve-file <approvals.csv> --by <name> --write; every other admitted row: a person writes a reviewed decision file (lib/parcels/dispositions.ts: a row target, its disposition — no-payment-decided, or paid-outside / not-a-return as the facts are, each terminal: nothing pays for the row (F-R5-2) — its decision_id, census_run_id = the published run and facts.census = that run's row as reviewed), then ${TSX} scripts/registration-ops.ts dispose --decision <decisions.json> (dry), then the same with --write; a file holds only independent decisions (dispose refuses one where a decision names another's target, a carried return or a duplicate's twin), so dependent decisions go in separate files, each run dry then --write before the next`,
    needs: [M.m0018, M.m0029, M.m0030, M.m0031, M.m0034, M.m0035],
    checks: "postconditions a and i empty (cutover-registrations --phase final shows them)",
    aborts: "an undecided residual",
  },
  {
    // Rev 4, Santi 17 Dec (A6b = B): an approved residual is a NEW accepted
    // legacy submission with no payment decision, created after `bind`. Its
    // payment is bound here, by the same sheet / bind / payments check — the
    // approval file never names a payment. The activation gate (lib/cutover/
    // activation.ts, postcondition j) refuses while any is unbound.
    kind: "step",
    id: "residual-payments",
    sha: "f4@cutover",
    runs: `${TSX} scripts/registration-ops.ts sheet --stage bind --out <sheet-residual.csv> (it now lists the newly accepted submissions, each with its parcel's decision_id); a person fills payment on each new submission row (its PaymentIntent, or free); ${TSX} scripts/registration-ops.ts bind --file <sheet-residual.csv> --by <name> --write; then ${TSX} scripts/cutover-registrations.ts --phase payments until exit 0`,
    needs: [M.m0020, M.m0023],
    checks: "postconditions j and k empty: every submission in a paid state has a bound payment or an evidenced free",
    aborts: "exit 1 (a refused binding, or j / k returns a row)",
  },
  {
    // Rev 4, Santi 17 Dec (A7 remainder = B): a mapped historical notification
    // `bind` could not attach to any parcel gets an audited disposition
    // (parcel_dispositions kind `notification`, drizzle/0037).
    kind: "step",
    id: "notification-dispositions",
    sha: "f4@cutover",
    runs: `${TSX} scripts/cutover-registrations.ts --phase final (postcondition l lists every mapped notification neither bound nor disposed); per row that no parcel can be bound to, a person writes a reviewed decision (lib/parcels/dispositions.ts: a notification target with its mapped key, unbindable, its decision_id); ${TSX} scripts/registration-ops.ts dispose --decision <notifications.json> (dry), then the same with --write`,
    needs: [M.m0018, M.m0020, M.m0037],
    checks: "postcondition l empty: every mapped notification bound to its parcel or disposed as unbindable, by whom and why",
    aborts: "a refused disposition (exit 1): bind the row, or decide it again",
  },
  {
    kind: "step",
    id: "stock-backfill",
    sha: "f4@cutover",
    runs: `${TSX} scripts/backfill-stock-holds.ts (dry), then --write, then dry again`,
    needs: [M.m0029, M.m0032],
    checks: "historical stock initialization's completeness: the second dry run plans no HOLD and no SHORT line (only NO-SKU / too-old, each alerted)",
    aborts: "Amphora unreadable, or the second dry run still plans a hold",
  },
  {
    kind: "step",
    id: "collection",
    sha: "f4@cutover",
    runs: `${TSX} scripts/collection.ts census --out <census.json>; Santi approves each entry; collection.ts apply --census <census.json> --approved-by <name> --write --record <applied.json>`,
    needs: [M.m0027, M.m0030],
    checks: "D5-A: each approved entry planned as DURABLE work (request + undispatched ask), nothing started; applied.json names every request, notice and ask id for the cutover record",
    aborts: "a refused entry: re-run the census",
  },
  {
    kind: "step",
    id: "final-postconditions",
    sha: "f4@cutover",
    runs: `${TSX} scripts/cutover-registrations.ts --phase final --json <final.json>`,
    needs: [M.m0033],
    checks: "every postcondition a–n empty (m: still no legacy_terms_approvals row, Q5 = A; n: carrier evidence still supports every physical disposition)",
    aborts: "exit 1",
  },
  {
    kind: "step",
    id: "activation-config",
    sha: "none",
    runs: `write <activation-config.json>: {"AUTO_APPROVE_MAX_PER_RUN": "5", "AUTO_APPROVE_GRACE_DAYS": "<the approved grace>"} — the ONE record the pre-arm report forecasts under and verify-activation checks the deployment against (lib/cutover/activationConfig.ts); set the same values in Vercel production (config type, so they can be pulled back)`,
    needs: [],
    checks: "R1-A11 / M14: every knob recorded explicitly; the cap is 5",
    aborts: "a knob unrecorded, or a cap other than 5",
  },
  {
    kind: "step",
    id: "prearm-report",
    sha: "f4@cutover",
    runs: `${TSX} scripts/f4-prearm-report.ts --config <activation-config.json> --protected <protected.json> --json <prearm.json>`,
    needs: [M.m0033],
    checks: "COMPLETE: every source complete, the protected roster refused by its expected holds",
    aborts: "exit 2 (INCOMPLETE)",
  },
  {
    kind: "step",
    id: "activation-inventory",
    sha: "f4@cutover",
    runs: `${TSX} scripts/f4-activation-inventory.ts --draft <cutover-record.json>; a person reviews every item, removes what must not run (and gives it its native disposition), signs it (by, evidence); then --expected <cutover-record.json>`,
    // The pickup populations read drizzle/0016c's tables: proven, not assumed.
    needs: [M.m0033, M.m0016c],
    // Plan 2026-12-23 §5.7 (D2 = A): no withdrawal verb; the consequence of a
    // standing-approval revocation is stated here, where the person signs.
    checks:
      "D4-A: every cron's executable population read completely; every item named in the signed record; Rev 4: no undecided ownership (postconditions j and l). " +
      "Pickup approvals (D2): sign an approved pickup version (pickup-notice-proposals) ONLY if it is meant to remain eligible to send on resume; " +
      `revoking the standing approval (${TSX} scripts/pickup-admin.ts standing --revoke --by <operator> --write; without --write it is a dry run), then re-running the inventory to check that the grant's id (grant:<uuid>) has left pickup-authorities (P1), stops automatic approval of FUTURE versions only — versions already approved keep their approval and stay individually inventoried; ` +
      "an unwanted approved version with no legitimate native disposition (superseded by new evidence, link or stage; accepted, rejected or uncertain by its own send) keeps resume blocked — never the email switch, never fabricated evidence",
    aborts: "exit ≠ 0: an unnamed executable item, an incomplete population, a paid-state submission with no bound payment, or a mapped notification neither bound nor disposed",
  },
  {
    kind: "step",
    id: "verify-activation",
    sha: "f4@cutover",
    runs: `R2-13: after \`next build\` of the cutover sha, ${TSX} scripts/f4-verify-schedule.ts (exit 0: vercel.json's scheduled paths, the build's cron route handlers in .next/app-path-routes-manifest.json (Next's route-handler classifier, under /api/cron/) and the activation inventory's crons are ONE set, compared both ways — lib/cutover/schedule.ts; no count is assumed); \`npm ls\` clean; every production env name the cutover code reads is set; vercel env pull --environment=production <scratch>/prod.env, then ${TSX} scripts/f4-verify-config.ts --config <activation-config.json> --env <scratch>/prod.env --report <prearm.json> (R1-A11: deployed, recorded and forecast configuration agree, cap 5); TRACK17_TOKEN and its quota; the live approve-without-carrier check; the Neon-branch #RSV- read-back (B8)`,
    needs: [M.m0033],
    checks: "each item evidenced in the cutover record",
    aborts: "any item missing",
  },
  {
    kind: "step",
    id: "deploy",
    sha: "f4@cutover",
    runs: "deploy the F4 build while the project is still paused",
    needs: [M.m0033],
    checks: "the deployment is the cutover sha",
    aborts: "build failure",
  },
  {
    kind: "step",
    id: "activation-inventory-final",
    sha: "f4@cutover",
    runs: `${TSX} scripts/f4-activation-inventory.ts --expected <cutover-record.json> — after the LAST authorized writer, immediately before resume`,
    needs: [M.m0033, M.m0016c],
    checks: "D4-A: still nothing executable outside the signed record",
    aborts: "exit ≠ 0",
  },
  {
    kind: "step",
    id: "resume",
    sha: "f4@cutover",
    runs: "UNPAUSE the project; re-register the Amphora webhook; release Stripe's held webhook; release the Shopify freeze (tell every person and agent who acknowledged it)",
    needs: [M.m0033],
    checks: "the first cron runs read as expected; the cutover record names who released the freeze and when (UTC)",
    aborts: "—",
  },
];

/** The migration files the runbook applies, in its order. */
export const runbookMigrations = (steps: readonly RunbookStep[] = CUTOVER_RUNBOOK): MigrationFile[] =>
  steps.flatMap((s) => (s.kind === "migration" ? [s.file] : []));

/**
 * Every inconsistency of the graph (empty when it holds):
 *   - every F4 migration on disk (0017 through F4_LAST_MIGRATION) is applied exactly once, in file order;
 *   - every step's `needs` is in force before it: applied by the runbook, or
 *     — main's, below 0017 — proven by an earlier step (`proves`); a proof
 *     names a file that exists and that the runbook does not apply itself;
 *   - every step's `before` comes after it.
 */
/**
 * The F4 sequence is CLOSED: the cutover ran on production on 28 Dec 2026
 * (pause → 0017…0037 → resume). A migration written after it (0038 on) is an
 * ordinary deploy prerequisite, not a cutover step, so it is outside this
 * graph. The F4 migrations are exactly those on disk in [0017, this file].
 */
export const F4_LAST_MIGRATION: MigrationFile = "0037_notification_dispositions.sql";

/** The F4 migrations among `onDisk`: 0017 through F4_LAST_MIGRATION. */
export const f4Migrations = (onDisk: readonly MigrationFile[]): MigrationFile[] =>
  onDisk.filter((f) => f >= "0017" && f <= F4_LAST_MIGRATION).sort();

export function runbookProblems(onDisk: readonly MigrationFile[], steps: readonly RunbookStep[] = CUTOVER_RUNBOOK): string[] {
  const problems: string[] = [];
  const f4OnDisk = f4Migrations(onDisk);
  if (!onDisk.includes(F4_LAST_MIGRATION)) problems.push(`drizzle/ has no ${F4_LAST_MIGRATION}, the last F4 migration`);
  const applied = runbookMigrations(steps);
  if (JSON.stringify(applied) !== JSON.stringify(f4OnDisk)) {
    problems.push(`the runbook applies [${applied.join(", ")}] but drizzle/ holds [${f4OnDisk.join(", ")}] from 0017 to ${F4_LAST_MIGRATION}`);
  }
  const seen = new Set<MigrationFile>();
  const position = new Map<MigrationFile, number>(applied.map((f) => [f, steps.findIndex((s) => s.kind === "migration" && s.file === f)]));
  steps.forEach((s, i) => {
    if (s.kind === "migration") {
      seen.add(s.file);
      return;
    }
    for (const need of s.needs) if (!seen.has(need)) problems.push(`${s.id} needs ${need}, not applied before it`);
    for (const proven of s.proves ?? []) {
      if (!onDisk.includes(proven) || applied.includes(proven)) problems.push(`${s.id} proves ${proven}, which is not a migration applied before the runbook`);
      else seen.add(proven);
    }
    if (s.before !== undefined) {
      const at = position.get(s.before);
      if (at === undefined) problems.push(`${s.id} must precede ${s.before}, which the runbook never applies`);
      else if (at < i) problems.push(`${s.id} must precede ${s.before}, applied before it`);
    }
  });
  return problems;
}
