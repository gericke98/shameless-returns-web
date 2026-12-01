import "server-only";
// A human decides an effect the lifecycle could not (F4 plan rev 4 R3).
//
// Only an `unknown` effect is decided here: the lifecycle sent something and
// cannot tell whether it happened. The operator looks at the provider and
// records what is true, with their name and what they saw:
//   --confirmed <external id>  it happened; the next run adopts it (reads the
//                              provider by that id, writes what a dispatch would)
//   --rejected                 it did not happen and must not be retried
//   --redispatch               provably never happened: the effect goes back to
//                              undispatched and the next run sends it
// Every decision keeps the frozen request and the earlier evidence, and adds
// the operator's. Lifecycle recovery restarts the run afterwards (R1).
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget } from "@/lib/server/identity";

export type EffectDecision =
  | { verb: "confirmed"; externalId: string; by: string; evidence: string }
  | { verb: "rejected"; by: string; evidence: string }
  | { verb: "redispatch"; by: string; evidence: string };

export type ResolveEffectResult =
  | { ok: true; written: boolean; summary: string }
  | { ok: false; reason: string };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveEffect(
  job: SystemTarget,
  effectId: string,
  decision: EffectDecision,
  opts: { write: boolean }
): Promise<ResolveEffectResult> {
  if (!UUID.test(effectId)) return { ok: false, reason: `not an effect id: ${effectId}` };
  if (!decision.by.trim()) return { ok: false, reason: "--by is required: who decided" };
  if (!decision.evidence.trim()) return { ok: false, reason: "--evidence is required: what you saw" };
  if (decision.verb === "confirmed" && !decision.externalId.trim()) {
    return { ok: false, reason: "--confirmed takes the provider's id for the thing" };
  }

  const [row] = rowsOf(
    await readQuery(sql`
      SELECT e.id, e.kind, e.command_key, e.state, e.request, e.last_error, sh.submission_id, sh.order_id
        FROM shipment_effects e JOIN return_shipments sh ON sh.id = e.shipment_id
       WHERE e.id = ${effectId}`)
  );
  if (!row) return { ok: false, reason: `no effect ${effectId}` };
  if (row.state !== "unknown") return { ok: false, reason: `effect ${effectId} is ${row.state}, not unknown` };

  const record = JSON.stringify({
    decision: decision.verb,
    by: decision.by,
    evidence: decision.evidence,
    at: new Date().toISOString(),
    previous: { last_error: row.last_error },
  });
  const summary = [
    `Effect ${effectId}: ${row.kind}${row.command_key ? ` (${row.command_key})` : ""}`,
    `  order ${row.order_id}, submission ${row.submission_id}`,
    `  request: ${JSON.stringify(row.request)}`,
    `  decision: ${decision.verb}${decision.verb === "confirmed" ? ` ${decision.externalId}` : ""} by ${decision.by}`,
    `  evidence: ${decision.evidence}`,
  ].join("\n");
  if (!opts.write) return { ok: true, written: false, summary };

  const statement =
    decision.verb === "redispatch"
      ? sql`
          UPDATE shipment_effects
             SET state = 'undispatched', claim_token = NULL, generation = NULL, request = NULL,
                 dispatched_at = NULL, outcome_at = NULL, external_id = NULL,
                 resolution = 'redispatch', resolved_by = ${decision.by}, resolved_at = now(),
                 last_error = NULL,
                 evidence = jsonb_build_object('operator', ${record}::jsonb, 'redispatched_request', request,
                                               'before', evidence)
           WHERE id = ${effectId} AND state = 'unknown'
          RETURNING id`
      : sql`
          UPDATE shipment_effects
             SET state = 'resolved', resolution = ${decision.verb},
                 external_id = ${decision.verb === "confirmed" ? decision.externalId : null},
                 resolved_by = ${decision.by}, resolved_at = now(),
                 evidence = jsonb_build_object('operator', ${record}::jsonb, 'before', evidence)
           WHERE id = ${effectId} AND state = 'unknown'
          RETURNING id`;
  const written = rowsOf(await writeDb(job).execute(statement)).length === 1;
  if (!written) return { ok: false, reason: `effect ${effectId} changed while deciding; read it again` };
  return { ok: true, written: true, summary };
}
