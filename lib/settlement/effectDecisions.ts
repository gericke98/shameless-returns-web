// S3 (Codex #1, #5): a human's decision about ONE historical effect, by its
// stable id (reconciliation_effect_decisions, drizzle/0011) — a Shopify
// Refund gid that moved money and names no line, or a paid pre-S1 Stripe
// Checkout Session id that names no order. `binds` attributes it to one
// productsorder line; `excludes` says it paid no reconciled line. One
// decision per effect, ever: a second is refused, never overwritten.
//
// Also the ledger's own records of effects: every done operation's
// effect_ref and the lines it covered. Both feed the classifier's identity
// (lib/settlement/reconcile.ts `sharedIdentity`).
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import type { EffectDecision } from "./reconcile";
import { sessionLock } from "./stripeSessionLock";
import { settlementEligible } from "@/lib/submissionStates";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type EffectDecisionInput = {
  effectId: string;
  verdict: "binds" | "excludes";
  productsorderId: number | null;
  by: string;
  evidence: string;
};

export function effectDecisionProblem(d: EffectDecisionInput): string | null {
  if (!d.effectId.trim()) return "the effect id is required";
  if (d.verdict !== "binds" && d.verdict !== "excludes") return "verdict must be binds or excludes";
  if (d.verdict === "binds" && !(Number.isInteger(d.productsorderId) && Number(d.productsorderId) > 0)) {
    return "binds needs the productsorder line it paid";
  }
  if (d.verdict === "excludes" && d.productsorderId !== null) return "excludes names no line";
  if (!d.by.trim()) return "who decided is required";
  if (!d.evidence.trim()) return "the evidence is required";
  return null;
}

/**
 * Record it, once. A bound line must exist and be confirmed.
 *
 * It never contradicts a W4 funding approval (plan 2026-12-15 rev 4.3 #5,
 * Codex W4 P1-2): under the effect's session lock (lib/settlement/
 * stripeSessionLock.ts, the lock W4's writer takes for every session it
 * names) and the bound line's row lock (W4 locks the order's rows FOR
 * UPDATE), it refuses
 *   - `excludes` of a session W4 allocated funding from;
 *   - `binds` of a session W4 allocated to a DIFFERENT line;
 *   - `binds` of a session to a line whose standing W4 approval did not name
 *     that session (the approval stated the line's complete paid set).
 */
export async function decideEffect(cap: WriteCapability, d: EffectDecisionInput): Promise<{ ok: true } | { ok: false; reason: string }> {
  const problem = effectDecisionProblem(d);
  if (problem) return { ok: false, reason: problem };
  const [, , written] = await writeDb(cap).transact([
    sessionLock(d.effectId),
    sql`SELECT id FROM productsorder WHERE id = ${d.productsorderId}::int FOR SHARE`,
    sql`
      WITH contradicted AS (
        SELECT 1 FROM legacy_terms_funding f
         WHERE f.stripe_session_id = ${d.effectId}
           AND (${d.verdict} = 'excludes' OR f.productsorder_id <> ${d.productsorderId}::int)
        UNION ALL
        SELECT 1 FROM legacy_terms_approvals a
          JOIN return_submissions s ON s.id = a.submission_id AND ${settlementEligible(sql`s`)}
         WHERE ${d.verdict} = 'binds'
           AND a.productsorder_id = ${d.productsorderId}::int
           AND NOT (${d.effectId} = ANY (a.stripe_sessions))
      ),
      ins AS (
        INSERT INTO reconciliation_effect_decisions (effect_id, verdict, productsorder_id, decided_by, evidence)
        SELECT ${d.effectId}, ${d.verdict}, ${d.productsorderId}::int, ${d.by}, ${d.evidence}
         WHERE (${d.verdict} = 'excludes'
                OR EXISTS (SELECT 1 FROM productsorder p WHERE p.id = ${d.productsorderId}::int AND p.confirmed = true))
           AND NOT EXISTS (SELECT 1 FROM contradicted)
        ON CONFLICT (effect_id) DO NOTHING
        RETURNING effect_id
      )
      SELECT (SELECT count(*) FROM ins)::int AS n, EXISTS (SELECT 1 FROM contradicted) AS contradicted`,
  ]);
  const row = (written ?? [])[0];
  if (Number(row?.n ?? 0) === 1) return { ok: true };
  if (row?.contradicted === true || row?.contradicted === "t") {
    return { ok: false, reason: "contradicts a W4 approval's funding of this session or line: an operator resolves that approval first" };
  }
  return { ok: false, reason: "already decided, or the bound line is not a confirmed productsorder line" };
}

/** Every recorded decision, by effect id. */
export async function effectDecisions(): Promise<Map<string, EffectDecision>> {
  const rows = rowsOf(
    await readQuery(sql`SELECT effect_id, verdict, productsorder_id FROM reconciliation_effect_decisions`)
  );
  return new Map(
    rows.map((r) => [
      String(r.effect_id),
      {
        verdict: r.verdict === "binds" ? ("binds" as const) : ("excludes" as const),
        productsorderId: r.productsorder_id === null ? null : Number(r.productsorder_id),
      },
    ])
  );
}

/** Effect id → the lines a DONE operation recorded it for. */
export async function recordedEffects(): Promise<Map<string, number[]>> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT o.effect_ref, m.po
        FROM settlement_operations o CROSS JOIN LATERAL unnest(o.members) AS m(po)
       WHERE o.state = 'done' AND o.effect_ref IS NOT NULL`)
  );
  const out = new Map<string, number[]>();
  for (const r of rows) {
    const k = String(r.effect_ref);
    (out.get(k) ?? out.set(k, []).get(k)!).push(Number(r.po));
  }
  return out;
}
