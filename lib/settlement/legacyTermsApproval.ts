// W4 (plan 2026-12-15 rev 4.2 "W4 = Q2 A", rev 4.3 #2–#6, rev 4.6 S1–S3):
// an operator approves the terms of ONE legacy basket D4 holds
// (`held: legacy-unapproved`), and that approval is written as an accepted
// `legacy` submission — the obligation admission used to record from
// computed terms — with the terms Santi STATED and its authority in its own
// tables (drizzle/0016b: legacy_terms_approvals, legacy_terms_funding).
// The ledger then settles it like any accepted submission: on receipt via
// auto-approve (OPEN gate, goods, money, one exchange order with the stock
// gate), or when an operator settles it from the dashboard (S3 = A). Nothing
// here pays, refunds or creates an order.
//
// Dry by default. The dry run prints what would be written and a `--terms`
// digest of exactly that; `--write` refuses unless the digest it recomputes
// is the one given (rev 4.3 #4): Santi approves the dry run he read, and only
// that. The whole basket or nothing.
//
// Order of checks (rev 4.3 #3, then rev 4.2 refusals 2–6): arguments → order
// ownership of every id → a standing W4 approval of these ids (resume or
// refuse) → population (exactly the basket D4 holds) → structure
// (`legacyEligibility`, its holds verbatim) → amounts → exchange readiness on
// the return → replacement facts → Stripe funding → terms → digest.
//
// Shopify and Stripe are only READ. NOT "use server".
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { eq } from "drizzle-orm";
import db, { readQuery } from "@/db/drizzle";
import { productsOrder, type orders } from "@/db/schema";
import type { WriteCapability } from "@/lib/server/identity";
import { lineTotalCents } from "@/lib/basket";
import { MAX_CENTS, sumCents } from "@/lib/exactMoney";
import { variantGid } from "@/lib/shopifyIds";
import { factOf, VariantFactsUnreadable, type VariantFacts } from "@/lib/variantFacts";
import { effectDecisions } from "./effectDecisions";
import { admissionBasketOf, recordLegacyAcceptance } from "./legacy";
import { submissionOfRow } from "./ledger";
import { sessionLock } from "./stripeSessionLock";
import { legacyFundingOf, type PaidLegacySession, type StripeSessions } from "./legacyFunding";
import {
  idListOf,
  legacyEligibility,
  legacyValuedTerms,
  noStandingReconciliation,
  statedTerms,
  type ApprovedLegacyTerms,
  type LegacyDeps,
  type LegacyOrder,
} from "./legacyTerms";
import { ownsItsLines } from "@/lib/submissionStates";

type Row = typeof productsOrder.$inferSelect;
// F4 §9: the order's lane is the frozen one (lib/parcels/frozenReturnMethod.ts), via admissionBasketOf.
type Order = LegacyOrder;

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** The command's arguments, as typed (scripts/approve-legacy-terms.ts). */
export type TermsApprovalArgs = {
  order?: string;
  return?: string;
  pay?: string[];
  funded?: string[];
  stripeSession?: string[];
  evidence?: string;
  by?: string;
  terms?: string;
};

/** The arguments, parsed and checked. Ids canonical: a return as its gid. */
export type TermsApprovalInput = {
  orderId: string;
  returnId: string;
  pay: ReadonlyMap<number, number>;
  funded: ReadonlyMap<number, number>;
  sessions: readonly string[];
  by: string;
  evidence: string;
  terms: string | null;
};

export type TermsApprovalDeps = {
  /** db/queries.ts `readVariantFacts` (uncached in a script). */
  variantFacts: (ids: string[]) => Promise<VariantFacts>;
  /** A COMPLETE Stripe checkout-session listing (lib/settlement/stripeSessions.ts). */
  stripeSessions: () => Promise<StripeSessions>;
  /** Today's valuation, printed as a REFERENCE only (never used): `uncachedLegacyDeps`. */
  reference: LegacyDeps;
};

export type TermsApprovalOutcome =
  | { ok: true; kind: "dry"; digest: string; report: string[] }
  | { ok: true; kind: "written" | "resumed"; submissionId: string; report: string[] }
  | { ok: false; reason: string; report: string[] };

const RETURN_PREFIX = "gid://shopify/Return/";

/** One `<productsorder id>=<cents>` argument. */
function idEquals(arg: string): { id: number; cents: number } | null {
  const m = /^\s*(\d+)\s*=\s*(\d+)\s*$/.exec(arg);
  if (!m) return null;
  const id = Number(m[1]);
  const cents = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_CENTS) return null;
  if (!Number.isSafeInteger(cents) || cents > MAX_CENTS) return null;
  return { id, cents };
}

