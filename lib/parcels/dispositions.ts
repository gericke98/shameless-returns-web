import "server-only";
// ONE typed disposition contract for every terminal human decision (F4 merge
// Rev 7.1 changes 3 + 4; Rev 7.2/7.3 Q7 = A, Q8 = A):
//
//   registration-ops dispose --decision <file.json> [--write]
//
// The file holds the REVIEWED decision(s) exactly as a person approved them —
// a stable `decision_id` (uuid, minted once when the decision was written,
// never regenerated), the typed `target`, the `disposition`, who decided and
// when, the facts they decided on and a note. The writer stores that decision
// as given (`decision`) and, apart from it, what IT read from persisted data
// (`evidence`): the human decision and the automated / captured facts stay in
// separate columns. Each target kind keeps its own authority:
//
//   row              productsorder (order, Shopify return, return line,
//                    quantity) — line_dispositions; the frozen holder locks
//   shopify_return   the captured return (cutover_evidence: order, status)
//   label            the captured label (cutover_evidence) and its order's
//                    return_labels row
//   amphora_record   the captured Amphora record (cutover_evidence)
//   notification     the locked notification_history row (drizzle/0037)
//
// Exclusion and replay at the transaction boundary (change 4): every writer
// of a subject decision — this one, `decide`, the parcel record writers and
// `link` — takes the ORDER row lock first, then re-checks under it. Replay is
// by `decision_id`: the same id with an equal decision is "already recorded";
// the same id with any difference, or a different id on a target already
// disposed, is refused. Nothing here is inferred from content, position or
// names: the target is named by stable ids and compared with persisted facts.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget } from "@/lib/server/identity";
import { isReconciled } from "@/lib/submissionStates";
import { censusReadLock, MEMBERSHIP_CHANGED, orderLock, rowHolders, rowLocks, withFrozenMembers } from "./locks";
import { settledRow } from "@/lib/settlement/settled";
import { assertVerdict, isMappedTrackingKey, subjectRegistrations, verdictNow } from "./cutover";
import { holdsItsLines } from "@/lib/submissionStates";
import { canonicalSql } from "./carrierObservations";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export const LINE_DISPOSITIONS = ["not-a-return", "paid-outside", "no-payment-decided"] as const;
/** The per-kind vocabulary (drizzle/0018 and 0037's `parcel_dispositions_disposition_check`, Rev 7.1 change 1). */
export const PARCEL_DISPOSITIONS = {
  shopify_return: ["never-shipped", "historical-settled", "duplicate-record", "closed-without-refund", "declined-request"],
  amphora_record: ["never-shipped", "historical-settled", "duplicate-record", "closed-return-parcel", "no-shopify-return"],
  label: ["never-shipped", "historical-settled", "duplicate-record", "closed-return-parcel", "no-shopify-return"],
} as const;
export type ParcelSubjectKind = keyof typeof PARCEL_DISPOSITIONS;
export const NOTIFICATION_DISPOSITION = "unbindable" as const;

/** Q1 / Q6: a Shopify-return disposition that states the return's captured status. */
const STATUS_ASSERTED: Readonly<Record<string, string>> = {
  "closed-without-refund": "CLOSED",
  "declined-request": "DECLINED",
};

/** Change 2: a physical disposition that retires the parcel, and the disposition its carried returns must have (null: any). */
const CARRIED_RETIRED: Readonly<Record<string, string | null>> = {
  "never-shipped": null,
  "closed-return-parcel": "closed-without-refund",
};

/** Q8: what each physical outcome needs as AFFIRMATIVE carrier evidence. */
const PHYSICAL_OUTCOMES: Readonly<Record<string, readonly CarrierOutcome[] | null>> = {
  "never-shipped": ["not-shipped"],
  "closed-return-parcel": ["shipped", "delivered", "aged-out"],
  "historical-settled": null,
  "duplicate-record": null,
  "no-shopify-return": null,
};

export const CARRIER_OUTCOMES = ["not-shipped", "shipped", "delivered", "aged-out", "unknown"] as const;
export type CarrierOutcome = (typeof CARRIER_OUTCOMES)[number];
export type DispositionTarget =
  | {
      kind: "row";
      productsorder_id: number;
      order_id: string;
      shopify_return_gid: string | null;
      return_line_item_gid: string | null;
      quantity: number;
    }
  | { kind: "shopify_return"; order_id: string; subject_id: string }
  | { kind: "label" | "amphora_record"; order_id: string; subject_id: string; carried_returns: string[] }
  | { kind: "notification"; order_id: string; key: string };

/**
 * Rev 7 B4: the published census run's row a row decision was reviewed on, as
 * the person saw it — its classification, the facts it was made on, and the
 * row's persisted facts at the census (`residual_row_facts`, drizzle/0018).
 */
export type ReviewedCensusRow = {
  class: string; admits: boolean; basis: string | null; cap_cents: number | null;
  facts: Record<string, unknown>; persisted: Record<string, unknown>;
};

