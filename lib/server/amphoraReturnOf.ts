import "server-only";
// The Amphora return behind a submission, as STORED — never derived (F7,
// incident #313313, 2026-12-02). Amphora's return ids are not derivable from
// the order: in one month most API creates were `SHP <order id>` and some were
// `RET <n>`. Cancelling `SHP <order id>` for a return Amphora had issued as
// `RET 179614317731942304` 404'd, the RET stayed PENDING, and the customer's
// resubmission was refused ("Already exists one return with this id").
//
// The id Amphora answered is written by the lifecycle's amphora_create
// (`return_shipments.amphora_return_id`, providers/amphoraCreate.ts
// `onConfirmed`). What else the data says when there is none:
//   - `none`: a SELF shipment whose amphora_create never created anything —
//     still undispatched, or ended refused / rejected / operator-rejected —
//     so there is nothing at Amphora to act on;
//   - `missing`: anything else (no shipment recorded, a create whose outcome
//     is unknown or in flight, a confirmed create with no stored id). Not a
//     reason to guess an id: the caller refuses and alerts.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { VerifiedOrderId } from "@/lib/server/identity";

export type StoredAmphoraReturn =
  | { kind: "stored"; returnId: string }
  | { kind: "none"; why: string }
  | { kind: "missing"; why: string };

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** amphora_create states that prove nothing was created at Amphora. */
const NEVER_CREATED = new Set(["undispatched", "refused", "rejected"]);

/** The stored Amphora return of each of `submissionIds` (all of order `orderId`), by submission id. */
export async function storedAmphoraReturns(
  orderId: VerifiedOrderId,
  submissionIds: readonly string[]
): Promise<Map<string, StoredAmphoraReturn>> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT s.id AS submission_id, sh.id AS shipment_id, sh.method, sh.amphora_return_id,
             e.state AS create_state, e.resolution AS create_resolution
        FROM return_submissions s
        LEFT JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
        LEFT JOIN shipment_effects e ON e.shipment_id = sh.id AND e.kind = 'amphora_create'
       WHERE s.order_id = ${orderId}
         AND s.id IN (SELECT (jsonb_array_elements_text(${JSON.stringify(submissionIds)}::jsonb))::uuid)`)
  );
  const bySubmission = new Map<string, any[]>();
  for (const r of rows) bySubmission.set(String(r.submission_id), [...(bySubmission.get(String(r.submission_id)) ?? []), r]);

  const out = new Map<string, StoredAmphoraReturn>();
  for (const id of submissionIds) {
    const found = bySubmission.get(id) ?? [];
    if (found.length === 0) {
      out.set(id, { kind: "missing", why: `submission ${id} is not order ${orderId}'s` });
      continue;
    }
    if (found.length > 1) {
      out.set(id, { kind: "missing", why: `submission ${id} has ${found.length} shipment/create records` });
      continue;
    }
    const [r] = found;
    if (r.shipment_id === null) {
      out.set(id, { kind: "missing", why: `submission ${id} has no shipment recorded (submitted before the lifecycle)` });
    } else if (r.amphora_return_id) {
      out.set(id, { kind: "stored", returnId: String(r.amphora_return_id) });
    } else if (
      r.method === "SELF" &&
      (NEVER_CREATED.has(String(r.create_state)) || (r.create_state === "resolved" && r.create_resolution === "rejected"))
    ) {
      out.set(id, { kind: "none", why: `SELF shipment ${r.shipment_id}: amphora_create is ${r.create_state}${r.create_resolution ? `/${r.create_resolution}` : ""}` });
    } else {
      out.set(id, {
        kind: "missing",
        why:
          `shipment ${r.shipment_id} (${r.method}) stores no Amphora return id; amphora_create is ` +
          `${r.create_state ?? "not planned"}${r.create_resolution ? `/${r.create_resolution}` : ""}`,
      });
    }
  }
  return out;
}

/**
 * Gap b: the submission and order whose shipment STORED this Amphora return id
 * (exact match on `return_shipments.amphora_return_id`, UNIQUE). Null when no
 * shipment stores it — the caller treats that as an orphan, never as a reason
 * to parse an order id out of the return id or match by order name.
 */
export async function shipmentOfAmphoraReturn(
  returnId: string
): Promise<{ submissionId: string; orderId: string } | null> {
  if (returnId === "") return null;
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT sh.submission_id, sh.order_id FROM return_shipments sh
       WHERE sh.amphora_return_id = ${returnId}`)
  );
  return row ? { submissionId: String(row.submission_id), orderId: String(row.order_id) } : null;
}
