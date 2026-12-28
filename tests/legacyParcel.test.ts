import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { censusRun, publishedRun } from "./support/decisions";
import { sys, vid } from "./support/verified";

// F4-4a §5 [F4] / S1: a legacy parcel is recorded ONLY from an operator's
// decision, in one transaction, with membership checked against the Shopify
// manifest both ways. Real SQL (every migration) on PGlite. Rev 6 R6-1: it
// records membership only — a submission exists before it or through an
// approval (lib/settlement/legacy.ts), never because a parcel was recorded.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);
// Rev 6 R6-1 / R6-7 #1: the import records MEMBERSHIP only. It values nothing
// (no legacy terms, so neither the fee table nor the facts reader) and reads
// no replacement SKU; a call to any of them is recorded here.
const reads = vi.hoisted(() => ({ terms: vi.fn(), skus: vi.fn() }));
vi.mock("@/lib/settlement/legacyTerms", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/legacyTerms")>();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === "function" && k !== "idListOf" ? (...a: unknown[]) => (reads.terms(k), (v as any)(...a)) : v])
  );
});
vi.mock("@/lib/lifecycle/variantSkus", () => ({ variantSkus: reads.skus, readVariantSkus: reads.skus }));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const R1 = "gid://shopify/Return/1";
const R2 = "gid://shopify/Return/2";
const rli = (id: number) => `gid://shopify/ReturnLineItem/${id}`;

