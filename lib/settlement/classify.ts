// THE classification of an order's gate-eligible rows (plan 2026-12-15 rev
// 4.5 F1): each row is `owned` by its accepted submission or `held` for the
// reason `submissionForRow` gives — nothing else decides it.
//
// The armed and unarmed auto-approve runs (app/api/cron/auto-approve/
// route.ts) and the preview (lib/server/autoApprovePreview.ts) call it for
// EVERY order before any cap is applied, so a held row never takes a place
// under the cap and every hold is known — and, when armed, alerted — in the
// run that met it, whichever order filled the cap first.
//
// Read-only. NOT "use server".
import type { VerifiedOrderId } from "@/lib/server/identity";
import { submissionForRow } from "./legacy";

/** Gate-eligible rows by who owns them: an accepted submission, or the hold that keeps them. */
export type RowClassification = {
  owned: Array<{ id: number; submissionId: string }>;
  held: Array<{ id: number; held: string }>;
};

/** Each of `rowIds` (in the order given) owned or held. A row two accepted submissions claim throws (an order error). */
export async function classifyRows(orderId: VerifiedOrderId, rowIds: readonly number[]): Promise<RowClassification> {
  const out: RowClassification = { owned: [], held: [] };
  for (const id of rowIds) {
    const found = await submissionForRow(orderId, id);
    if (found.ok) out.owned.push({ id, submissionId: found.submissionId });
    else out.held.push({ id, held: found.held });
  }
  return out;
}
