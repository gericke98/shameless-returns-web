import "server-only";
// F4-4a §5 [F4] + rev 3 S1: the ONE writer of a legacy parcel.
//
// Which Shopify returns travel in which physical parcel is a HUMAN decision
// (`parcel_decisions`, written by `registration-ops decide` from the census
// sheet) — nothing auto-links. `recordLegacyParcel(decision)` records it in ONE
// transaction, under the row locks then the parcel lock:
//   - the registration (origin legacy, carrying the decision), if new;
//   - for each decided Shopify return, one accepted legacy submission per
//     return × tender for its unsettled, unowned, undisposed rows (the terms
//     `legacyTerms` builds today), with its link (decided by the operator) and
//     its shipment;
//   - `parcel_lines` for the WHOLE manifest (the Shopify Return read by id at
//     cutover, `cutover_evidence`): unsettled rows owned by their new
//     submission, settled siblings unowned — so a refunded sibling is never lost;
//   - a `historical` reservation for every settled manifest row (it consumed
//     its received unit before the ledger, R3-1);
//   - the decided label bound to the registration (R3-8).
// Membership is checked against the manifest both ways, by return line id:
// every manifest line has exactly one row with that id and quantity, and every
// row of the order claiming that return is in the manifest. Any mismatch
// refuses the whole decision.
//
// Idempotent: a second call finds the registration (one per decision) and the
// submissions already recorded, and writes nothing new.
import { randomUUID } from "node:crypto";
import { eq, sql, type SQL } from "drizzle-orm";
import db, { readQuery, writeDb } from "@/db/drizzle";
import { getFeeTable } from "@/db/fees";
import { getProducts } from "@/db/queries";
import { orders, productsOrder } from "@/db/schema";
import type { WriteCapability } from "@/lib/server/identity";
import type { Product } from "@/types";
import {
  idListOf,
  legacySubmissionCtes,
  legacyTerms,
  noLineDisposition,
  noOwningSubmission,
  noStandingReconciliation,
  type LegacyDeps,
} from "@/lib/settlement/legacyTerms";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** What an operator decided for one physical parcel of an order. */
export type ParcelDecisionPayload = {
  /** The Shopify returns (gids) that travel in this parcel. */
  returns: string[];
  method: "CORREOS" | "AMPHORA" | "SELF";
  amphoraReturnId: string | null;
  labelId: number | null;
  locator: string | null;
  carrier: string | null;
  carrierUrl: string | null;
  /** Amphora's status from the by-id read, when there is a record. */
  status: string | null;
};

/** The manifest of one Shopify return as the cutover read it by id (`cutover_evidence`). */
export type ManifestLine = { returnLineItemId: string; quantity: number; sku: string };
export type ReturnEvidence = { orderGid: string; status: string; lines: ManifestLine[] };

export type LegacyParcelResult =
  | { ok: true; registrationId: string; submissions: string[] }
  | { ok: false; held: string };

const appDeps: LegacyDeps = { feeTable: getFeeTable, catalogue: getProducts as () => Promise<Product[]> };

/** Record an operator's decision (the census sheet row). Nothing links without one. */
export async function recordParcelDecision(
  cap: WriteCapability,
  input: { orderId: string; payload: ParcelDecisionPayload; decidedBy: string; evidence: unknown }
): Promise<string> {
  if (!input.decidedBy.trim()) throw new Error("a parcel decision names who took it");
  if (input.payload.returns.length === 0) throw new Error("a parcel decision names the Shopify returns that travel in it");
  const id = randomUUID();
  await writeDb(cap).execute(sql`
    INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
    VALUES (${id}, ${input.orderId}, ${JSON.stringify(input.payload)}::jsonb, ${input.decidedBy},
            ${JSON.stringify(input.evidence ?? null)}::jsonb)`);
  return id;
}

