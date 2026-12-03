import "server-only";
// The data `/success?submission=<id>` presents (lib/successPresentation.ts),
// read for ONE submission of the portal session's order: the pair
// (session order, submission id) must match, as in `submissionOf`. A read
// only — no capability is minted (lib/server/identity.ts allows `fromSession`
// to customerAction alone), and nothing here writes.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { SuccessInput } from "@/lib/successPresentation";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function successInputOf(sessionOrderId: string, submissionId: string): Promise<SuccessInput | null> {
  if (!UUID.test(submissionId)) return null;
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT s.state, s.return_method, r.locator, r.carrier, r.carrier_url,
             EXISTS (SELECT 1 FROM return_labels l WHERE l.registration_id = r.id) AS label_stored,
             COALESCE((SELECT json_agg(json_build_object('kind', e.kind, 'seq', e.seq, 'state', e.state,
                                                         'resolution', e.resolution))
                         FROM shipment_effects e WHERE e.shipment_id = sh.id), '[]'::json) AS effects
        FROM return_submissions s
        LEFT JOIN return_shipments sh ON sh.submission_id = s.id AND sh.order_id = s.order_id
        LEFT JOIN parcel_registrations r ON r.id = sh.registration_id
       WHERE s.id = ${submissionId} AND s.order_id = ${sessionOrderId}`)
  );
  if (!row) return null;
  const effects = typeof row.effects === "string" ? JSON.parse(row.effects) : row.effects ?? [];
  const locator = row.locator ? String(row.locator).trim() : "";
  return {
    state: String(row.state),
    method: String(row.return_method),
    effects: effects.map((e: any) => ({
      kind: String(e.kind),
      seq: e.seq === null || e.seq === undefined ? null : Number(e.seq),
      state: String(e.state),
      resolution: e.resolution ?? null,
    })),
    labelStored: row.label_stored === true || row.label_stored === "t",
    tracking: locator
      ? { locator, carrier: row.carrier ? String(row.carrier) : null, carrierUrl: row.carrier_url ? String(row.carrier_url) : null }
      : null,
  };
}
