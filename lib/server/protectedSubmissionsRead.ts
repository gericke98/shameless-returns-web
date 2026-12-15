import "server-only";
// Review F2: reads one --protected entry by its own ids (submission, hold,
// line membership and refunded flags, and admission's answer), never through
// the outstanding-order query. Read-only: SELECTs and prepareAdmission.

import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { getHold, loadSubmission } from "@/lib/settlement/ledger";
import { prepareAdmission } from "@/lib/settlement/admission";
import type { LegacyDeps } from "@/lib/settlement/legacyTerms";
import type { ProtectedEntry, ProtectedEvidence } from "./protectedSubmissions";

export async function readProtectedEvidence(entry: ProtectedEntry, deps: LegacyDeps): Promise<ProtectedEvidence> {
  const loaded = await loadSubmission(entry.submissionId);
  const hold = entry.expectedHoldId ? await getHold(entry.expectedHoldId) : null;
  const lineIds = loaded ? loaded.lines.map((l) => l.productsorderId) : [];
  const refunded = new Map<number, boolean | null>();
  if (lineIds.length) {
    const rows = (
      await readQuery(sql`
        SELECT id, refunded FROM productsorder
         WHERE id IN (SELECT (jsonb_array_elements_text(${JSON.stringify(lineIds)}::jsonb))::int)`)
    ).rows as Array<{ id: number; refunded: boolean | null }>;
    for (const r of rows) refunded.set(Number(r.id), r.refunded);
  }
  const prepared = loaded ? await prepareAdmission({ kind: "persisted", submissionId: entry.submissionId }, lineIds, deps) : null;
  return {
    submission: loaded
      ? { id: loaded.submission.id, orderId: loaded.submission.orderId, state: loaded.submission.state, holder: loaded.submission.holder }
      : null,
    hold: hold
      ? {
          id: hold.id,
          submissionId: hold.submissionId,
          cause: hold.cause,
          resolution: hold.resolution,
          resolvedAt: hold.resolvedAt ? hold.resolvedAt.toISOString() : null,
          takenAt: hold.takenAt ? hold.takenAt.toISOString() : null,
        }
      : null,
    lines: lineIds.map((id) => ({ productsorderId: id, refunded: refunded.has(id) ? refunded.get(id)! : null })),
    admission: prepared
      ? { kind: prepared.kind, holdId: prepared.kind === "held" ? prepared.holdId : null, reason: prepared.kind === "held" ? prepared.reason : null }
      : null,
  };
}