export type DispositionDecision = {
  decision_id: string;
  target: DispositionTarget;
  /** Rows only (B4): the PUBLISHED residual census run the decision was made on. */
  census_run_id?: string;
  disposition: string;
  decided_by: string;
  decided_on: string;
  /** What the person decided on, kept as given (Q4: prior refunds, outside payments, classes, sources). */
  facts: Record<string, unknown>;
  note: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_ANY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/**
 * Parse ONE decision strictly: every field typed, no unknown field, the
 * disposition in its kind's vocabulary. Problems, or the decision.
 */
export function parseDispositionDecision(raw: unknown): { ok: true; decision: DispositionDecision } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (!isObject(raw)) return { ok: false, problems: ["a decision is a JSON object"] };
  const allowed = new Set(["decision_id", "target", "census_run_id", "disposition", "decided_by", "decided_on", "facts", "note"]);
  for (const k of Object.keys(raw)) if (!allowed.has(k)) problems.push(`unknown field ${k}`);
  if (!text(raw.decision_id) || !UUID.test(raw.decision_id)) problems.push("decision_id must be a uuid");
  if (!text(raw.decided_by)) problems.push("decided_by is required");
  if (!text(raw.decided_on) || !DATE.test(raw.decided_on)) problems.push("decided_on must be YYYY-MM-DD");
  if (!isObject(raw.facts)) problems.push("facts must be an object");
  if (typeof raw.note !== "string") problems.push("note must be a string");
  if (!text(raw.disposition)) problems.push("disposition is required");
  const t = raw.target;
  let target: DispositionTarget | null = null;
  if (!isObject(t)) problems.push("target must be an object");
  else {
    const fields = (names: string[]) => {
      for (const k of Object.keys(t)) if (!names.includes(k)) problems.push(`target: unknown field ${k}`);
    };
    if (!text(t.order_id)) problems.push("target.order_id is required");
    switch (t.kind) {
      case "row": {
        fields(["kind", "productsorder_id", "order_id", "shopify_return_gid", "return_line_item_gid", "quantity"]);
        const nullableText = (v: unknown) => v === null || text(v);
        if (!Number.isInteger(t.productsorder_id) || (t.productsorder_id as number) <= 0) problems.push("target.productsorder_id must be a positive integer");
        if (!nullableText(t.shopify_return_gid)) problems.push("target.shopify_return_gid must be a gid or null");
        if (!nullableText(t.return_line_item_gid)) problems.push("target.return_line_item_gid must be a gid or null");
        if (!Number.isInteger(t.quantity) || (t.quantity as number) <= 0) problems.push("target.quantity must be a positive integer");
        target = t as DispositionTarget;
        // Rev 7 B4: a row is decided on the published census run, and the
        // decision carries that run's row as reviewed (compared at the write).
        if (!text(raw.census_run_id) || !UUID_ANY.test(raw.census_run_id)) problems.push("census_run_id (the published census run) is required for a row");
        {
          const c = isObject(raw.facts) ? raw.facts.census : undefined;
          if (!isObject(c) || !text(c.class) || typeof c.admits !== "boolean" || !("basis" in c) || !("cap_cents" in c) || !isObject(c.facts) || !isObject(c.persisted)) {
            problems.push("facts.census {class, admits, basis, cap_cents, facts, persisted} — the run's row as reviewed — is required for a row");
          }
        }
        if (text(raw.disposition) && !(LINE_DISPOSITIONS as readonly string[]).includes(raw.disposition)) {
          problems.push(`disposition for a row must be one of ${LINE_DISPOSITIONS.join(", ")}`);
        }
        break;
      }
      case "shopify_return":
        if (raw.census_run_id !== undefined) problems.push("census_run_id is for a row decision only");
        fields(["kind", "order_id", "subject_id"]);
        if (!text(t.subject_id)) problems.push("target.subject_id is required");
        target = t as DispositionTarget;
        break;
      case "label":
      case "amphora_record":
        fields(["kind", "order_id", "subject_id", "carried_returns"]);
        if (!text(t.subject_id)) problems.push("target.subject_id is required");
        // F-R4-1: a parcel of an order with NO Shopify return carried none — the
        // one disposition whose carried_returns is empty, and it must be.
        if (raw.disposition === "no-shopify-return") {
          if (!Array.isArray(t.carried_returns) || t.carried_returns.length !== 0) problems.push("target.carried_returns must be [] for no-shopify-return");
        } else if (!Array.isArray(t.carried_returns) || t.carried_returns.length === 0 || !t.carried_returns.every(text)) {
          problems.push("target.carried_returns must name the Shopify return gid(s) this parcel carried");
        } else if (new Set(t.carried_returns).size !== t.carried_returns.length) problems.push("target.carried_returns repeats a gid");
        target = t as DispositionTarget;
        break;
      case "notification":
        fields(["kind", "order_id", "key"]);
        if (!text(t.key)) problems.push("target.key is required");
        target = t as DispositionTarget;
        if (text(raw.disposition) && raw.disposition !== NOTIFICATION_DISPOSITION) problems.push(`disposition for a notification must be ${NOTIFICATION_DISPOSITION}`);
        break;
      default:
        problems.push(`target.kind must be row, shopify_return, label, amphora_record or notification`);
    }
    if (target && (target.kind === "shopify_return" || target.kind === "label" || target.kind === "amphora_record") && text(raw.disposition)) {
      const vocabulary: readonly string[] = PARCEL_DISPOSITIONS[target.kind];
      if (!vocabulary.includes(raw.disposition)) problems.push(`disposition for a ${target.kind} must be one of ${vocabulary.join(", ")}`);
    }
    if (target && (target.kind === "label" || target.kind === "amphora_record") && text(raw.disposition) && isObject(raw.facts)) {
      problems.push(...physicalFactProblems(raw.disposition, raw.facts));
    }
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, decision: raw as unknown as DispositionDecision };
}

/**
 * Q8 (Rev 7.2): a physical outcome needs AFFIRMATIVE evidence of that outcome,
 * typed — never inferred (Amphora's received count of 0 does not say an unused
 * label from a lost parcel). `reviewed` is the captured subject as the person
 * saw it (re-validated against the capture at the write); `carrier_evidence`
 * the carrier's own read; `duplicate_of` the twin a duplicate record repeats.
 */
