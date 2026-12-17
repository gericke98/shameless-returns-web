import "server-only";
// The dashboard's settle button (F1 spec §4 `settleRow`). Wrapped by
// `adminAction`, IN ADDITION to the settlement ledger's own ownership, never
// instead of it (S2 plan L7). D3 (rule 4): the button names the SUBMISSION the
// dashboard showed the row in, and the row; the row must be a line of that
// submission — what is paid is never looked up from the row's id. One click
// admits that row, plus the whole exchange when it is one (one parcel, one
// replacement order).
import { revalidatePath } from "next/cache";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { readQuery } from "@/db/drizzle";
import { renderLineStatus, settleSubmission } from "@/lib/settlement/settle";
import { ok, refuse, type HandlerResult } from "@/lib/actionResult";
import type { AdminContext } from "@/lib/server/actions";

/** Leave the request room to answer; recovery finishes anything admitted. */
const BUDGET_MS = 45_000;

export const settleRowInput = z.strictObject({
  submissionId: z.string().uuid(),
  rowId: z.number().int().positive(),
});

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export async function settleRowHandler(
  ctx: AdminContext,
  input: z.infer<typeof settleRowInput>
): Promise<HandlerResult<{ lines: { rowId: number; status: string }[] }, "not-settleable">> {
  // The admin's credential covers any order; the row must be a line of the
  // named submission (our own database), or nothing is settled.
  const [member] = rowsOf(
    await readQuery(sql`
      SELECT s.id FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id
       WHERE sl.submission_id = ${input.submissionId} AND sl.productsorder_id = ${input.rowId}`)
  );
  if (!member) {
    console.error(`settleRow: row ${input.rowId} not settled — not a line of submission ${input.submissionId}`);
    return refuse("not-settleable");
  }
  const report = await settleSubmission(ctx.target, input.submissionId, [input.rowId], {
    deadline: Date.now() + BUDGET_MS,
    mintOrder: ctx.order,
  });
  console.log(
    `settleRow: submission ${input.submissionId}: ` +
      report.lines.map((l) => `row ${l.productsorderId} ${renderLineStatus(l.status)}`).join(", ")
  );
  revalidatePath("/", "layout");
  return ok({ lines: report.lines.map((l) => ({ rowId: l.productsorderId, status: renderLineStatus(l.status) })) });
}