/** Refusal 1 (rev 4.2), with rev 4.3 #2's additions: every argument problem, by name. */
export function parseTermsApprovalArgs(a: TermsApprovalArgs): { ok: true; input: TermsApprovalInput } | { ok: false; reason: string } {
  const order = (a.order ?? "").trim();
  if (!order) return { ok: false, reason: "missing --order" };
  if (!/^\d+$/.test(order)) return { ok: false, reason: `--order must be the order's bare Shopify id (${order})` };
  const ret = (a.return ?? "").trim();
  if (!ret) return { ok: false, reason: "missing --return" };
  const returnNumber = ret.startsWith(RETURN_PREFIX) ? ret.slice(RETURN_PREFIX.length) : ret;
  if (!/^\d+$/.test(returnNumber)) return { ok: false, reason: `--return must be a Shopify return id or gid (${ret})` };
  const evidence = a.evidence ?? "";
  if (!evidence.trim()) return { ok: false, reason: "missing --evidence" };
  const by = a.by ?? "";
  if (!by.trim()) return { ok: false, reason: "missing --by" };

  const pay = new Map<number, number>();
  for (const arg of a.pay ?? []) {
    const p = idEquals(arg);
    if (!p) return { ok: false, reason: `--pay must be <productsorder id>=<cents>, integers in range (${arg})` };
    if (pay.has(p.id)) return { ok: false, reason: `duplicate-line:${p.id}` };
    pay.set(p.id, p.cents);
  }
  if (pay.size === 0) return { ok: false, reason: "missing --pay (one per row of the basket)" };
  const funded = new Map<number, number>();
  for (const arg of a.funded ?? []) {
    const f = idEquals(arg);
    if (!f) return { ok: false, reason: `--funded must be <productsorder id>=<cents>, integers in range (${arg})` };
    if (funded.has(f.id)) return { ok: false, reason: `duplicate-line:${f.id}` };
    funded.set(f.id, f.cents);
  }
  for (const id of Array.from(funded.keys())) {
    if (!pay.has(id)) return { ok: false, reason: `funded-not-in-basket:${id}` };
  }
  const sessions: string[] = [];
  for (const raw of a.stripeSession ?? []) {
    const s = raw.trim();
    if (!s) return { ok: false, reason: "--stripe-session must name a session" };
    if (sessions.includes(s)) return { ok: false, reason: `duplicate-session:${s}` };
    sessions.push(s);
  }
  if (sessions.length > 0 && funded.size === 0) return { ok: false, reason: "--stripe-session without --funded" };
  const terms = a.terms?.trim() ? a.terms.trim() : null;
  return {
    ok: true,
    input: {
      orderId: order,
      returnId: `${RETURN_PREFIX}${returnNumber}`,
      pay,
      funded,
      sessions: sessions.sort(),
      by: by.trim(),
      evidence,
      terms,
    },
  };
}

// ── the snapshot Santi approves ────────────────────────────────────────────

/** Every column the approval depends on, per basket row (rev 4.3 #4). */
export type RowSnapshot = {
  id: number;
  order_id: string | null;
  line_item: string;
  return_id: string | null;
  return_line_item_id: string | null;
  action: string | null;
  variant_id: string;
  new_variant_id: string | null;
  quantity: number;
  price: string;
  credit: boolean | null;
  confirmed: boolean | null;
  refunded: boolean | null;
};

const snapshotOf = (r: Row): RowSnapshot => ({
  id: r.id,
  order_id: r.orderId ?? null,
  line_item: r.lineItemId,
  return_id: r.return_id ?? null,
  return_line_item_id: r.return_line_item_id ?? null,
  action: r.action ?? null,
  variant_id: r.variant_id,
  new_variant_id: r.new_variant_id ?? null,
  quantity: r.quantity,
  price: r.price,
  credit: r.credit ?? null,
  confirmed: r.confirmed ?? null,
  refunded: r.refunded ?? null,
});

/** One allocation of a row's funding to one paid session. */
export type FundingAllocation = { productsorderId: number; session: string; sessionAmountCents: number; fundedCents: number };

/**
 * The digest of what is approved: the snapshot (rows by id, the order's
 * return method), the return, the stated pay, the funding allocation and the
 * named sessions — canonical JSON, keys in a fixed order, arrays sorted by
 * stable ids. Never `by` or `evidence`: they say who and why, not what.
 */
