import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/db/schema";
import { runbookMigrations } from "@/lib/cutover/runbook";
import { buildMainDatabase, runMigration } from "./support/mainDatabase";
import { pgliteTransactions } from "./support/settlementDb";
import { sys } from "./support/verified";

// Codex r2 B8: the sequence production runs, from MAIN's own database to the
// final gate, each step on the schema it meets — 0016a, 0016b, 0016c (main's
// merged pickup schema, live before F4: appendix D of
// docs/superpowers/plans/2026-12-23-f4-pickup-integration.md), the preflight,
// the stray gate, 0017/0018, then the early census, the decision and the
// membership import on 0018's schema, then every later migration and the
// residual acceptance. Shopify and Amphora are fakes at
// their module boundaries; every statement and migration file is real.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let pg: PGlite;
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return drizzle(pg, { schema });
    },
    transact: (s: any[]) => pgliteTransactions(pg).transact(s as any),
    readQuery: (s: any) => pgliteTransactions(pg).readQuery(s),
  } as any)
);
const ORDER = "100";
const RETURN = "gid://shopify/Return/1";
const rli = (id: number) => `gid://shopify/ReturnLineItem/${id}`;
const manifest = [1, 2, 3].map((id) => ({ returnLineItemId: rli(id), quantity: 1, sku: `SKU-${id}` }));
vi.mock("@/lib/settlement/facts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settlement/facts")>()),
  readReturnFacts: async (returnGid: string) => ({
    ok: true as const,
    value: {
      returnGid, status: "OPEN", hasExchangeLineItems: false,
      returnLines: new Map(manifest.map((l) => [l.returnLineItemId, { quantity: 1, processedQuantity: 1 }])),
      reverseByFulfillment: new Map(),
      fulfillmentByReturnLine: new Map([1, 2, 3].map((id) => [rli(id), `gid://shopify/FulfillmentLineItem/${id}`])),
      orderGid: `gid://shopify/Order/${ORDER}`, customerGid: null, presentment: null,
    },
  }),
}));
/** Shopify's SKUs: variant 82 has one, 83 authoritatively has none. */
const skus = vi.hoisted(() => ({ unreadable: false }));
vi.mock("@/lib/lifecycle/variantSkus", () => ({
  variantSkus: async () => ({ "82": "SKU-82", "83": null }),
  readVariantSkus: async () => (skus.unreadable ? { ok: false as const, error: "HTTP 502" } : { ok: true as const, skus: { "82": "SKU-82", "83": null } }),
}));
const providers = {
  orderReturns: async () => ({ ok: true as const, returns: [{ id: RETURN, status: "OPEN", lines: manifest }] }),
  amphoraByOrderNames: async () => [record],
  amphoraByIds: async () => [record],
  paymentIntent: async () => ({ ok: false as const, error: "none" }),
} as any;
const record = { id: "RET 100", order_id: `SHP ${ORDER}`, external_id: ORDER, name: "#100", internal_status: "RECEIVED", items: [] };

const q = async (text: string, params: any[] = []) => (await pg.query<any>(text, params)).rows;
const AGREED = "00000000-0000-4000-8000-000000000001";
const DECISION = "00000000-0000-4000-8000-0000000000d1";
const migrate = async (from: string, through: string) => {
  const files = runbookMigrations();
  for (const f of files.slice(files.findIndex((x) => x.startsWith(from)), files.findIndex((x) => x.startsWith(through)) + 1)) await runMigration(pg, `drizzle/${f}`);
};
const cutover = () => import("@/lib/parcels/cutover");