async function row(
  id: number,
  over: { refunded?: boolean; credit?: boolean; returnId?: string; action?: string | null; newVariantId?: string } = {}
) {
  await q(`INSERT INTO orders (id, order_number) VALUES ('100', '#100') ON CONFLICT DO NOTHING`);
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
       action, confirmed, return_id, return_line_item_id, refunded, credit, new_variant_id)
     VALUES ($1, '100', $2, 'p', 't', 'M', 'v', '50.00', 1, false, $3, true, $4, $5, $6, $7, $8)`,
    [id, `li-${id}`, over.action === undefined ? "DEVOLUCIÓN" : over.action, over.returnId ?? R1, rli(id), over.refunded ?? false, over.credit ?? false,
     over.newVariantId ?? null]
  );
}
async function manifest(gid: string, ids: number[], status: string | null = "OPEN") {
  await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'shopify_return', $1, $2::jsonb)`, [
    gid,
    JSON.stringify({ orderGid: "gid://shopify/Order/100", status, lines: ids.map((id) => ({ returnLineItemId: rli(id), quantity: 1, sku: `SKU-${id}` })) }),
  ]);
}
/** An accepted legacy submission recorded before parcels existed, owning `rows`. */
const SUB = (n: number) => `33333333-3333-4333-8333-00000000000${n}`;
async function submission(n: number, tender: "refund" | "credit", rows: number[]) {
  await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
           VALUES ('es', 'request', $1, '100', 'accepted', 'legacy', $2, 'LEGACY', 500, 0, 500, 5000, 0, 4500, 0, 0, 4500, 0, now())`, [SUB(n), tender]);
  for (const id of rows) {
    await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
               returned_cents, carried_cents, replacement_cents, pay_cents, stripe_funded_cents, return_line_item_id)
             VALUES ($1, 'accepted', $2, $3, 1, 'DEVOLUCIÓN', 5000, 5000, 0, 4500, 0, $4)`, [SUB(n), id, `li-${id}`, rli(id)]);
  }
}
async function decide(returns: string[]) {
  const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
  await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload)
           VALUES ('100', 'amphora_record', 'RET 7', $1::jsonb) ON CONFLICT DO NOTHING`,
    [JSON.stringify({ id: "RET 7", internal_status: "FINISHED", carrier: "UPS", carrier_number: "1Z7", carrier_url: "https://ups/1Z7" })]);
  return recordParcelDecision(sys as any, {
    decisionId: randomUUID(),
    orderId: "100",
    payload: { returns, method: "AMPHORA", amphoraReturnId: "RET 7", labelId: null },
    decidedBy: "santi",
    censusRunId: await publishedRun(env.pg as any),
    evidence: { sheetRow: 3 },
  });
}
const record = async (decisionId: string) => (await import("@/lib/parcels/legacyParcel")).recordLegacyParcel(sys as any, decisionId);
const snapshot = async () => ({
  registrations: await q(`SELECT origin, decision_id IS NOT NULL AS decided, amphora_return_id FROM parcel_registrations`),
  submissions: await q(`SELECT tender, provenance FROM return_submissions ORDER BY tender`),
  links: await q(`SELECT decided_by, shopify_return_id FROM registration_links ORDER BY submission_id`),
  shipments: await q(`SELECT method FROM return_shipments`),
  lines: await q(`SELECT productsorder_id, submission_id IS NOT NULL AS owned, sku FROM parcel_lines ORDER BY productsorder_id`),
  reservations: await q(`SELECT productsorder_id, source FROM receipt_reservations ORDER BY productsorder_id`),
});

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  reads.terms.mockReset();
  reads.skus.mockReset();
});

describe("recordLegacyParcel", () => {
  it("Codex F16 / F-R4-2 (M4): a CORREOS parcel keeps Correos' facts; one whose Amphora record another carrier holds is refused, never decided nor registered", async () => {
    await row(1);
    await manifest(R1, [1]);
    const recordOf = (carrier: string, number: string) =>
      q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'amphora_record', $1, $2::jsonb)`, [
        `RET ${number}`,
        JSON.stringify({ id: `RET ${number}`, internal_status: "RECEIVED", carrier, carrier_number: number, carrier_url: `https://x/${number}` }),
      ]);
    await recordOf("UPS", "1Z7");
    await recordOf("CORREOS", "PQ123ES");
    const [label] = await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('100', 'PQ123ES', 'x') RETURNING id`);
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    const decided = async (amphoraReturnId: string) =>
      recordParcelDecision(sys as any, {
        decisionId: randomUUID(),
        orderId: "100",
        payload: { returns: [R1], method: "CORREOS", amphoraReturnId, labelId: label.id },
        decidedBy: "santi",
        censusRunId: await publishedRun(env.pg as any),
        evidence: { sheetRow: 4 },
      });
    // Codex code review 9: the decision is refused where it is made (it must carry its reviewed number).
    await expect(decided("RET 1Z7")).rejects.toThrow(/parcel-method-mismatch:CORREOS-record-carried-by-UPS/);
    expect(await q(`SELECT 1 FROM parcel_decisions`)).toEqual([]);
    expect(await q(`SELECT 1 FROM parcel_registrations`)).toEqual([]);
    expect(await record(await decided("RET PQ123ES"))).toMatchObject({ ok: true });
    expect(await q(`SELECT locator, carrier, carrier_url, status FROM parcel_registrations`)).toEqual([
      { locator: "PQ123ES", carrier: "CORREOS", carrier_url: null, status: "RECEIVED" },
    ]);
  });

  it("F-R4-2 (M4): a second parcel on a carrier number a live registration already holds is held, never registered", async () => {
    await row(1);
    await row(2, { returnId: R2 });
    await manifest(R1, [1]);
    await manifest(R2, [2]);
    const [a] = await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('100', 'PQ123ES', 'x') RETURNING id`);
    const [b] = await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('100', 'pq-123-es', 'x') RETURNING id`);
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    const decided = async (ret: string, labelId: number) =>
      recordParcelDecision(sys as any, {
        decisionId: randomUUID(), orderId: "100", payload: { returns: [ret], method: "CORREOS", amphoraReturnId: null, labelId },
        decidedBy: "santi", censusRunId: await publishedRun(env.pg as any), evidence: {},
      });
    expect(await record(await decided(R1, a.id))).toMatchObject({ ok: true });
    expect(await record(await decided(R2, b.id))).toEqual({ ok: false, held: "locator-registered:PQ123ES" });
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 1 }]);
  });

  it("Codex code review 9: a decision recorded without its reviewed number_key is held, never registered unchecked", async () => {
    await row(1);
    await manifest(R1, [1]);
    const [label] = await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('100', 'PQ123ES', 'x') RETURNING id`);
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    const id = await recordParcelDecision(sys as any, {
      decisionId: randomUUID(), orderId: "100", payload: { returns: [R1], method: "CORREOS", amphoraReturnId: null, labelId: label.id },
      decidedBy: "santi", censusRunId: await publishedRun(env.pg as any), evidence: {},
    });
    expect((await q(`SELECT evidence ->> 'number_key' AS key FROM parcel_decisions WHERE id = $1`, [id]))[0]).toEqual({ key: "PQ123ES" });
    // A decision written some other way, without the key: held.
    await q(`UPDATE parcel_decisions SET evidence = evidence - 'number_key' WHERE id = $1`, [id]);
    expect(await record(id)).toEqual({ ok: false, held: `physical-facts-changed:decision:${id}` });
    expect(await q(`SELECT 1 FROM parcel_registrations`)).toEqual([]);
  });

  it("Codex F13: a replay after an unowned row got its owner attaches it to the EXISTING manifest line", async () => {
    await row(1);
    await row(2, { action: null }); // no action yet: travels unowned
    await submission(1, "refund", [1]);
    await manifest(R1, [1, 2]);
    const decision = await decide([R1]);
    expect(await record(decision)).toMatchObject({ ok: true, awaitingTerms: [] });
    expect((await snapshot()).lines).toEqual([
      { productsorder_id: 1, owned: true, sku: "SKU-1" },
      { productsorder_id: 2, owned: false, sku: "SKU-2" },
    ]);
    await q(`UPDATE productsorder SET action = 'DEVOLUCIÓN' WHERE id = 2`);
    await submission(2, "credit", [2]);
    expect(await record(decision)).toMatchObject({ ok: true, submissions: [SUB(1), SUB(2)] });
    expect(await q(`SELECT productsorder_id, submission_id::text AS owner, shopify_return_line_item_id AS rli FROM parcel_lines ORDER BY productsorder_id`)).toEqual([
      { productsorder_id: 1, owner: SUB(1), rli: rli(1) },
      { productsorder_id: 2, owner: SUB(2), rli: rli(2) },
    ]);
  });

  it("R6-1: membership only — existing owners are linked, rows awaiting terms are listed, settled siblings are spent; no submission, valuation or hold is created", async () => {
    await row(1);
    await row(2, { credit: true });
    await row(3, { refunded: true });
    await row(4, { action: "CAMBIO", newVariantId: "gid://shopify/ProductVariant/55" });
    await submission(1, "refund", [1]);
    await submission(2, "credit", [2]);
    await manifest(R1, [1, 2, 3, 4]);
    const decision = await decide([R1]);
    const before = await q(`SELECT * FROM return_submissions ORDER BY id`);

    const out = await record(decision);
    // Row 4 is unsettled and no submission owns it: data for postcondition a, never terms.
    expect(out).toEqual({ ok: true, registrationId: expect.any(String), submissions: [SUB(1), SUB(2)], awaitingTerms: [4] });
    expect(await q(`SELECT * FROM return_submissions ORDER BY id`)).toEqual(before);
    expect(reads.terms).not.toHaveBeenCalled();
    expect(reads.skus).not.toHaveBeenCalled();
    expect(await q(`SELECT count(*)::int AS n FROM amphora_stock_holds`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([]);
    const snap = await snapshot();
    expect(snap.registrations).toEqual([{ origin: "legacy", decided: true, amphora_return_id: "RET 7" }]);
    expect(snap.links).toEqual([
      { decided_by: "santi", shopify_return_id: R1 },
      { decided_by: "santi", shopify_return_id: R1 },
    ]);
    expect(snap.shipments).toEqual([{ method: "AMPHORA" }, { method: "AMPHORA" }]);
    expect(snap.lines).toEqual([
      { productsorder_id: 1, owned: true, sku: "SKU-1" },
      { productsorder_id: 2, owned: true, sku: "SKU-2" },
      { productsorder_id: 3, owned: false, sku: "SKU-3" },
      { productsorder_id: 4, owned: false, sku: "SKU-4" },
    ]);
    expect(snap.reservations).toEqual([{ productsorder_id: 3, source: "historical" }]);

    // A second call writes nothing new.
    const again = await record(decision);
    expect(again).toMatchObject({ ok: true, registrationId: (out as any).registrationId });
    expect(await snapshot()).toEqual(snap);
  });

  it("D11-A: a legacy parcel takes the census language — the order's stored one — and leaves its submissions' own", async () => {
    await row(1);
    await submission(1, "refund", [1]);
    await manifest(R1, [1]);
    await q(`UPDATE orders SET locale = 'en' WHERE id = '100'`);
    expect(await record(await decide([R1]))).toMatchObject({ ok: true });
    expect(await q(`SELECT DISTINCT email_locale, email_locale_basis FROM parcel_registrations`)).toEqual([{ email_locale: "en", email_locale_basis: "order-record" }]);
    expect(await q(`SELECT DISTINCT email_locale, email_locale_basis FROM return_submissions`)).toEqual([{ email_locale: "es", email_locale_basis: "request" }]);
  });

  it("D11-A: an order with no stored language: Spanish, and the basis says it was never stated", async () => {
    await row(1);
    await manifest(R1, [1]);
    expect(await record(await decide([R1]))).toMatchObject({ ok: true });
    expect(await q(`SELECT DISTINCT email_locale, email_locale_basis FROM parcel_registrations`)).toEqual([{ email_locale: "es", email_locale_basis: "no-record" }]);
  });

  // Rev 7 B5: BOTH writers prove the capture — the decision writer refuses it
  // (RG001, nothing recorded), and the registration writer refuses a decision
  // whose rows or capture no longer match (or that bypassed the command).
  const refusedDecision = async () => {
    const error: any = await decide([R1]).then(() => null, (e) => e);
    expect(error?.cause?.code ?? error?.code).toBe("RG001");
    expect(await q(`SELECT id FROM parcel_decisions`)).toEqual([]);
    return String(error?.cause?.message ?? error?.message);
  };
  const bypassed = async () =>
    (
      await q(`INSERT INTO parcel_decisions (order_id, payload, decided_by, evidence)
               VALUES ('100', $1::jsonb, 'santi', $2::jsonb) RETURNING id`,
        [JSON.stringify({ returns: [R1], method: "AMPHORA", amphoraReturnId: "RET 7", labelId: null }), JSON.stringify({ census: { run_id: await publishedRun(env.pg as any), rows: [] } })])
    )[0].id as string;

  it("membership both ways: a row claiming the return but absent from the manifest refuses the decision, and a decision it happened after", async () => {
    await row(1);
    await manifest(R1, [1]);
    const decision = await decide([R1]);
    await row(2);
    expect(await record(decision)).toEqual({ ok: false, held: `manifest-mismatch:${R1}:row-2-not-in-manifest` });
    expect(await q(`SELECT * FROM parcel_registrations`)).toEqual([]);
    await q(`DELETE FROM parcel_decisions`);
    expect(await refusedDecision()).toBe(`manifest-mismatch:${R1}:row-2-not-in-manifest`);
  });

  it("a manifest line no row carries refuses the decision, in both writers", async () => {
    await row(1);
    await manifest(R1, [1, 9]);
    expect(await refusedDecision()).toBe(`manifest-mismatch:${R1}:${rli(9)}`);
    expect(await record(await bypassed())).toEqual({ ok: false, held: `manifest-mismatch:${R1}:${rli(9)}:0-rows` });
  });

  it.each([["CANCELED", "return-not-open:CANCELED"], ["DECLINED", "return-not-open:DECLINED"], [null, `return-status-missing:${R1}`]] as const)(
    "a return captured %s is decided by neither writer",
    async (status, problem) => {
      await row(1);
      await manifest(R1, [1], status);
      expect(await refusedDecision()).toBe(problem);
      expect(await record(await bypassed())).toEqual({ ok: false, held: problem });
      expect(await q(`SELECT * FROM parcel_registrations`)).toEqual([]);
    }
  );

  it("a historical CLOSED return travels in a parcel", async () => {
    await row(1, { refunded: true });
    await manifest(R1, [1], "CLOSED");
    expect(await record(await decide([R1]))).toMatchObject({ ok: true, awaitingTerms: [] });
  });

  it("a return captured under another order is no manifest of this one", async () => {
    await row(1);
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('999', 'shopify_return', $1, $2::jsonb)`, [
      R1, JSON.stringify({ orderGid: "gid://shopify/Order/999", status: "OPEN", lines: [{ returnLineItemId: rli(1), quantity: 1, sku: "SKU-1" }] }),
    ]);
    expect(await refusedDecision()).toMatch(/^decision-subject-not-of-order:100/);
    expect(await record(await bypassed())).toEqual({ ok: false, held: `no-manifest:${R1}` });
  });

  it("no manifest read at cutover: the decision is refused at its write; a decision written without it is held", async () => {
    await row(1);
    // Rev 5 code review (P1-4): a decision proves its subjects were captured under its order.
    await expect(decide([R1])).rejects.toMatchObject({ code: "RG001" });
    // Defense in depth: a decision row that bypassed the command is still held by the writer.
    const [d] = await q(`INSERT INTO parcel_decisions (order_id, payload, decided_by, evidence)
                         VALUES ('100', $1::jsonb, 'santi', '{}'::jsonb) RETURNING id`,
      [JSON.stringify({ returns: [R1], method: "AMPHORA", amphoraReturnId: "RET 7", labelId: null })]);
    expect(await record(d.id)).toEqual({ ok: false, held: `no-manifest:${R1}` });
  });

  it("Rev 5 code review (P1-4): a decision naming another order's subject, or a disposed one, is refused whole", async () => {
    await row(1);
    await manifest(R1, [1]);
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('999', 'amphora_record', 'RET 9', '{}'::jsonb)`);
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    const other = recordParcelDecision(sys as any, {
      decisionId: randomUUID(),
      orderId: "100",
      payload: { returns: [R1], method: "AMPHORA", amphoraReturnId: "RET 9", labelId: null },
      decidedBy: "santi",
      censusRunId: await publishedRun(env.pg as any),
      evidence: {},
    });
    // Its physical facts are read under order 100, where RET 9 was never captured.
    await expect(other).rejects.toThrow(/physical facts/);
    await q(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by, decision_id, decision)
             VALUES ('100', 'shopify_return', $1, 'never-shipped', '{}'::jsonb, 'santi', gen_random_uuid(), '{}'::jsonb)`, [R1]);
    await expect(decide([R1])).rejects.toMatchObject({ code: "RG001" });
    expect(await q(`SELECT id FROM parcel_decisions`)).toEqual([]);
  });

  it("a disposed row travels unowned, awaits nothing, and nothing is reserved", async () => {
    await row(1);
    await row(2);
    await submission(1, "refund", [1]);
    await q(`INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
             VALUES (2, '100', 'not-a-return', '{}'::jsonb, 'santi', gen_random_uuid(), '{}'::jsonb, $1)`, [await censusRun(q, { only: [2] })]);
    await manifest(R1, [1, 2]);
    expect(await record(await decide([R1]))).toMatchObject({ ok: true, awaitingTerms: [] });
    const snap = await snapshot();
    expect(snap.lines).toEqual([
      { productsorder_id: 1, owned: true, sku: "SKU-1" },
      { productsorder_id: 2, owned: false, sku: "SKU-2" },
    ]);
    expect(snap.reservations).toEqual([]);
  });

  it("a guard refusing inside the transaction rolls the WHOLE decision back", async () => {
    await row(1);
    await submission(1, "refund", [1]);
    await manifest(R1, [1]);
    const decision = await decide([R1]);
    // The return is disposed between the reads and the write: the guard
    // refuses in SQL, and nothing of the decision survives.
    const ledger = await import("@/lib/settlement/ledger");
    const original = ledger.standingReconciliations;
    const spy = vi.spyOn(ledger, "standingReconciliations").mockImplementation(async (ids: readonly number[]) => {
      await q(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by, decision_id, decision)
               VALUES ('100', 'shopify_return', $1, 'closed-without-refund', '{}'::jsonb, 'santi', gen_random_uuid(), '{}'::jsonb)`, [R1]);
      return original(ids);
    });
    try {
      expect(await record(decision)).toEqual({ ok: false, held: "decision-subject-disposed:100" });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const snap = await snapshot();
    expect(snap).toMatchObject({ registrations: [], links: [], shipments: [], lines: [], reservations: [] });
  });
});