function physicalFactProblems(disposition: string, facts: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (!isObject(facts.reviewed)) problems.push("facts.reviewed must hold the captured subject as reviewed");
  const needed = PHYSICAL_OUTCOMES[disposition];
  // F-R4-1 (plan 2026-12-24 M2): the carrier's word is a STORED observation
  // (carrier_observations, lib/parcels/carrierObservations.ts), cited by id —
  // its outcome, events, carrier and number are checked at the write.
  if (facts.carrier_evidence !== undefined) problems.push("facts.carrier_evidence is replaced by facts.carrier_observation_id (a stored carrier observation)");
  if (needed) {
    if (!text(facts.carrier_observation_id) || !UUID_ANY.test(String(facts.carrier_observation_id))) {
      problems.push(`facts.carrier_observation_id (a stored carrier observation supporting ${needed.join(" / ")}) is required for ${disposition}`);
    }
  } else if (facts.carrier_observation_id !== undefined) problems.push(`facts.carrier_observation_id is for never-shipped / closed-return-parcel only`);
  if (disposition === "no-shopify-return" && !text(facts.resolution)) {
    problems.push("facts.resolution (who resolved the record's stock and customer, and how) is required for no-shopify-return");
  }
  if (disposition === "duplicate-record") {
    // The twin is a record of the SAME kind and the same physical parcel (its
    // carrier number), asserted at the write — never merely another subject.
    const d = facts.duplicate_of;
    if (!isObject(d) || !text(d.subject_kind) || !text(d.subject_id)) problems.push("facts.duplicate_of {subject_kind, subject_id} is required for duplicate-record");
  }
  return problems;
}

/** A decision's target by its stable ids — the key a later decision in the same file could read. */
const targetKey = (t: DispositionTarget): readonly [string, string] =>
  t.kind === "row" ? ["row", String(t.productsorder_id)] : t.kind === "notification" ? ["notification", t.order_id] : [t.kind, t.subject_id];
const keyOf = (k: readonly [string, string]) => JSON.stringify(k);
const nameOf = (k: readonly [string, string]) => `${k[0]}:${k[1]}`;

/**
 * F-B8R3-3 (Codex finding 1): a file holds only INDEPENDENT decisions, so its
 * dry run (which cannot see the write's earlier effects — the database takes
 * only non-interactive transactions, db/transactions.ts) equals its write.
 * Every verdict read of line_dispositions / parcel_dispositions that another
 * decision could change is by one of these explicit ids:
 *   - the target itself (row-already-disposed, subject-already-disposed,
 *     notification-already-disposed) — the same target twice;
 *   - a physical parcel's carried returns (carried-return-not-disposed);
 *   - a duplicate record's twin (duplicate-unproven).
 * (decision-id-reused reads by decision_id: a repeated id is refused above.)
 * Dependent decisions go in separate files, run in order.
 */
function dependencyProblems(decisions: readonly DispositionDecision[]): string[] {
  const problems: string[] = [];
  const counts = new Map<string, number>();
  const names = new Map<string, string>();
  for (const d of decisions) {
    const k = targetKey(d.target);
    counts.set(keyOf(k), (counts.get(keyOf(k)) ?? 0) + 1);
    names.set(keyOf(k), nameOf(k));
  }
  counts.forEach((n, k) => {
    if (n > 1) problems.push(`decision-file-same-target:${names.get(k)}`);
  });
  /** Another decision of the file targets `k`. */
  const targetedByAnother = (k: readonly [string, string], own: readonly [string, string]) =>
    (counts.get(keyOf(k)) ?? 0) - (keyOf(k) === keyOf(own) ? 1 : 0) > 0;
  for (const d of decisions) {
    const t = d.target;
    if (t.kind !== "label" && t.kind !== "amphora_record") continue;
    const own = targetKey(t);
    for (const gid of t.carried_returns) {
      if (targetedByAnother(["shopify_return", gid], own)) problems.push(`decision-file-depends:${nameOf(own)}:carried:${gid}`);
    }
    const twin = d.disposition === "duplicate-record" ? (d.facts as { duplicate_of?: { subject_kind: string; subject_id: string } }).duplicate_of : undefined;
    if (twin && targetedByAnother([twin.subject_kind, twin.subject_id], own)) {
      problems.push(`decision-file-depends:${nameOf(own)}:duplicate_of:${twin.subject_kind}:${twin.subject_id}`);
    }
  }
  return problems;
}

/** The decision file: one decision, or an array of independent ones (`dependencyProblems`). */
export function parseDecisionFile(text: string): { ok: true; decisions: DispositionDecision[] } | { ok: false; problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error: any) {
    return { ok: false, problems: [`not JSON: ${error?.message ?? error}`] };
  }
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0) return { ok: false, problems: ["the file holds no decision"] };
  const decisions: DispositionDecision[] = [];
  const problems: string[] = [];
  list.forEach((item, n) => {
    const parsed = parseDispositionDecision(item);
    if (parsed.ok) decisions.push(parsed.decision);
    else problems.push(...parsed.problems.map((p) => `decision ${n + 1}: ${p}`));
  });
  const ids = decisions.map((d) => d.decision_id);
  if (new Set(ids).size !== ids.length) problems.push("a decision_id appears twice in the file");
  if (problems.length === 0) problems.push(...dependencyProblems(decisions));
  return problems.length ? { ok: false, problems } : { ok: true, decisions };
}