/** main's live pickup data, one row in every 0016c table, before the cutover. */
async function seedPickup() {
  const id = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`;
  await pg.exec(`
    INSERT INTO pickup_policy (id, open_from, set_by) VALUES (1, '2026-12-21T00:00:00Z', 'santi');
    INSERT INTO pickup_standing_approvals (id, granted_by) VALUES ('${id(1)}', 'santi');
    INSERT INTO outbound_orders (amphora_order_id, shopify_order_id, order_name, carrier, carrier_number, carrier_url, stage)
      VALUES ('SHP 900', '900', '#900', 'Correos', 'PQ1', 'https://track/PQ1', 'open');
    INSERT INTO outbound_carrier_refs (amphora_order_id, kind, reference) VALUES ('SHP 900', 'amphora_carrier_number', 'PQ1');
    INSERT INTO reader_runs (id, madrid_date, reader_id) VALUES ('${id(2)}', '2026-12-22', 'mac');
    INSERT INTO reader_run_items (run_id, amphora_order_id, carrier, carrier_url, outcome) VALUES ('${id(2)}', 'SHP 900', 'Correos', 'https://track/PQ1', 'observed');
    INSERT INTO reader_nonces (nonce) VALUES ('n-1');
    INSERT INTO parcel_observations (id, amphora_order_id, run_id, carrier, payload, payload_hash)
      VALUES ('${id(3)}', 'SHP 900', '${id(2)}', 'Correos', '{"state":"at_pickup_point"}', 'h1');
    INSERT INTO parcel_state (amphora_order_id, reading, evidence_hash, observed_on, observation_id)
      VALUES ('SHP 900', '{"state":"at_pickup_point"}', 'h1', '2026-12-22', '${id(3)}');
    INSERT INTO pickup_entitlements (id, amphora_order_id, purpose) VALUES ('${id(4)}', 'SHP 900', 'first');
    INSERT INTO pickup_proposals (id, entitlement_id, evidence_version, recipient, locale, content, content_hash, carrier_url, send_on, state, standing_approval_id, approved_at)
      VALUES ('${id(5)}', '${id(4)}', 1, 'a@example.com', 'es', '{}', 'c1', 'https://track/PQ1', '2026-12-22', 'approved', '${id(1)}', now());
    INSERT INTO pickup_attempts (id, proposal_id, owner, lease_gen, outcome) VALUES ('${id(6)}', '${id(5)}', '${id(7)}', 1, 'expired');
    INSERT INTO parcel_reviews (id, amphora_order_id, reason) VALUES ('${id(8)}', 'SHP 900', 'carrier-unknown');
  `);
}
/** Every 0016c table's rows, as text: what the cutover must leave untouched. */
async function pickupRows() {
  const { PICKUP_0016C_TABLES } = await import("@/lib/cutover/preflight");
  const out: Record<string, string[]> = {};
  for (const t of PICKUP_0016C_TABLES) out[t] = (await q(`SELECT t::text AS r FROM ${t} t ORDER BY 1`)).map((r) => r.r);
  return out;
}
/** The residual census as the script records it: the whole population, the exchange rows admitted. */
async function census() {
  const c = await cutover();
  const { censusFactsOf } = await import("./support/decisions");
  const rows = [];
  for (const p of await c.residualPopulationRows()) {
    rows.push({ ...p, admits: true, basis: "unpaid" as const, capCents: 5000, cls: "unpaid", reason: null, facts: await censusFactsOf(q, p.productsorderId) });
  }
  expect(rows.map((r) => r.productsorderId)).toEqual([2, 3]);
  const run = await c.recordResidualCensusRun(sys as any, { operator: "santi", orderId: null }, rows);
  expect(await c.publishResidualCensus(sys as any, run)).toEqual({ ok: true });
  return run;
}

beforeAll(async () => {
  pg = await buildMainDatabase();
  // main's data: row 1 owned by an accepted legacy agreement; rows 2 and 3
  // exchanges settled (refunded) before any submission existed — residuals.
  await q(`INSERT INTO orders (id, order_number, return_method) VALUES ($1, '#100', 'AMPHORA')`, [ORDER]);
  for (const [id, action, replacement] of [[1, "DEVOLUCIÓN", null], [2, "CAMBIO", "82"], [3, "CAMBIO", "83"]] as const) {
    await q(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed, action,
         confirmed, return_id, return_line_item_id, refunded, credit, new_variant_id)
       VALUES ($1, $2, $3, 'p', 't', 'M', 'v', '50.00', 1, $4, $5, true, $6, $7, $8, false, $9)`,
      [id, ORDER, `li-${id}`, action === "CAMBIO", action, RETURN, rli(id), id !== 1, replacement && `gid://shopify/ProductVariant/${replacement}`]
    );
  }
  await q(
    `INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents, charged_fee_cents,
       returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
     VALUES ($1, $2, 'accepted', 'legacy', 'refund', 'LEGACY', 500, 0, 500, 5000, 0, 4500, 0, 0, 4500, 0, now())`,
    [AGREED, ORDER]
  );
  await q(
    `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action, returned_cents, replacement_cents,
       pay_cents, stripe_funded_cents, fulfillment_line_item_id, return_line_item_id)
     VALUES ($1, 1, 'li-1', 1, 'DEVOLUCIÓN', 5000, 0, 4500, 0, 'gid://shopify/FulfillmentLineItem/1', $2)`,
    [AGREED, rli(1)]
  );
}, 60_000);