async function evidenceOf(gid: string): Promise<ReturnEvidence | null> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT payload FROM cutover_evidence WHERE subject_kind = 'shopify_return' AND subject_id = ${gid}`)
  );
  return row ? (row.payload as ReturnEvidence) : null;
}

/** Settled before the ledger, or by a `done` operation: the row's received unit is spent. */
async function settledRows(ids: number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const rows = rowsOf(
    await readQuery(sql`
      SELECT p.id FROM productsorder p
       WHERE p.id IN ${idListOf(ids)}
         AND (p.refunded IS TRUE
              OR EXISTS (SELECT 1 FROM settlement_operations o
                          WHERE o.state = 'done' AND p.id = ANY (o.members)))`)
  );
  return new Set(rows.map((r) => Number(r.id)));
}

export async function recordLegacyParcel(cap: WriteCapability, decisionId: string): Promise<LegacyParcelResult> {
  const [decision] = rowsOf(
    await readQuery(sql`SELECT id, order_id, payload, decided_by FROM parcel_decisions WHERE id = ${decisionId}`)
  );
  if (!decision) return { ok: false, held: "no-such-decision" };
  const orderId = String(decision.order_id);
  const payload = decision.payload as ParcelDecisionPayload;
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) return { ok: false, held: "no-order" };
  const all = await db.select().from(productsOrder).where(eq(productsOrder.orderId, orderId));

  // Membership: the manifest of every decided return, both ways.
  const manifest = new Map<number, { line: ManifestLine; returnId: string }>();
  for (const gid of payload.returns) {
    const evidence = await evidenceOf(gid);
    if (!evidence) return { ok: false, held: `no-manifest:${gid}` };
    for (const line of evidence.lines) {
      const rows = all.filter((r) => r.return_line_item_id === line.returnLineItemId);
      if (rows.length !== 1) return { ok: false, held: `manifest-mismatch:${gid}:${line.returnLineItemId}:${rows.length}-rows` };
      if (Number(rows[0].quantity) !== Number(line.quantity) || rows[0].return_id !== gid) {
        return { ok: false, held: `manifest-mismatch:${gid}:${line.returnLineItemId}:quantity-or-return` };
      }
      if (!line.sku) return { ok: false, held: `manifest-mismatch:${gid}:${line.returnLineItemId}:no-sku` };
      manifest.set(rows[0].id, { line, returnId: gid });
    }
    const claiming = all.filter((r) => r.return_id === gid);
    for (const r of claiming) {
      if (!manifest.has(r.id)) return { ok: false, held: `manifest-mismatch:${gid}:row-${r.id}-not-in-manifest` };
    }
  }
  const ids = Array.from(manifest.keys()).sort((a, b) => a - b);
  if (ids.length === 0) return { ok: false, held: "decision-names-no-rows" };
  const settled = await settledRows(ids);

  // The registration (one per decision): found again on a rerun.
  const [existing] = rowsOf(await readQuery(sql`SELECT id FROM parcel_registrations WHERE decision_id = ${decisionId}`));
  const registrationId = existing ? String(existing.id) : randomUUID();

  // Reads first (terms, what an earlier call already recorded), then every
  // write in ONE transaction.
  const submissions: string[] = [];
  const writes: SQL[] = [];
  for (const gid of payload.returns) {
    const basket = all.filter(
      (r) => manifest.get(r.id)?.returnId === gid && !settled.has(r.id) && r.confirmed === true && r.action
    );
    if (basket.length === 0) continue;
    const owned = rowsOf(
      await readQuery(sql`
        SELECT DISTINCT sl.submission_id FROM submission_lines sl
          JOIN registration_links k ON k.submission_id = sl.submission_id AND k.registration_id = ${registrationId}
         WHERE sl.productsorder_id IN ${idListOf(basket.map((r) => r.id))}`)
    );
    if (owned.length > 0) {
      submissions.push(...owned.map((o) => String(o.submission_id)));
      continue; // recorded by an earlier call
    }
    const built = await legacyTerms(order, basket, all, appDeps);
    if (!built.ok) return built;
    const submissionId = randomUUID();
    const basketIds = basket.map((r) => r.id);
    const lines = basketIds.map((po) => ({
      productsorder_id: po,
      return_line_item_id: manifest.get(po)!.line.returnLineItemId,
      sku: manifest.get(po)!.line.sku,
      quantity: manifest.get(po)!.line.quantity,
    }));
    submissions.push(submissionId);
    writes.push(sql`WITH ${legacySubmissionCtes(
      order,
      built.terms,
      "accepted",
      sql`${noOwningSubmission(basketIds)} AND ${noStandingReconciliation(basketIds)} AND ${noLineDisposition(basketIds)}`,
      submissionId
    )},
      link AS (
        INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
        SELECT ${registrationId}::uuid, ins.id, ${orderId}, ${gid}, ${String(decision.decided_by)}, ${decisionId}::uuid FROM ins
        RETURNING 1
      ),
      sh AS (
        INSERT INTO return_shipments (submission_id, order_id, method, registration_id)
        SELECT ins.id, ${orderId}, ${payload.method}, ${registrationId}::uuid FROM ins
        RETURNING 1
      ),
      pl AS (
        INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                                  shopify_return_line_item_id, sku, quantity, source)
        SELECT ${registrationId}::uuid, 'live', ${orderId}, v.productsorder_id, ins.id, v.return_line_item_id, v.sku,
               v.quantity, 'shopify_return_manifest'
          FROM ins, jsonb_to_recordset(${JSON.stringify(lines)}::jsonb)
               AS v(productsorder_id integer, return_line_item_id text, sku text, quantity integer)
        RETURNING 1
      )
    SELECT assert_true((SELECT count(*) FROM ins) = 1, ${`legacy-not-recorded:${gid}`}) AS ok`);
  }

  // Settled siblings travel in the parcel too (unowned), and their units are spent.
  const unowned = ids
    .filter((po) => settled.has(po))
    .map((po) => ({ productsorder_id: po, return_line_item_id: manifest.get(po)!.line.returnLineItemId,
                    sku: manifest.get(po)!.line.sku, quantity: manifest.get(po)!.line.quantity }));

  try {
    const results = await writeDb(cap).transact([
      sql`SELECT id FROM productsorder WHERE id IN ${idListOf(ids)} FOR UPDATE`,
      sql`
        INSERT INTO parcel_registrations (id, order_id, origin, decision_id, amphora_return_id, locator, carrier, carrier_url, status)
        VALUES (${registrationId}, ${orderId}, 'legacy', ${decisionId}, ${payload.amphoraReturnId}, ${payload.locator},
                ${payload.carrier}, ${payload.carrierUrl}, ${payload.status})
        ON CONFLICT (id) DO NOTHING`,
      sql`SELECT id FROM parcel_registrations WHERE id = ${registrationId} AND decision_id = ${decisionId} FOR UPDATE`,
      ...writes,
      sql`
        INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                                  shopify_return_line_item_id, sku, quantity, source)
        SELECT ${registrationId}::uuid, 'live', ${orderId}, v.productsorder_id, NULL, v.return_line_item_id, v.sku, v.quantity,
               'shopify_return_manifest'
          FROM jsonb_to_recordset(${JSON.stringify(unowned)}::jsonb)
               AS v(productsorder_id integer, return_line_item_id text, sku text, quantity integer)
        ON CONFLICT (registration_id, productsorder_id) DO NOTHING`,
      sql`
        INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
        SELECT v.productsorder_id, ${registrationId}::uuid, ${orderId}, v.sku, v.quantity, 'historical', ${String(decision.decided_by)}
          FROM jsonb_to_recordset(${JSON.stringify(unowned)}::jsonb)
               AS v(productsorder_id integer, sku text, quantity integer)
        ON CONFLICT (productsorder_id) DO NOTHING`,
      payload.labelId !== null
        ? sql`UPDATE return_labels SET registration_id = ${registrationId}
               WHERE id = ${payload.labelId} AND order_id = ${orderId} AND registration_id IS NULL`
        : sql`SELECT 1`,
    ]);
    void results;
  } catch (error: any) {
    // A basket's guard refused (owned, reconciled or disposed meanwhile): the
    // statement raised, so NOTHING of this decision was written.
    const pg = error?.cause?.code ? error.cause : error;
    if (pg?.code === "RG001") return { ok: false, held: String(pg.message) };
    const code = error?.code ?? error?.cause?.code;
    const constraint = error?.constraint ?? error?.cause?.constraint;
    if (code === "23505" && constraint === "submission_lines_one_holder") return { ok: false, held: "line-held-by-another-submission" };
    if (code === "23505" && constraint === "parcel_lines_one_live_parcel") return { ok: false, held: "row-in-another-live-parcel" };
    if (code === "23505" || code === "23503") return { ok: false, held: `registration-contended:${constraint ?? code}` };
    throw error;
  }
  return { ok: true, registrationId, submissions };
}

/** The live parcel a row travels in, and the decision behind it (null: none). */
export async function liveParcelOfRow(productsorderId: number): Promise<{ registrationId: string; decisionId: string | null } | null> {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT r.id, r.decision_id FROM parcel_lines l
        JOIN parcel_registrations r ON r.id = l.registration_id
       WHERE l.productsorder_id = ${productsorderId} AND l.registration_state = 'live'`)
  );
  return row ? { registrationId: String(row.id), decisionId: row.decision_id ? String(row.decision_id) : null } : null;
}