export type DisposeOutcome = { decisionId: string; target: string; result: string; refused: string[] };

const describeTarget = (t: DispositionTarget) =>
  t.kind === "row" ? `row ${t.productsorder_id}` : t.kind === "notification" ? `notification ${t.order_id}` : `${t.kind} ${t.subject_id}`;

const refusalOf = (error: any): string | null => {
  const pg = error?.cause?.code ? error.cause : error;
  if (pg?.code === "RG001") return String(pg.message);
  return null;
};


/**
 * One check of a verdict: the predicate the write asserts and the refusal it
 * raises. `assert_true` refuses whenever its predicate IS NOT TRUE (a NULL
 * refuses too, drizzle/0018), so the verdict tests exactly that.
 */
type Check = readonly [ok: SQL, refusal: string];

/**
 * R2-P2-2: a target kind's checks, in the order the write runs them, as ONE
 * expression (`CASE … END`): NULL = it would dispose, or this exact decision
 * is already recorded; text = the first refusal. The dry run reads it
 * (`verdictNow`); the write asserts it after its locks (`assertVerdict`) —
 * the same primitives as the bindings (lib/parcels/cutover.ts).
 */
const verdictOf = (checks: readonly Check[]): SQL =>
  sql`(SELECT CASE ${sql.join(checks.map(([ok, why]) => sql`WHEN (${ok}) IS NOT TRUE THEN ${why}`), sql` `)} END)`;

/**
 * Replay by decision id: the same id with an equal decision is a replay; the
 * same id with anything different is refused, in EITHER disposition table (a
 * decision id names one decision).
 */
const idReplayCheck = (decision: DispositionDecision): Check => {
  const json = JSON.stringify(decision);
  return [
    sql`NOT EXISTS (
      SELECT 1 FROM line_dispositions d WHERE d.decision_id = ${decision.decision_id}::uuid AND d.decision IS DISTINCT FROM ${json}::jsonb
      UNION ALL
      SELECT 1 FROM parcel_dispositions d WHERE d.decision_id = ${decision.decision_id}::uuid AND d.decision IS DISTINCT FROM ${json}::jsonb)`,
    `decision-id-reused:${decision.decision_id}`,
  ];
};

/** This exact decision is already recorded (replay): its guards are history, not re-run. */
const recordedAlready = (table: "line_dispositions" | "parcel_dispositions", decision: DispositionDecision) =>
  sql`EXISTS (SELECT 1 FROM ${sql.raw(table)} d WHERE d.decision_id = ${decision.decision_id}::uuid AND d.decision = ${JSON.stringify(decision)}::jsonb)`;

const tableOf = (t: DispositionTarget) => (t.kind === "row" ? "line_dispositions" : "parcel_dispositions");

export async function dispose(job: SystemTarget, text: string, opts: { write: boolean }): Promise<DisposeOutcome[]> {
  const parsed = parseDecisionFile(text);
  if (!parsed.ok) return [{ decisionId: "", target: "(file)", result: `refused: ${parsed.problems.join("; ")}`, refused: parsed.problems }];
  const out: DisposeOutcome[] = [];
  for (const decision of parsed.decisions) out.push(await disposeOne(job, decision, opts));
  return out;
}

/** The verdict of a decision, by its target kind. */
function dispositionVerdict(decision: DispositionDecision): SQL {
  const kind = decision.target.kind;
  return kind === "row" ? rowDispositionVerdict(decision) : kind === "notification" ? notificationDispositionVerdict(decision) : subjectDispositionVerdict(decision);
}

async function disposeOne(job: SystemTarget, decision: DispositionDecision, opts: { write: boolean }): Promise<DisposeOutcome> {
  const target = describeTarget(decision.target);
  const done = (result: string): DisposeOutcome => ({ decisionId: decision.decision_id, target, result, refused: [] });
  const refused = (why: string): DisposeOutcome => ({ decisionId: decision.decision_id, target, result: `refused: ${why}`, refused: [why] });
  const replayed = () => done(`${target}: decision ${decision.decision_id} was already recorded`);
  const t = decision.target;
  // A notification's key must be one the legacy tracking map knows — before either path.
  if (t.kind === "notification" && !isMappedTrackingKey(t.key)) return refused(`notification-unmapped-key:${t.order_id}`);
  if (!opts.write) {
    // R2-P2-2: the dry run reads the verdict the write asserts.
    const why = await verdictNow(dispositionVerdict(decision));
    if (why) return refused(why);
    const [row] = rowsOf(await readQuery(sql`SELECT ${recordedAlready(tableOf(t), decision)} AS recorded`));
    return row?.recorded ? replayed() : done(`would dispose ${target} as ${decision.disposition} (decision ${decision.decision_id})`);
  }
  try {
    const outcome =
      t.kind === "row"
        ? await writeRow(job, decision, t)
        : t.kind === "notification"
          ? await writeNotification(job, decision, t)
          : await writeSubject(job, decision, t);
    if (outcome === MEMBERSHIP_CHANGED) return refused(`${MEMBERSHIP_CHANGED} — a submission came to hold the row meanwhile; nothing was written, run it again`);
    return outcome === "written" ? done(`disposed ${target} as ${decision.disposition}`) : replayed();
  } catch (error) {
    const why = refusalOf(error);
    if (why) return refused(why);
    throw error;
  }
}

type WriteResult = "written" | "replay" | typeof MEMBERSHIP_CHANGED;

const wrongKind = (fn: string, kind: string): never => {
  throw new Error(`${fn}: not a decision of this kind (${kind})`);
};