describe("the cutover from main's database to the final gate (Codex r2 B8)", () => {
  it("each step runs on the schema it meets, and the residual acceptance closes the last gap", async () => {
    const { preflight } = await import("@/lib/cutover/preflight");
    await runMigration(pg, "drizzle/0016a_submission_cancel_audit.sql");
    // verify-0016b, before 0016b: blocked by name; 0016b alone is not main's
    // merged baseline (0016c-schema names every pickup fact); after 0016c every
    // check passes on main's own rows.
    expect((await preflight()).pass).toBe(false);
    await runMigration(pg, "drizzle/0016b_legacy_terms_approvals.sql");
    const without = await preflight();
    expect(without.pass).toBe(false);
    expect(without.checks.filter((c) => c.problems.length > 0).map((c) => c.id)).toEqual(["0016c-schema"]);
    await runMigration(pg, "drizzle/0016c_outbound_pickup.sql");
    await seedPickup();
    const pickupBefore = await pickupRows();
    expect(Object.values(pickupBefore).every((rows) => rows.length === 1)).toBe(true);
    expect(await preflight()).toMatchObject({ pass: true });
    const { strayGate } = await import("@/lib/cutover/strayGate");
    expect(await strayGate({ signedBy: "santi", evidence: "e", dispositions: [] })).toMatchObject({ pass: true, census: [] });

    // 0017, 0018: capture → early census → decide → record → cutoff check, on 0018's schema.
    await migrate("0017", "0018");
    expect((await q(`SELECT to_regclass('amphora_stock_holds') AS t`))[0].t).toBeNull();
    const c = await cutover();
    expect(await c.runRegistrationImport(sys as any, providers, { write: true })).toMatchObject({ ok: true, capture: { captured: 1, failed: [] } });
    const early = await census();
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    await recordParcelDecision(sys as any, {
      decisionId: DECISION, orderId: ORDER, payload: { returns: [RETURN], method: "AMPHORA", amphoraReturnId: "RET 100", labelId: null },
      decidedBy: "santi", censusRunId: early, evidence: {},
    });
    const recorded = await c.runRegistrationRecord(sys as any, { write: true });
    expect(recorded.postconditions).toEqual({ b: [], c: [], d: [], e: [], f: [], g: [], h: [] });
    expect(recorded.ok).toBe(true);
    // Membership only: three lines, the agreed one owned, the residual ones not; no submission created.
    expect(await q(`SELECT productsorder_id AS po, submission_id::text AS owner FROM parcel_lines ORDER BY 1`)).toEqual([
      { po: 1, owner: AGREED }, { po: 2, owner: null }, { po: 3, owner: null },
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 1 }]);
    expect((await c.runEvidenceVerify(providers, {})).ok).toBe(true);

    await migrate("0019", "0023");
    expect(await c.bindLegacyPayment(sys as any, { orderId: ORDER, submissionId: AGREED, payment: "free", by: "santi", evidence: {} })).toMatchObject({ ok: true });
    await migrate("0024", runbookMigrations().at(-1)!.slice(0, 4));

    // residual-decisions on the final schema: a new run, then Santi's approval of both rows.
    const run = await census();
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const approve = () =>
      recordApprovedLegacySubmission(
        sys as any,
        [2, 3].map((id) => ({ productsorderId: id, basis: "unpaid" as const, amountCents: 1000, capCents: 5000, approvedBy: "santi", censusRunId: run }))
      );
    // R2-1 / R5-2a: a SKU read that could not answer holds the acceptance; nothing is written.
    skus.unreadable = true;
    expect(await approve()).toEqual({ ok: false, held: "replacement-skus-unreadable:HTTP 502" });
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 1 }]);
    skus.unreadable = false;
    const approved = await approve();
    expect(approved).toEqual({ ok: true, submissionId: expect.any(String) });
    const residual = (approved as { submissionId: string }).submissionId;
    expect(await q(`SELECT productsorder_id AS po, submission_id::text AS owner FROM parcel_lines ORDER BY 1`)).toEqual([
      { po: 1, owner: AGREED }, { po: 2, owner: residual }, { po: 3, owner: residual },
    ]);
    // Rev 4.6 S1: approved terms carry returned − pay.
    expect(await q(`SELECT productsorder_id AS po, carried_cents FROM submission_lines WHERE submission_id = $1 ORDER BY 1`, [residual])).toEqual([
      { po: 2, carried_cents: 4000 }, { po: 3, carried_cents: 4000 },
    ]);
    // R2-1: settled exchange lines need no unit, so none is held; the replacement with no SKU is alerted in the same transaction.
    expect(await q(`SELECT productsorder_id AS po FROM amphora_stock_holds`)).toEqual([]);
    expect(await q(`SELECT dedupe_key FROM ops_alerts WHERE dedupe_key LIKE 'stock-hold-no-sku:%'`)).toEqual([{ dedupe_key: `stock-hold-no-sku:${ORDER}:3` }]);

    // residual-payments, then every postcondition.
    expect((await c.checkFinal()).postconditions.j).toEqual([{ problem: "paid-state submission with no payment and not free", id: residual }]);
    expect(await c.bindLegacyPayment(sys as any, { orderId: ORDER, submissionId: residual, payment: "free", by: "santi", evidence: {} })).toMatchObject({ ok: true });
    const final = await c.checkFinal();
    expect(Object.entries(final.postconditions).filter(([, rows]) => rows.length > 0)).toEqual([]);
    expect(final.ok).toBe(true);
    // The whole main → F4 sequence left main's pickup data exactly as it was.
    expect(await pickupRows()).toEqual(pickupBefore);
  }, 60_000);
});