export function termsDigest(input: {
  orderId: string;
  returnMethod: string | null;
  returnId: string;
  rows: readonly RowSnapshot[];
  pay: ReadonlyMap<number, number>;
  allocations: readonly FundingAllocation[];
  sessions: readonly string[];
}): string {
  const canonical = JSON.stringify({
    order: { id: input.orderId, returnMethod: input.returnMethod },
    return: input.returnId,
    rows: [...input.rows]
      .sort((a, b) => a.id - b.id)
      .map((r) => [
        r.id, r.order_id, r.line_item, r.return_id, r.return_line_item_id, r.action, r.variant_id,
        r.new_variant_id, r.quantity, r.price, r.credit, r.confirmed, r.refunded,
      ]),
    pay: Array.from(input.pay.entries()).sort((a, b) => a[0] - b[0]),
    funding: [...input.allocations]
      .sort((a, b) => a.productsorderId - b.productsorderId || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0))
      .map((f) => [f.productsorderId, f.session, f.sessionAmountCents, f.fundedCents]),
    sessions: [...input.sessions].sort(),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

// ── resume (rev 4.3 #3) ────────────────────────────────────────────────────

type StandingApproval = {
  submission_id: string;
  productsorder_id: number;
  return_id: string;
  pay_cents: number;
  stripe_funded_cents: number;
  stripe_sessions: string[];
  approved_by: string;
  evidence: string;
  /** The frozen submission line's action. */
  action: string;
  /** Σ legacy_terms_funding of this row, as recorded. */
  allocated_cents: number;
};

/** W4 approvals of these rows whose submission still stands (accepted). A cancelled one is history. */
async function standingApprovalsOf(ids: readonly number[]): Promise<StandingApproval[]> {
  const result = await readQuery(sql`
    SELECT a.submission_id::text AS submission_id, a.productsorder_id, a.return_id, a.pay_cents,
           a.stripe_funded_cents, a.stripe_sessions, a.approved_by, a.evidence, sl.action,
           (SELECT COALESCE(sum(f.funded_cents), 0) FROM legacy_terms_funding f
             WHERE f.submission_id = a.submission_id AND f.productsorder_id = a.productsorder_id)::int AS allocated_cents
      FROM legacy_terms_approvals a
      JOIN return_submissions s ON s.id = a.submission_id AND s.state = 'accepted'
      JOIN submission_lines sl ON sl.submission_id = a.submission_id AND sl.productsorder_id = a.productsorder_id
     WHERE a.submission_id IN (
             SELECT a2.submission_id FROM legacy_terms_approvals a2
               JOIN return_submissions s2 ON s2.id = a2.submission_id AND s2.state = 'accepted'
              WHERE a2.productsorder_id IN ${idListOf([...ids])})
     ORDER BY a.productsorder_id`);
  return rowsOf(result).map((r) => ({
    submission_id: String(r.submission_id),
    productsorder_id: Number(r.productsorder_id),
    return_id: String(r.return_id),
    pay_cents: Number(r.pay_cents),
    stripe_funded_cents: Number(r.stripe_funded_cents),
    stripe_sessions: (Array.isArray(r.stripe_sessions) ? r.stripe_sessions : []).map(String).sort(),
    approved_by: String(r.approved_by),
    evidence: String(r.evidence),
    action: String(r.action),
    allocated_cents: Number(r.allocated_cents),
  }));
}

/** The identical approval, already recorded with ONE submission holding exactly these rows → that submission. */
function resumeOf(input: TermsApprovalInput, prior: StandingApproval[]): { ok: true; submissionId: string } | { ok: false; reason: string } {
  const submissions = new Set(prior.map((p) => p.submission_id));
  if (submissions.size !== 1) return { ok: false, reason: "approval-spans-submissions" };
  const byLine = new Map(prior.map((p) => [p.productsorder_id, p]));
  const ids = Array.from(input.pay.keys()).sort((a, b) => a - b);
  for (const id of ids) {
    if (!byLine.has(id)) return { ok: false, reason: `approval-partly-recorded:${id}` };
  }
  for (const p of prior) {
    if (!input.pay.has(p.productsorder_id)) return { ok: false, reason: `approval-partly-recorded:${p.productsorder_id}` };
  }
  for (const id of ids) {
    const p = byLine.get(id)!;
    // The recorded allocations are the row's stated funding, exactly.
    if (p.allocated_cents !== p.stripe_funded_cents) return { ok: false, reason: `approval-inconsistent:${id}` };
    // Funding membership, as the write required it (Codex W4 P2-1): with paid
    // sessions every exchange row stated its funding (0 included); without,
    // no row did. An omitted or extra `--funded` is a different approval.
    const fundingStated = p.action === "CAMBIO" && p.stripe_sessions.length > 0;
    if (input.funded.has(id) !== fundingStated) return { ok: false, reason: `approval-differs:${id}` };
    const same =
      p.pay_cents === input.pay.get(id) &&
      p.stripe_funded_cents === (input.funded.get(id) ?? 0) &&
      JSON.stringify(p.stripe_sessions) === JSON.stringify([...input.sessions]) &&
      p.approved_by === input.by &&
      p.evidence === input.evidence &&
      p.return_id === input.returnId;
    if (!same) return { ok: false, reason: `approval-differs:${id}` };
  }
  return { ok: true, submissionId: Array.from(submissions)[0] };
}

// ── funding (rev 4.2 #6, rev 4.3 #5) ──────────────────────────────────────

/**
 * The human effect decisions the funding classification read (Codex W4
 * P1-2): every decision on a named session, or binding one of the basket's
 * exchange rows. The write re-reads exactly this scope inside its statement
 * and refuses if it differs — a decision recorded meanwhile (binding a
 * session elsewhere, excluding it, or binding a new session to a row) changes
 * what was approved. `decideEffect` takes the same session lock and the row's
 * lock, so the two serialize.
 */
export type DecisionScope = {
  sessions: string[];
  lines: number[];
  rows: { effect_id: string; verdict: "binds" | "excludes"; productsorder_id: number | null }[];
};

const NO_DECISIONS: DecisionScope = { sessions: [], lines: [], rows: [] };

function decisionScopeOf(
  decisions: ReadonlyMap<string, { verdict: "binds" | "excludes"; productsorderId: number | null }>,
  sessions: readonly string[],
  lines: readonly number[]
): DecisionScope {
  const rows: DecisionScope["rows"] = [];
  for (const [effectId, d] of Array.from(decisions.entries())) {
    if (sessions.includes(effectId) || (d.productsorderId !== null && lines.includes(d.productsorderId))) {
      rows.push({ effect_id: effectId, verdict: d.verdict, productsorder_id: d.productsorderId });
    }
  }
  return { sessions: [...sessions], lines: [...lines], rows };
}

/** The decisions in `scope` are exactly the ones read (no more, none changed). */
function decisionsUnchanged(scope: DecisionScope): SQL {
  if (scope.sessions.length === 0 && scope.lines.length === 0) return sql`TRUE`;
  const inScope = sql`(d.effect_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(scope.sessions)}::jsonb))
                       OR d.productsorder_id IN (SELECT (jsonb_array_elements_text(${JSON.stringify(scope.lines)}::jsonb))::int))`;
  return sql`(SELECT count(*) FROM reconciliation_effect_decisions d WHERE ${inScope}) = ${scope.rows.length}
       AND (SELECT count(*) FROM reconciliation_effect_decisions d
              JOIN jsonb_to_recordset(${JSON.stringify(scope.rows)}::jsonb) AS e(effect_id text, verdict text, productsorder_id integer)
                ON e.effect_id = d.effect_id
               AND e.verdict = d.verdict
               AND e.productsorder_id IS NOT DISTINCT FROM d.productsorder_id
             WHERE ${inScope}) = ${scope.rows.length}`;
}

/** What each named session has left: amount_total − both writers' allocations (cancelled W4 included). */
async function sessionBudgets(sessions: readonly PaidLegacySession[]): Promise<Map<string, number>> {
  const ids = sessions.map((s) => s.id);
  const result = await readQuery(sql`
    SELECT x.id,
           (SELECT COALESCE(sum(d.funded_cents), 0) FROM replacement_funding_decisions d WHERE d.stripe_session_id = x.id)::int AS rfd,
           (SELECT COALESCE(sum(f.funded_cents), 0) FROM legacy_terms_funding f WHERE f.stripe_session_id = x.id)::int AS ltf
      FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) AS x(id)`);
  const used = new Map(rowsOf(result).map((r) => [String(r.id), Number(r.rfd) + Number(r.ltf)]));
  return new Map(sessions.map((s) => [s.id, Number(s.amountTotal) - (used.get(s.id) ?? 0)]));
}

/**
 * A COMPLETE allocation of stated funding to session capacity (Codex W4
 * P1-1). Every session is either bound by a human decision to exactly one
 * line (exclusive capacity: only that row may draw on it) or names the order
 * only (shared capacity: any exchange row may). So a feasible allocation
 * exists iff, after each row draws on its own exclusive capacity, the rows'
 * remaining demand fits in the shared capacity — and the construction below
 * finds one whenever it exists. Which feasible split is proposed is then a
 * deterministic order over stable ids (rows and sessions by id); it is
 * printed and digested, so Santi approves exactly that split. Feasibility
 * never depends on the ids.
 */
export function allocateFunding(
  rows: readonly { id: number; cents: number }[],
  sessions: readonly { id: string; boundTo: number | null; amountTotal: number; left: number }[]
): { ok: true; allocations: FundingAllocation[] } | { ok: false; reason: string } {
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const left = new Map(sessions.map((s) => [s.id, Math.max(0, s.left)]));
  const allocations: FundingAllocation[] = [];
  const take = (rowId: number, s: { id: string; amountTotal: number }, want: number): number => {
    const n = Math.min(want, left.get(s.id)!);
    if (n > 0) {
      allocations.push({ productsorderId: rowId, session: s.id, sessionAmountCents: s.amountTotal, fundedCents: n });
      left.set(s.id, left.get(s.id)! - n);
    }
    return n;
  };
  const ordered = [...rows].sort((a, b) => a.id - b.id);
  const remaining = new Map(ordered.map((r) => [r.id, r.cents]));
  // 1. Exclusive capacity: a bound session serves its own row and nothing else.
  for (const r of ordered) {
    for (const s of sessions.filter((x) => x.boundTo === r.id).sort(byId)) {
      remaining.set(r.id, remaining.get(r.id)! - take(r.id, s, remaining.get(r.id)!));
    }
  }
  // 2. Shared capacity: feasible iff what is left fits in it, whatever the order.
  const shared = sessions.filter((x) => x.boundTo === null).sort(byId);
  const sharedLeft = sumCents(shared.map((s) => left.get(s.id)!));
  const demand = sumCents(ordered.map((r) => remaining.get(r.id)!));
  if (sharedLeft === null || demand === null) return { ok: false, reason: "invalid-input:funding" };
  if (demand > sharedLeft) {
    const short = ordered.find((r) => remaining.get(r.id)! > 0)!;
    return { ok: false, reason: `funding-exceeds-paid:${short.id}` };
  }
  for (const r of ordered) {
    for (const s of shared) {
      if (remaining.get(r.id)! === 0) break;
      remaining.set(r.id, remaining.get(r.id)! - take(r.id, s, remaining.get(r.id)!));
    }
  }
  return { ok: true, allocations };
}

/**
 * The basket's funding: each exchange row's stated funded cents, allocated to
 * the paid pre-S1 sessions of its order by `allocateFunding`. A session a
 * human decision binds to one line funds only that line. The allocation is
 * printed and digested, so what Santi approves is exactly it.
 */
async function fundingOf(
  input: TermsApprovalInput,
  order: Order,
  exchangeRows: readonly Row[],
  deps: TermsApprovalDeps
): Promise<
  | { ok: true; funded: Map<number, number>; allocations: FundingAllocation[]; decisions: DecisionScope; lines: string[] }
  | { ok: false; reason: string }
> {
  const funded = new Map<number, number>();
  if (exchangeRows.length === 0) {
    if (input.sessions.length > 0) return { ok: false, reason: "funding-sessions-mismatch: the basket has no exchange row" };
    return { ok: true, funded, allocations: [], decisions: NO_DECISIONS, lines: ["funding: no exchange row"] };
  }
  const listing = await deps.stripeSessions();
  const decisions = await effectDecisions();
  const boundLines = Array.from(decisions.values())
    .filter((d) => d.verdict === "binds" && d.productsorderId !== null)
    .map((d) => Number(d.productsorderId));
  const orderOfLine = new Map<number, string>();
  if (boundLines.length > 0) {
    const owners = rowsOf(
      await readQuery(sql`SELECT id, order_id FROM productsorder WHERE id IN ${idListOf(boundLines)}`)
    );
    for (const o of owners) orderOfLine.set(Number(o.id), String(o.order_id));
  }
  const verdict = legacyFundingOf(order.id, listing, decisions, (po) => orderOfLine.get(po) ?? null);
  const scope = decisionScopeOf(decisions, input.sessions, exchangeRows.map((r) => r.id));

  if (verdict.ok) {
    // Proven: no paid legacy session names this order. The funding is 0, and
    // an operator states nothing else.
    for (const id of Array.from(input.funded.keys())) return { ok: false, reason: `funding-not-paid:${id}` };
    if (input.sessions.length > 0) return { ok: false, reason: "funding-sessions-mismatch: no paid session for the order" };
    for (const r of exchangeRows) funded.set(r.id, 0);
    return { ok: true, funded, allocations: [], decisions: scope, lines: [`funding: 0 (${verdict.source})`] };
  }
  if (!("kind" in verdict)) return { ok: false, reason: `funding-unresolved: ${verdict.reason}` };

  // Paid sessions for THIS order: every exchange row states its funding, and
  // the sessions named are exactly that set.
  const exchangeIds = new Set(exchangeRows.map((r) => r.id));
  for (const r of exchangeRows) {
    if (!input.funded.has(r.id)) return { ok: false, reason: `funding-missing:${r.id}` };
  }
  const paidIds = verdict.sessions.map((s) => s.id).sort();
  if (JSON.stringify(paidIds) !== JSON.stringify([...input.sessions])) {
    return { ok: false, reason: `funding-sessions-mismatch: the order's paid sessions are ${paidIds.join(", ")}` };
  }
  for (const s of verdict.sessions) {
    if (s.boundTo !== null && !exchangeIds.has(s.boundTo)) return { ok: false, reason: `funding-bound-elsewhere:${s.id}` };
    if ((s.currency ?? "").toLowerCase() !== "eur") return { ok: false, reason: `funding-currency:${s.id}` };
    if (!Number.isInteger(s.amountTotal) || Number(s.amountTotal) <= 0) {
      return { ok: false, reason: `funding-unresolved: session ${s.id} has no amount_total` };
    }
  }
  const left = await sessionBudgets(verdict.sessions);
  const allocated = allocateFunding(
    exchangeRows.map((r) => ({ id: r.id, cents: input.funded.get(r.id)! })),
    verdict.sessions.map((s) => ({ id: s.id, boundTo: s.boundTo, amountTotal: Number(s.amountTotal), left: left.get(s.id) ?? 0 }))
  );
  if (!allocated.ok) return { ok: false, reason: allocated.reason };
  const allocations = allocated.allocations;
  for (const r of exchangeRows) funded.set(r.id, input.funded.get(r.id)!);
  const lines = [
    `funding: paid sessions ${paidIds.join(", ")}`,
    ...allocations.map((f) => `  row ${f.productsorderId} ← ${f.fundedCents} from ${f.session} (amount_total ${f.sessionAmountCents})`),
  ];
  return { ok: true, funded, allocations, decisions: scope, lines };
}

// ── the guarded write (rev 4.3 #4) ─────────────────────────────────────────

/** Every snapshot column of every basket row is still what was approved (null-safe). */
function rowsUnchanged(snapshot: readonly RowSnapshot[]): SQL {
  return sql`(SELECT count(*) FROM productsorder p
                JOIN jsonb_to_recordset(${JSON.stringify(snapshot)}::jsonb) AS s(
                  id integer, order_id text, line_item text, return_id text, return_line_item_id text,
                  action text, variant_id text, new_variant_id text, quantity integer, price text,
                  credit boolean, confirmed boolean, refunded boolean)
                  ON p.id = s.id
               WHERE p.order_id IS NOT DISTINCT FROM s.order_id
                 AND p.line_item IS NOT DISTINCT FROM s.line_item
                 AND p.return_id IS NOT DISTINCT FROM s.return_id
                 AND p.return_line_item_id IS NOT DISTINCT FROM s.return_line_item_id
                 AND p.action IS NOT DISTINCT FROM s.action
                 AND p.variant_id IS NOT DISTINCT FROM s.variant_id
                 AND p.new_variant_id IS NOT DISTINCT FROM s.new_variant_id
                 AND p.quantity IS NOT DISTINCT FROM s.quantity
                 AND p.price IS NOT DISTINCT FROM s.price
                 AND p.credit IS NOT DISTINCT FROM s.credit
                 AND p.confirmed IS NOT DISTINCT FROM s.confirmed
                 AND p.refunded IS NOT DISTINCT FROM s.refunded) = ${snapshot.length}`;
}

/** No other row of the order would join this basket now (admissionBasketOf's population, in SQL). */
function noSiblingJoins(orderId: string, returnId: string, ids: number[]): SQL {
  return sql`NOT EXISTS (
           SELECT 1 FROM productsorder p
            WHERE p.order_id = ${orderId}
              AND p.return_id = ${returnId}
              AND p.confirmed IS TRUE
              AND p.refunded IS NOT TRUE
              AND p.action IS NOT NULL
              AND p.return_line_item_id IS NOT NULL
              AND p.id NOT IN ${idListOf(ids)}
              AND NOT EXISTS (SELECT 1 FROM submission_lines sl
                                JOIN return_submissions s ON s.id = sl.submission_id AND ${ownsItsLines(sql`s`)}
                               WHERE sl.productsorder_id = p.id AND sl.return_line_item_id = p.return_line_item_id)
              -- F4-4a R3-3: a disposed row never joins a basket (admissionBasketOf).
              AND NOT EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = p.id)
              AND NOT EXISTS (SELECT 1 FROM settlement_operations o
                                JOIN return_submissions s ON s.id = o.submission_id AND s.state = 'reconciled'
                               WHERE o.state <> 'rejected' AND p.id = ANY (o.members)))`;
}

/** Every session still has what this basket draws from it (both writers' allocations counted). */
function budgetsHold(allocations: readonly FundingAllocation[]): SQL {
  const per = new Map<string, { total: number; allocated: number }>();
  for (const a of allocations) {
    const p = per.get(a.session) ?? { total: a.sessionAmountCents, allocated: 0 };
    p.allocated += a.fundedCents;
    per.set(a.session, p);
  }
  const rows = Array.from(per, ([session, p]) => ({ session, total: p.total, allocated: p.allocated }));
  return sql`NOT EXISTS (
           SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS b(session text, total integer, allocated integer)
            WHERE b.total
                  - (SELECT COALESCE(sum(d.funded_cents), 0) FROM replacement_funding_decisions d WHERE d.stripe_session_id = b.session)
                  - (SELECT COALESCE(sum(f.funded_cents), 0) FROM legacy_terms_funding f WHERE f.stripe_session_id = b.session)
                  < b.allocated)`;
}


async function writeApproval(
  cap: WriteCapability,
  input: TermsApprovalInput,
  order: Order,
  basket: Row[],
  snapshot: RowSnapshot[],
  terms: ApprovedLegacyTerms,
  allocations: FundingAllocation[],
  decisions: DecisionScope
): Promise<{ ok: true; submissionId: string } | { ok: false; reason: string }> {
  const ids = basket.map((r) => r.id).sort((a, b) => a - b);
  const approvals = terms.lines.map((l) => ({
    productsorder_id: l.productsorder_id,
    return_id: input.returnId,
    returned_cents: l.returned_cents,
    pay_cents: l.pay_cents,
    stripe_funded_cents: l.stripe_funded_cents,
    stripe_sessions: [...input.sessions],
  }));
  const funding = allocations.map((a) => ({
    productsorder_id: a.productsorderId,
    stripe_session_id: a.session,
    session_amount_cents: a.sessionAmountCents,
    funded_cents: a.fundedCents,
  }));
  // Every named session is locked (not only those drawn on): a decision about
  // any of them changes the classification that was approved.
  const sessions = Array.from(new Set([...input.sessions, ...allocations.map((a) => a.session)])).sort();
  const accepted = await recordLegacyAcceptance(cap, {
    order,
    terms,
    decidedBy: input.by,
    evidence: { terms: input.evidence, return: input.returnId },
    locks: [
      sql`SELECT pg_advisory_xact_lock(hashtext(${`legacy-order:${order.id}`}))`,
      // The parent order (Codex W4 P1-3): its return method is approved, and
      // FOR UPDATE also waits out a concurrent child insert (productsorder FK).
      sql`SELECT id FROM orders WHERE id = ${order.id} FOR UPDATE`,
      ...sessions.map(sessionLock),
      sql`SELECT id FROM productsorder WHERE order_id = ${order.id} ORDER BY id FOR UPDATE`,
    ],
    guard: sql`EXISTS (SELECT 1 FROM orders o
                        WHERE o.id = ${order.id}
                          AND o.return_method IS NOT DISTINCT FROM ${order.frozenReturnMethod ?? null}::text)
       AND ${rowsUnchanged(snapshot)}
       AND ${decisionsUnchanged(decisions)}
       AND ${noSiblingJoins(order.id, input.returnId, ids)}
       AND ${noStandingReconciliation(ids)}
       AND ${budgetsHold(allocations)}`,
    audit: sql`
      audit AS (
        INSERT INTO legacy_terms_approvals (submission_id, productsorder_id, return_id, returned_cents, pay_cents,
                                            stripe_funded_cents, stripe_sessions, approved_by, evidence)
        SELECT ins.id, a.productsorder_id, a.return_id, a.returned_cents, a.pay_cents, a.stripe_funded_cents,
               ARRAY(SELECT jsonb_array_elements_text(a.stripe_sessions)), ${input.by}, ${input.evidence}
          FROM ins, jsonb_to_recordset(${JSON.stringify(approvals)}::jsonb) AS a(
            productsorder_id integer, return_id text, returned_cents integer, pay_cents integer,
            stripe_funded_cents integer, stripe_sessions jsonb)
        RETURNING 1
      ),
      funding AS (
        INSERT INTO legacy_terms_funding (submission_id, productsorder_id, stripe_session_id, session_amount_cents,
                                          funded_cents, approved_by, evidence)
        SELECT ins.id, f.productsorder_id, f.stripe_session_id, f.session_amount_cents, f.funded_cents,
               ${input.by}, ${input.evidence}
          FROM ins, jsonb_to_recordset(${JSON.stringify(funding)}::jsonb) AS f(
            productsorder_id integer, stripe_session_id text, session_amount_cents integer, funded_cents integer)
        RETURNING 1
      )`,
    // Exact counts, asserted INSIDE the transaction: a partial write rolls back.
    select: sql`SELECT (SELECT count(*) FROM ins)::int AS n,
             assert_true((SELECT count(*) FROM ins) = 0
                         OR ((SELECT count(*) FROM lines) = ${ids.length}
                             AND (SELECT count(*) FROM audit) = ${ids.length}
                             AND (SELECT count(*) FROM funding) = ${funding.length}),
                         'legacy-terms-counts') AS counted`,
  });
  if (!accepted.ok) return { ok: false, reason: accepted.held };
  const { submissionId, result } = accepted;
  if (Number(result?.n ?? 0) !== 1) return { ok: false, reason: "legacy-not-recorded: rows changed, re-run the dry run" };
  for (const id of ids) {
    if ((await submissionOfRow(id)) !== submissionId) return { ok: false, reason: "legacy-not-recorded" };
  }
  return { ok: true, submissionId };
}

// ── the command ────────────────────────────────────────────────────────────

/**
 * W4: approve (dry) or record (`write`) the stated terms of one held legacy
 * basket. Every refusal is typed and writes nothing; the whole basket or
 * nothing.
 */
export async function approveLegacyTerms(
  cap: WriteCapability,
  args: TermsApprovalArgs,
  deps: TermsApprovalDeps,
  options: { write: boolean }
): Promise<TermsApprovalOutcome> {
  const report: string[] = [];
  const refuse = (reason: string): TermsApprovalOutcome => ({ ok: false, reason, report });

  // 1. Arguments.
  const parsed = parseTermsApprovalArgs(args);
  if (!parsed.ok) return refuse(parsed.reason);
  const input = parsed.input;
  const ids = Array.from(input.pay.keys()).sort((a, b) => a - b);

  // Order ownership of every id: the order is the credential, the ids only filters.
  const all = await db.select().from(productsOrder).where(eq(productsOrder.orderId, input.orderId));
  const owned = new Set(all.map((r) => r.id));
  for (const id of ids) if (!owned.has(id)) return refuse(`no-such-line:${id}`);

  // 3 (rev 4.3). A standing W4 approval of these rows: the identical one resumes, anything else is refused.
  const prior = await standingApprovalsOf(ids);
  if (prior.length > 0) {
    const resumed = resumeOf(input, prior);
    if (!resumed.ok) return refuse(resumed.reason);
    report.push(`already approved: submission ${resumed.submissionId} (identical terms, nothing written)`);
    return { ok: true, kind: "resumed", submissionId: resumed.submissionId, report };
  }

  // 2. Population: exactly the basket D4 holds.
  const found = await admissionBasketOf(input.orderId, ids[0]);
  if (!found.ok) return refuse(found.held);
  const { order, basket } = found;
  if (String(basket[0].return_id) !== input.returnId) return refuse(`return-mismatch: the basket is on ${basket[0].return_id}`);
  const basketIds = basket.map((r) => r.id).sort((a, b) => a - b);
  const missing = basketIds.filter((id) => !input.pay.has(id));
  const extra = ids.filter((id) => !basketIds.includes(id));
  if (missing.length > 0 || extra.length > 0) {
    return refuse(`basket-mismatch: missing ${missing.join(",") || "-"} extra ${extra.join(",") || "-"}`);
  }
  const rows = [...basket].sort((a, b) => a.id - b.id);

  // 3. Structure: admission's eligibility, its holds verbatim (one read of the return).
  const eligible = await legacyEligibility(rows);
  if (!eligible.ok) return refuse(eligible.held);

  // 4. Amounts.
  const returnedOf = new Map<number, number>();
  for (const r of rows) {
    const returned = lineTotalCents(r.price, r.quantity);
    if (returned === null) return refuse(`invalid-input:${r.id}`);
    if (input.pay.get(r.id)! > returned) return refuse(`pay-exceeds-returned:${r.id}`);
    returnedOf.set(r.id, returned);
  }
  for (const id of Array.from(input.funded.keys())) {
    if (rows.find((r) => r.id === id)?.action !== "CAMBIO") return refuse(`funded-not-exchange:${id}`);
  }

  // 6 (rev 4.3). Exchange readiness on the return read once: W4 creates an
  // obligation only on unprocessed lines of a return with no native exchange.
  const ret = eligible.value.ret;
  if (ret.hasExchangeLineItems) return refuse("native-exchange");
  const seenReturnLines = new Set<string>();
  for (const r of rows) {
    const rli = String(r.return_line_item_id);
    if (seenReturnLines.has(rli)) return refuse(`duplicate-return-line:${r.id}`);
    seenReturnLines.add(rli);
    const line = ret.returnLines.get(rli);
    if (!line || line.quantity !== r.quantity) return refuse(`return-quantity:${r.id}`);
    if (line.processedQuantity > 0) return refuse(`return-line-processed:${r.id}`);
  }

  // 5. Each exchange row's replacement exists (status printed, not required:
  // Santi approves explicitly and the stock gate still applies at admission).
  const exchangeRows = rows.filter((r) => r.action === "CAMBIO");
  const statusOf = new Map<number, string>();
  if (exchangeRows.length > 0) {
    for (const r of exchangeRows) if (!variantGid(r.new_variant_id)) return refuse(`invalid-input:${r.id}`);
    let facts: VariantFacts;
    try {
      facts = await deps.variantFacts(exchangeRows.map((r) => variantGid(r.new_variant_id)!));
    } catch (error) {
      if (error instanceof VariantFactsUnreadable) return refuse("shopify-unreadable:variant-facts");
      throw error;
    }
    for (const r of exchangeRows) {
      const f = factOf(facts, r.new_variant_id);
      if (!f || f.kind === "invalid") return refuse(`invalid-input:${r.id}`);
      if (f.kind === "absent") return refuse(`replacement-absent:${r.id}`);
      statusOf.set(r.id, f.status ?? "(no status)");
    }
  }

  // 6. Funding, from a complete Stripe listing.
  const funding = await fundingOf(input, order, exchangeRows, deps);
  if (!funding.ok) return refuse(funding.reason);

  const built = statedTerms(rows, eligible.value, input.pay, funding.funded);
  if (!built.ok) return refuse(built.held);
  const terms = built.terms;

  const snapshot = rows.map(snapshotOf);
  const digest = termsDigest({
    orderId: order.id,
    returnMethod: order.frozenReturnMethod ?? null,
    returnId: input.returnId,
    rows: snapshot,
    pay: input.pay,
    allocations: funding.allocations,
    sessions: input.sessions,
  });

  report.push(
    `order ${order.orderNumber} (id ${order.id}), return ${input.returnId}, tender ${terms.tender}, method ${order.frozenReturnMethod ?? "(none)"}`
  );
  for (const l of terms.lines) {
    const r = rows.find((x) => x.id === l.productsorder_id)!;
    const exchange = r.action === "CAMBIO";
    report.push(
      `  row ${r.id} ${r.action} ${r.variant_id}` +
        (exchange ? ` → ${variantGid(r.new_variant_id)} (${statusOf.get(r.id)})` : "") +
        ` ×${r.quantity}: returned ${l.returned_cents}, pay ${l.pay_cents}, replacement ${l.replacement_cents}` +
        (exchange
          ? `, funded ${l.stripe_funded_cents}, refundable later ${l.carried_cents + l.stripe_funded_cents}`
          : ` (the goods' value kept, nothing sent)`)
    );
  }
  const totalPay = sumCents(terms.lines.map((l) => l.pay_cents));
  report.push(
    `submission: returned ${terms.agreement.returnedValueCents}, replacement ${terms.agreement.replacementValueCents}, ` +
      `fee 0, net ${terms.agreement.netCents}, owed ${terms.agreement.owedCents} (${terms.tender}, no ×1.15), Σ pay ${totalPay}`
  );
  report.push(...funding.lines);
  // A REFERENCE only, never used: what today's valuation would say, on the
  // eligibility already read (no second read of the return).
  const reference = await legacyValuedTerms(order, rows, eligible.value, deps.reference);
  if (reference.ok) {
    report.push(
      `reference only (today's valuation, NOT used): owed ${reference.terms.agreement.owedCents}, ` +
        `fee ${reference.terms.agreement.chargedFeeCents}, net ${reference.terms.agreement.netCents}`
    );
    for (const l of reference.terms.lines) {
      report.push(`  reference row ${l.productsorder_id}: pay ${l.pay_cents}, replacement ${l.replacement_cents}`);
    }
  } else {
    report.push(`reference only (today's valuation, NOT used): held ${reference.held}`);
  }

  if (!options.write) {
    report.push(`--terms ${digest}`);
    return { ok: true, kind: "dry", digest, report };
  }
  if (input.terms !== digest) return refuse("terms-changed: re-run the dry run");
  const written = await writeApproval(cap, input, order, rows, snapshot, terms, funding.allocations, funding.decisions);
  if (!written.ok) return refuse(written.reason);
  report.push(
    `written: submission ${written.submissionId}. The ledger settles it on receipt via auto-approve, or when an operator ` +
      `settles it (dashboard settle), like any accepted submission.`
  );
  return { ok: true, kind: "written", submissionId: written.submissionId, report };
}