/**
 * THE refusal predicate of a row disposition: refused when another decision
 * already disposed the row, when the target no longer equals the row as
 * persisted, when the published census row is not the one reviewed, when a
 * live submission holds the row, when an admitted (non-reconciliation)
 * settlement operation names it, or when the row's persisted facts moved
 * since the census.
 */
export function rowDispositionVerdict(decision: DispositionDecision): SQL {
  const t = decision.target;
  if (t.kind !== "row") return wrongKind("rowDispositionVerdict", t.kind);
  const po = t.productsorder_id;
  const runId = decision.census_run_id!;
  const census = (decision.facts as { census: ReviewedCensusRow }).census;
  const replay = recordedAlready("line_dispositions", decision);
  return verdictOf([
    idReplayCheck(decision),
    [sql`NOT EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = ${po} AND d.decision_id <> ${decision.decision_id}::uuid)`,
      `row-already-disposed:${po}`],
    // The target is the row as persisted — by its stable ids, never re-read into the decision.
    [sql`${replay} OR EXISTS (
          SELECT 1 FROM productsorder p
           WHERE p.id = ${po} AND p.order_id = ${t.order_id}
             AND p.return_id IS NOT DISTINCT FROM ${t.shopify_return_gid}
             AND p.return_line_item_id IS NOT DISTINCT FROM ${t.return_line_item_gid}
             AND p.quantity = ${t.quantity})`, `decision-target-changed:row:${po}`],
    // Rev 7 B4 / Q7: decided on the PUBLISHED run, whose row for it is exactly
    // the one reviewed — class, admission, basis, cap and every material fact.
    [sql`${replay} OR EXISTS (
          SELECT 1 FROM residual_census c JOIN residual_census_runs r ON r.id = c.run_id AND r.state = 'published'
           WHERE c.run_id = ${runId}::uuid AND c.productsorder_id = ${po} AND c.order_id = ${t.order_id}
             AND c.class = ${census.class} AND c.admits = ${census.admits}
             AND c.basis IS NOT DISTINCT FROM ${census.basis}::text AND c.cap_cents IS NOT DISTINCT FROM ${census.cap_cents}::integer
             AND c.facts = ${JSON.stringify(census.facts)}::jsonb
             AND c.persisted_facts = ${JSON.stringify(census.persisted)}::jsonb)`, `census-changed:${po}`],
    [sql`${replay} OR NOT EXISTS (
          SELECT 1 FROM submission_lines sl
           WHERE sl.productsorder_id = ${po}
             AND sl.submission_state IN ('awaiting_payment', 'processing', 'accepted', 'failed'))`, `row-held-by-live-submission:${po}`],
    [sql`${replay} OR NOT EXISTS (
          SELECT 1 FROM settlement_operations o JOIN return_submissions s ON s.id = o.submission_id
           WHERE ${po} = ANY (o.members) AND NOT ${isReconciled(sql`s`)})`, `row-has-admitted-obligation:${po}`],
    // Review P1-1: and the row is, NOW, what that census row recorded — tender,
    // refund evidence, basket membership, processing and effect records (one
    // definition, residual_row_facts) — or the reviewed decision no longer describes it.
    [sql`${replay} OR EXISTS (
          SELECT 1 FROM residual_census c WHERE c.run_id = ${runId}::uuid AND c.productsorder_id = ${po}
             AND c.persisted_facts = residual_row_facts(${po}))`, `census-changed:${po}`],
  ]);
}

/**
 * A row's terminal disposition: from now on nothing pays for it (Codex F2).
 * Under the order lock, then the SAME frozen-holder locks admission takes
 * (R3-5), then the census read lock: the verdict is asserted, then the row
 * is written.
 */
async function writeRow(job: SystemTarget, decision: DispositionDecision, t: Extract<DispositionTarget, { kind: "row" }>): Promise<WriteResult> {
  const po = t.productsorder_id;
  const runId = decision.census_run_id!;
  const json = JSON.stringify(decision);
  const frozen = await withFrozenMembers(() => rowHolders(po), (members) =>
    writeDb(job).transact([
      orderLock(t.order_id),
      ...rowLocks(po, members),
      // Rev 7 B4: no census publication between this check of the published run and the commit.
      censusReadLock(),
      assertVerdict(rowDispositionVerdict(decision)),
      sql`
        INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
        SELECT p.id, p.order_id, ${decision.disposition},
               jsonb_build_object('source', 'productsorder', 'order_id', p.order_id, 'shopify_return_id', p.return_id,
                                  'return_line_item_id', p.return_line_item_id, 'quantity', p.quantity,
                                  'refunded', p.refunded,
                                  'census', jsonb_build_object('run_id', c.run_id, 'class', c.class, 'admits', c.admits,
                                                               'basis', c.basis, 'cap_cents', c.cap_cents)),
               ${decision.decided_by}, ${decision.decision_id}::uuid, ${json}::jsonb, c.run_id
          FROM productsorder p JOIN residual_census c ON c.productsorder_id = p.id AND c.run_id = ${runId}::uuid
         WHERE p.id = ${po}
        ON CONFLICT (productsorder_id) DO NOTHING
        RETURNING productsorder_id`,
    ])
  );
  if (!frozen.ok) return MEMBERSHIP_CHANGED;
  const results = frozen.value;
  return rowsOf(results[results.length - 1]).length ? "written" : "replay";
}

/**
 * THE refusal predicate of a discovered return / Amphora record / label that
 * belongs to no parcel: not already disposed by another decision; captured
 * under THIS order; in NO registration as postcondition c counts membership
 * (links, the recorded decisions, the Amphora id, the bound label —
 * `subjectRegistrations`, one definition); a Shopify return's captured status
 * when the disposition states one (Q1 / Q6); a physical subject's reviewed
 * capture unchanged, its carrier evidence for its own carrier number (Q8), and
 * every return it carried disposed under the same order —
 * `closed-without-refund` for `closed-return-parcel` (change 2).
 */
export function subjectDispositionVerdict(decision: DispositionDecision): SQL {
  const t = decision.target;
  if (t.kind !== "shopify_return" && t.kind !== "label" && t.kind !== "amphora_record") return wrongKind("subjectDispositionVerdict", t.kind);
  const kind = t.kind;
  const id = t.subject_id;
  const replay = recordedAlready("parcel_dispositions", decision);
  const captured = sql`(SELECT e.payload FROM cutover_evidence e WHERE e.subject_kind = ${kind} AND e.subject_id = ${id} AND e.order_id = ${t.order_id})`;
  const checks: Check[] = [
    idReplayCheck(decision),
    [sql`NOT EXISTS (SELECT 1 FROM parcel_dispositions d
                      WHERE d.subject_kind = ${kind} AND d.subject_id = ${id} AND d.decision_id <> ${decision.decision_id}::uuid)`,
      `subject-already-disposed:${kind}:${id}`],
    [sql`${replay} OR EXISTS (
          SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = ${kind} AND e.subject_id = ${id} AND e.order_id = ${t.order_id})
          ${kind === "label" ? sql`AND EXISTS (SELECT 1 FROM return_labels l WHERE l.id::text = ${id} AND l.order_id = ${t.order_id})` : sql``}`,
      `subject-not-of-order:${kind}:${id}`],
    [sql`${replay} OR ${subjectRegistrations(sql`${kind}::text`, sql`${id}::text`, sql`${t.order_id}::text`)} = 0`,
      `subject-registered:${kind}:${id}`],
  ];
  const status = STATUS_ASSERTED[decision.disposition];
  if (kind === "shopify_return" && status) {
    checks.push([sql`${replay} OR ${captured} ->> 'status' = ${status}`, `return-not-${status.toLowerCase()}:${id}`]);
  }
  if (t.kind === "label" || t.kind === "amphora_record") {
    const carried = t.carried_returns;
    const facts = decision.facts as { reviewed: unknown; carrier_observation_id?: string; duplicate_of?: { subject_kind: string; subject_id: string } };
    const list = sql`(SELECT jsonb_array_elements_text(${JSON.stringify(carried)}::jsonb) AS gid)`;
    checks.push(
      // The capture the person reviewed is the capture now (Q8: preserved, re-validated).
      [sql`${replay} OR ${captured} = ${JSON.stringify(facts.reviewed)}::jsonb`, `physical-facts-changed:${kind}:${id}`],
      // Every return it carried was captured under this order (the association).
      [sql`${replay} OR NOT EXISTS (
            SELECT 1 FROM ${list} c
             WHERE NOT EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = 'shopify_return' AND e.subject_id = c.gid AND e.order_id = ${t.order_id}))`,
        `carried-return-not-of-order:${kind}:${id}`]
    );
    if (CARRIED_RETIRED[decision.disposition] !== undefined) {
      // Change 2: a parcel retired as never shipped / closed carried ONLY
      // returns that travel in no registration and are themselves disposed
      // under this order — `closed-without-refund` for a closed return parcel.
      // (A duplicate or historically settled record may carry a registered
      // return: its twin's parcel holds it.)
      const required = CARRIED_RETIRED[decision.disposition];
      checks.push(
        [sql`${replay} OR NOT EXISTS (
              SELECT 1 FROM ${list} c WHERE ${subjectRegistrations(sql`'shopify_return'::text`, sql`c.gid`, sql`${t.order_id}::text`)} > 0)`,
          `carried-return-registered:${kind}:${id}`],
        [sql`${replay} OR NOT EXISTS (
              SELECT 1 FROM ${list} c
               WHERE NOT EXISTS (SELECT 1 FROM parcel_dispositions x
                                  WHERE x.subject_kind = 'shopify_return' AND x.subject_id = c.gid AND x.order_id = ${t.order_id}
                                    ${required ? sql`AND x.disposition = ${required}` : sql``}))`,
          `carried-return-not-disposed:${kind}:${id}`]
      );
    }
    // The subject's own carrier number, canonical (drizzle/0021: letters and
    // digits, upper case): a label's tracking number, an Amphora record's carrier number.
    const numberOf = (k: string, subject: SQL) =>
      k === "label"
        ? sql`(SELECT ${canonicalSql(sql`l.tracking_number`)} FROM return_labels l WHERE l.id::text = ${subject} AND l.order_id = ${t.order_id})`
        : sql`(SELECT ${canonicalSql(sql`e.payload ->> 'carrier_number'`)} FROM cutover_evidence e
                WHERE e.subject_kind = 'amphora_record' AND e.subject_id = ${subject} AND e.order_id = ${t.order_id})`;
    const ownNumber = numberOf(kind, sql`${id}`);
    const needed = PHYSICAL_OUTCOMES[decision.disposition];
    if (needed && facts.carrier_observation_id) {
      // F-R4-1 (M2): the cited observation is a person's, of THIS subject under
      // THIS order, for the subject's own number, with an outcome the
      // disposition needs; and no observation of the order for this subject or
      // its number says otherwise (carrierContradiction, postcondition n).
      checks.push(
        [sql`${replay} OR EXISTS (
              SELECT 1 FROM carrier_observations o
               WHERE o.id = ${facts.carrier_observation_id}::uuid AND o.source = 'operator'
                 AND o.order_id = ${t.order_id} AND o.subject_kind = ${kind} AND o.subject_id = ${id}
                 AND o.locator = ${ownNumber}
                 AND o.outcome IN (${sql.join(needed.map((x) => sql`${x}`), sql`, `)}))`,
          `carrier-observation-does-not-support:${kind}:${id}`],
        [sql`${replay} OR NOT ${carrierContradiction(sql`${t.order_id}`, sql`${kind}`, sql`${id}`, ownNumber, needed)}`,
          `carrier-evidence-contradicted:${kind}:${id}`]
      );
    }
    if (decision.disposition === "no-shopify-return") {
      // F-R4-1: a record or label on an order Shopify holds NO return for — the
      // reviewed capture lists none and stores none, no row of the order was
      // confirmed, and no submission on it is live. facts.resolution says who
      // resolved its stock and customer (parse).
      checks.push(
        [sql`${replay} OR EXISTS (SELECT 1 FROM cutover_evidence m
                                    WHERE m.subject_kind = 'order_returns' AND m.subject_id = ${t.order_id} AND m.order_id = ${t.order_id}
                                      AND jsonb_typeof(m.payload -> 'returns') = 'array'
                                      AND jsonb_array_length(m.payload -> 'returns') = 0)
                          AND NOT EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = 'shopify_return' AND e.order_id = ${t.order_id})`,
          `order-has-shopify-return:${t.order_id}`],
        [sql`${replay} OR NOT EXISTS (SELECT 1 FROM productsorder p WHERE p.order_id = ${t.order_id} AND p.confirmed = true)`,
          `order-has-confirmed-row:${t.order_id}`],
        // Live = holds its lines (HOLDS_LINES, the one-holder index's own predicate):
        // a proposal that may still be paid, or one that owns them — processing,
        // accepted, or failed with money owed by hand.
        [sql`${replay} OR NOT EXISTS (SELECT 1 FROM return_submissions s WHERE s.order_id = ${t.order_id} AND ${holdsItsLines(sql`s`)})`,
          `order-has-live-submission:${t.order_id}`]
      );
    }
    if (decision.disposition === "never-shipped") {
      // Q8: no physical evidence contradicts "never shipped" — no Amphora record
      // of this order for this parcel (the record itself, or one carrying its
      // number) received, or answered a received count that is not a number.
      checks.push([
        sql`${replay} OR NOT EXISTS (
              SELECT 1 FROM cutover_evidence e, jsonb_array_elements(coalesce(e.payload -> 'items', '[]'::jsonb)) AS i
               WHERE e.subject_kind = 'amphora_record' AND e.order_id = ${t.order_id}
                 AND (${kind === "amphora_record" ? sql`e.subject_id = ${id} OR ` : sql``}
                      ${canonicalSql(sql`e.payload ->> 'carrier_number'`)} = ${ownNumber})
                 AND i ->> 'quantity_received' IS NOT NULL
                 AND NOT (i ->> 'quantity_received' ~ '^\s*0+(\.0+)?\s*$'))`,
        `physical-evidence-contradicts:${kind}:${id}:received`,
      ]);
    }
    if (decision.disposition === "historical-settled") {
      // Affirmative evidence of a historically settled parcel: every return it
      // carried has rows on this order, and every one of them is settled
      // (`settledRow`, the one definition: refunded, or in a done settlement operation).
      checks.push([
        sql`${replay} OR NOT EXISTS (
              SELECT 1 FROM ${list} c
               WHERE NOT EXISTS (SELECT 1 FROM productsorder p WHERE p.order_id = ${t.order_id} AND p.return_id = c.gid)
                  OR EXISTS (SELECT 1 FROM productsorder p
                              WHERE p.order_id = ${t.order_id} AND p.return_id = c.gid AND NOT ${settledRow(sql`p`)}))`,
        `historical-settled-unproven:${kind}:${id}`,
      ]);
    }
    if (decision.disposition === "duplicate-record" && facts.duplicate_of) {
      // A real duplicate: another record of the SAME kind on this order, for the
      // same physical parcel (the same carrier number, present on both), that
      // stays — it is not itself disposed.
      const twin = facts.duplicate_of;
      checks.push([
        sql`${replay} OR (
              ${twin.subject_kind}::text = ${kind}::text AND ${twin.subject_id}::text <> ${id}::text
              AND EXISTS (SELECT 1 FROM cutover_evidence e WHERE e.subject_kind = ${kind}
                             AND e.subject_id = ${twin.subject_id} AND e.order_id = ${t.order_id})
              AND ${ownNumber} IS NOT NULL
              AND ${numberOf(kind, sql`${twin.subject_id}`)} = ${ownNumber}
              AND NOT EXISTS (SELECT 1 FROM parcel_dispositions x WHERE x.subject_kind = ${kind} AND x.subject_id = ${twin.subject_id}))`,
        `duplicate-unproven:${kind}:${id}`,
      ]);
    }
  }
  return verdictOf(checks);
}

/**
 * F-R4-1 (M2, carrier drift): carrier evidence of the order that says other
 * than a physical disposition — a person's observation of this subject, or of
 * a subject of the order with the same number, whose outcome is known and not
 * one the disposition needs. Read at the write and again by postcondition n.
 */
export function carrierContradiction(orderId: SQL, kind: SQL, subjectId: SQL, ownNumber: SQL, needed: readonly string[]): SQL {
  return sql`EXISTS (
    SELECT 1 FROM carrier_observations o
     WHERE o.order_id = ${orderId} AND o.source = 'operator' AND o.outcome <> 'unknown'
       AND o.outcome NOT IN (${sql.join(needed.map((x) => sql`${x}`), sql`, `)})
       AND ((o.subject_kind = ${kind} AND o.subject_id = ${subjectId}) OR o.locator = ${canonicalSql(ownNumber)}))`;
}

/** The outcomes each physical disposition needs (Q8), for postcondition n. */
export const physicalOutcomes = (disposition: string): readonly string[] | null => PHYSICAL_OUTCOMES[disposition] ?? null;

/** A discovered subject's disposition: under the order lock, the verdict asserted, then the row written. */
async function writeSubject(
  job: SystemTarget,
  decision: DispositionDecision,
  t: Extract<DispositionTarget, { kind: "shopify_return" | "label" | "amphora_record" }>
): Promise<WriteResult> {
  const json = JSON.stringify(decision);
  const results = await writeDb(job).transact([
    orderLock(t.order_id),
    assertVerdict(subjectDispositionVerdict(decision)),
    sql`
      INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by, decision_id, decision)
      SELECT e.order_id, e.subject_kind, e.subject_id, ${decision.disposition},
             jsonb_build_object('source', 'cutover_evidence', 'captured', e.payload, 'status', e.payload ->> 'status', 'read_at', e.read_at)
               || CASE WHEN ${decision.facts?.carrier_observation_id ?? null}::uuid IS NULL THEN '{}'::jsonb
                       ELSE jsonb_build_object('carrier_observation',
                              (SELECT to_jsonb(o) - 'payload' FROM carrier_observations o WHERE o.id = ${decision.facts?.carrier_observation_id ?? null}::uuid)) END,
             ${decision.decided_by}, ${decision.decision_id}::uuid, ${json}::jsonb
        FROM cutover_evidence e WHERE e.subject_kind = ${t.kind} AND e.subject_id = ${t.subject_id} AND e.order_id = ${t.order_id}
      ON CONFLICT (subject_kind, subject_id) DO NOTHING
      RETURNING id`,
  ]);
  return rowsOf(results[results.length - 1]).length ? "written" : "replay";
}

/**
 * Rev 4 A7 / Q7: THE refusal predicate of a mapped historical notification no
 * parcel can be bound to: not already disposed by another decision, and its
 * `notification_history` row (its id = its order id) has the reviewed key and
 * is unbound. (An unmapped key is refused before, in `disposeOne`.)
 */
export function notificationDispositionVerdict(decision: DispositionDecision): SQL {
  const t = decision.target;
  if (t.kind !== "notification") return wrongKind("notificationDispositionVerdict", t.kind);
  const replay = recordedAlready("parcel_dispositions", decision);
  return verdictOf([
    idReplayCheck(decision),
    [sql`NOT EXISTS (SELECT 1 FROM parcel_dispositions d
                      WHERE d.subject_kind = 'notification' AND d.notification_order_id = ${t.order_id}
                        AND d.decision_id <> ${decision.decision_id}::uuid)`,
      `notification-already-disposed:${t.order_id}`],
    [sql`${replay} OR EXISTS (SELECT 1 FROM notification_history n
                               WHERE n.order_id = ${t.order_id} AND n.key = ${t.key} AND n.registration_id IS NULL)`,
      `notification-not-disposable:${t.order_id}`],
  ]);
}

/**
 * The notification's disposition: the history row locked after the order
 * (the binding takes the same row lock; drizzle/0037's triggers keep bound
 * XOR disposed whatever writes), the verdict asserted, then the row written.
 */
async function writeNotification(
  job: SystemTarget,
  decision: DispositionDecision,
  t: Extract<DispositionTarget, { kind: "notification" }>
): Promise<WriteResult> {
  const json = JSON.stringify(decision);
  const results = await writeDb(job).transact([
    orderLock(t.order_id),
    sql`SELECT order_id FROM notification_history WHERE order_id = ${t.order_id} FOR UPDATE`,
    assertVerdict(notificationDispositionVerdict(decision)),
    sql`
      INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by, decision_id, decision)
      SELECT n.order_id, 'notification', n.order_id, n.order_id, ${NOTIFICATION_DISPOSITION},
             jsonb_build_object('source', 'notification_history', 'key', n.key, 'locator', n.locator,
                                'nudge_stage', n.nudge_stage, 'copied_at', n.copied_at),
             ${decision.decided_by}, ${decision.decision_id}::uuid, ${json}::jsonb
        FROM notification_history n
       WHERE n.order_id = ${t.order_id} AND n.registration_id IS NULL
      ON CONFLICT (subject_kind, subject_id) DO NOTHING
      RETURNING id`,
  ]);
  return rowsOf(results[results.length - 1]).length ? "written" : "replay";
}

/** Read-only: the recorded decision of a target, for a person (never consulted to decide). */
export async function recordedDisposition(kind: string, id: string): Promise<{ decision_id: string; disposition: string } | null> {
  const [row] = rowsOf(
    kind === "row"
      ? await readQuery(sql`SELECT decision_id::text, disposition FROM line_dispositions WHERE productsorder_id = ${Number(id)}`)
      : await readQuery(sql`SELECT decision_id::text, disposition FROM parcel_dispositions WHERE subject_kind = ${kind} AND subject_id = ${id}`)
  );
  return row ? { decision_id: String(row.decision_id), disposition: String(row.disposition) } : null;
}
