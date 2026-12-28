import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { lockWaiters as waitForLockWaiters, pg16Available, startPg16 } from "./support/pg16";
import { sys } from "./support/verified";
import { decisionOf, fileOf, rowDecision, publishedRun } from "./support/decisions";

// F4 merge Rev 7.1 changes 2–4 / Rev 7.2 Q7–Q8 (Santi: A): ONE typed
// disposition contract (lib/parcels/dispositions.ts) for rows, discovered
// subjects and notifications — the reviewed decision stored as given with its
// stable id, what the writer read kept apart, the target checked against
// persisted facts, replay by decision id, and exclusion against registration
// membership under the ORDER row lock. PGlite for the contract; PostgreSQL 16
// for the races (two connections).

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let active: any = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return active.db;
    },
    transact: (s: any[]) => active.transact(s),
    readQuery: (s: any) => active.readQuery(s),
  } as any)
);

type Pg = { query: (text: string, params?: any[]) => Promise<any> };
const R1 = "gid://shopify/Return/1";
const R2 = "gid://shopify/Return/2";
const rli = (id: number) => `gid://shopify/ReturnLineItem/${id}`;
const dispositions = () => import("@/lib/parcels/dispositions");
const disposeText = async (text: string, write = true) => (await dispositions()).dispose(sys as any, text, { write });
const one = async (d: ReturnType<typeof decisionOf>) => (await disposeText(fileOf(d)))[0];

/** Order 100: rows 1 (return R1) and 2 (return R2), captured returns (R1 CLOSED, R2 OPEN), a label and an Amphora record. */
async function seed(pg: Pg) {
  await pg.query(`INSERT INTO orders (id, order_number) VALUES ('100', '#100'), ('200', '#200')`);
  for (const [id, ret] of [[1, R1], [2, R2]] as const) {
    await pg.query(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
         action, confirmed, return_id, return_line_item_id, refunded, credit)
       VALUES ($1, '100', $2, 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, $3, $4, false, false)`,
      [id, `li-${id}`, ret, rli(id)]
    );
  }
  const ret = (gid: string, status: string, id: number) =>
    pg.query(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'shopify_return', $1, $2::jsonb)`, [
      gid,
      JSON.stringify({ orderGid: "gid://shopify/Order/100", status, lines: [{ returnLineItemId: rli(id), quantity: 1, sku: `SKU-${id}` }] }),
    ]);
  await ret(R1, "CLOSED", 1);
  await ret(R2, "OPEN", 2);
  await pg.query(`INSERT INTO return_labels (id, order_id, tracking_number, pdf_base64) VALUES (7, '100', 'PQ7', 'x')`);
  await pg.query(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'label', '7', $1::jsonb)`, [
    JSON.stringify({ trackingNumber: "PQ7", shipmentId: null, createdAt: "2026-01-01" }),
  ]);
  await pg.query(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'amphora_record', 'RET 9', $1::jsonb)`, [
    JSON.stringify({ id: "RET 9", order_id: "SHP 100", carrier_number: "1Z9", items: [] }),
  ]);
}
const captured = async (pg: Pg, kind: string, id: string) =>
  (await pg.query(`SELECT payload FROM cutover_evidence WHERE subject_kind = $1 AND subject_id = $2`, [kind, id])).rows[0].payload;
const returnDecision = (gid: string, disposition: string, order = "100") =>
  decisionOf({ kind: "shopify_return", order_id: order, subject_id: gid }, disposition);
const carrier = (locator: string, outcome: string, source = "correos") => ({ source, locator, read_at: "2026-12-19T10:00:00Z", outcome, events: ["x"] });
/** F-R4-1: a person's independent observation of a subject of order 100, stored; its id. */
const observed = async (locator: string, outcome: string, subject: [string, string] = ["label", "7"]) => {
  const id = randomUUID();
  await active.pg.query(
    `INSERT INTO carrier_observations (id, order_id, subject_kind, subject_id, locator, carrier, source, basis, ref, outcome, events, observed_by, payload, read_at)
     VALUES ($1, '100', $2, $3, $4, 'CORREOS', 'operator', 'independent', 'test: the carrier page', $5, '["x"]', 'test', '{}', now())`,
    [id, subject[0], subject[1], locator, outcome]
  );
  return id;
};

describe("the decision file is typed (Q7)", () => {
  it("refuses unknown fields, a non-uuid id, a value of another kind, and a physical outcome without affirmative carrier evidence", async () => {
    const { parseDecisionFile } = await dispositions();
    const ok = returnDecision(R1, "closed-without-refund");
    expect(parseDecisionFile(JSON.stringify(ok))).toMatchObject({ ok: true });
    const problems = (x: unknown) => {
      const r = parseDecisionFile(JSON.stringify(x));
      return r.ok ? [] : r.problems;
    };
    expect(problems({ ...ok, by: "x" })).toContain("decision 1: unknown field by");
    expect(problems({ ...ok, decision_id: "7" })).toContain("decision 1: decision_id must be a uuid");
    expect(problems({ ...ok, disposition: "closed-return-parcel" })).toEqual([
      expect.stringMatching(/^decision 1: disposition for a shopify_return must be one of/),
    ]);
    const label = (disposition: string, facts: Record<string, unknown>) =>
      decisionOf({ kind: "label", order_id: "100", subject_id: "7", carried_returns: [R1] }, disposition, { facts });
    // Q8 / F-R4-1: the carrier's word is a stored observation, cited by id; typed evidence in the file is refused.
    expect(problems(label("never-shipped", { reviewed: {}, carrier_evidence: carrier("PQ7", "not-shipped") })).join()).toMatch(
      /carrier_evidence is replaced by facts\.carrier_observation_id/
    );
    expect(problems(label("closed-return-parcel", { reviewed: {} })).join()).toMatch(/carrier_observation_id .* is required for closed-return-parcel/);
    expect(problems(label("closed-return-parcel", { reviewed: {}, carrier_observation_id: "x" })).join()).toMatch(/carrier_observation_id .* is required/);
    expect(problems(label("historical-settled", { reviewed: {}, carrier_observation_id: randomUUID() })).join()).toMatch(/for never-shipped \/ closed-return-parcel only/);
    // no-shopify-return: carries no return, and says who resolved the record.
    expect(problems(label("no-shopify-return", { reviewed: {}, resolution: "x" })).join()).toMatch(/carried_returns must be \[\] for no-shopify-return/);
    const noReturn = (facts: Record<string, unknown>) =>
      decisionOf({ kind: "amphora_record", order_id: "100", subject_id: "RET 9", carried_returns: [] }, "no-shopify-return", { facts });
    expect(problems(noReturn({ reviewed: {} })).join()).toMatch(/facts\.resolution .* is required for no-shopify-return/);
    expect(problems(noReturn({ reviewed: {}, resolution: "Amphora request; stock never left; customer told 2026-12-20" }))).toEqual([]);
    expect(problems(label("duplicate-record", { reviewed: {} })).join()).toMatch(/duplicate_of/);
    expect(problems({ ...label("never-shipped", { reviewed: {} }), target: { kind: "label", order_id: "100", subject_id: "7", carried_returns: [] } }).join()).toMatch(
      /carried_returns must name/
    );
    expect(parseDecisionFile(JSON.stringify([ok, ok]))).toMatchObject({ ok: false, problems: ["a decision_id appears twice in the file"] });
  });
});

describe("the one disposition contract on PGlite", () => {
  beforeAll(async () => {
    await active.ready;
  });
  beforeEach(async () => {
    await active.reset();
    await seed(active.pg);
  });
  const q = async (text: string, params: any[] = []) => (await active.pg.query(text, params)).rows;

  it("a row: the target must equal the row as persisted; the decision is stored as given, the evidence is what was read", async () => {
    const d = await rowDecision(active.pg, 1, "no-payment-decided", { facts: { d1_class: "unpaid" } });
    expect((await one({ ...d, target: { ...(d.target as any), quantity: 2 } })).result).toBe("refused: decision-target-changed:row:1");
    expect((await one({ ...d, target: { ...(d.target as any), shopify_return_gid: R2 } })).result).toBe("refused: decision-target-changed:row:1");
    expect(await disposeText(fileOf(d), false)).toEqual([expect.objectContaining({ result: expect.stringMatching(/^would dispose row 1/) })]);
    expect(await q(`SELECT count(*)::int AS n FROM line_dispositions`)).toEqual([{ n: 0 }]);
    expect((await one(d)).result).toBe("disposed row 1 as no-payment-decided");
    const [stored] = await q(`SELECT decision_id::text AS id, decision, evidence, decided_by FROM line_dispositions WHERE productsorder_id = 1`);
    expect(stored).toMatchObject({ id: d.decision_id, decision: d, decided_by: "santi" });
    expect(stored.evidence).toMatchObject({ source: "productsorder", order_id: "100", shopify_return_id: R1, return_line_item_id: rli(1), quantity: 1 });
  });

  it("change 4: replay by decision id — equal is already recorded, changed is refused, another id on a disposed target is refused", async () => {
    const d = await rowDecision(active.pg, 1, "no-payment-decided");
    expect((await one(d)).refused).toEqual([]);
    expect(await one(d)).toMatchObject({ result: `row 1: decision ${d.decision_id} was already recorded`, refused: [] });
    expect((await one({ ...d, note: "edited" })).result).toBe(`refused: decision-id-reused:${d.decision_id}`);
    expect((await one(await rowDecision(active.pg, 1, "no-payment-decided"))).result).toBe("refused: row-already-disposed:1");
    // A decision id names ONE decision across both tables.
    expect((await one({ ...returnDecision(R1, "closed-without-refund"), decision_id: d.decision_id })).result).toBe(
      `refused: decision-id-reused:${d.decision_id}`
    );
    // The CLI exits 1 on a refusal and 0 on a replay.
    const { runRegistrationOps } = await import("@/lib/parcels/registrationOpsCli");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "dispose-"));
    writeFileSync(join(dir, "same.json"), fileOf(d));
    writeFileSync(join(dir, "edited.json"), fileOf({ ...d, note: "edited" }));
    const mint = ((..._a: string[]) => sys) as any;
    expect((await runRegistrationOps(["dispose", "--decision", join(dir, "same.json"), "--write"], mint)).exitCode).toBe(0);
    expect((await runRegistrationOps(["dispose", "--decision", join(dir, "edited.json"), "--write"], mint)).exitCode).toBe(1);
  });

  it("Q1 / Q6: a Shopify return's disposition that states a status asserts the captured one, and keeps status and read_at as evidence", async () => {
    expect((await one(returnDecision(R2, "closed-without-refund"))).result).toBe(`refused: return-not-closed:${R2}`);
    expect((await one(returnDecision(R1, "declined-request"))).result).toBe(`refused: return-not-declined:${R1}`);
    expect((await one(returnDecision(R1, "closed-without-refund", "200"))).result).toBe(`refused: subject-not-of-order:shopify_return:${R1}`);
    expect((await one(returnDecision(R1, "closed-without-refund"))).result).toBe(`disposed shopify_return ${R1} as closed-without-refund`);
    const [e] = await q(`SELECT evidence FROM parcel_dispositions WHERE subject_id = $1`, [R1]);
    expect(e.evidence).toMatchObject({ source: "cutover_evidence", status: "CLOSED", read_at: expect.anything() });
  });

  it("change 2 / Q8: a closed return parcel carries only returns disposed closed-without-refund, with the carrier's read for its own number", async () => {
    const reviewed = await captured(active.pg, "label", "7");
    const label = (disposition: string, carried: string[], facts: Record<string, unknown>) =>
      decisionOf({ kind: "label", order_id: "100", subject_id: "7", carried_returns: carried }, disposition, { facts });
    const closed = label("closed-return-parcel", [R1], { reviewed, carrier_observation_id: await observed("PQ7", "delivered") });
    expect((await one(closed)).result).toBe("refused: carried-return-not-disposed:label:7");
    await one(returnDecision(R1, "closed-without-refund"));
    expect((await one(label("closed-return-parcel", [R1], { reviewed, carrier_observation_id: await observed("PQ8", "delivered") }))).result).toBe(
      "refused: carrier-observation-does-not-support:label:7"
    );
    expect((await one(label("closed-return-parcel", [R1], { reviewed: { ...reviewed, trackingNumber: "X" }, carrier_observation_id: await observed("PQ7", "delivered") }))).result).toBe(
      "refused: physical-facts-changed:label:7"
    );
    // A return that is not this order's, or not disposed closed-without-refund, refuses it.
    expect((await one(label("closed-return-parcel", [R1, "gid://shopify/Return/99"], { reviewed, carrier_observation_id: await observed("PQ7", "delivered") }))).result).toBe(
      "refused: carried-return-not-of-order:label:7"
    );
    expect((await one(label("closed-return-parcel", [R1, R2], { reviewed, carrier_observation_id: await observed("PQ7", "delivered") }))).result).toBe(
      "refused: carried-return-not-disposed:label:7"
    );
    expect((await one(closed)).result).toBe("disposed label 7 as closed-return-parcel");
  });

  it("Q8: exclusion counts the SAME membership postcondition c counts — a linked return cannot be disposed, a disposed one cannot be linked or decided", async () => {
    const reg = "11111111-1111-4111-8111-000000000001";
    await q(`INSERT INTO parcel_registrations (id, order_id, origin, status, email_locale, email_locale_basis) VALUES ($1, '100', 'lifecycle', 'PENDING', 'es', 'order-record')`, [reg]);
    await q(`INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, email_locale, email_locale_basis,
               return_leg_cents, outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
               stripe_charge_cents, waived_cents, owed_cents, residual_cents)
             VALUES ('22222222-2222-4222-8222-000000000002', '100', 'cancelled', 'agreed', 'refund', 'CORREOS', 'es', 'request', 0,0,0,0,0,0,0,0,0,0)`);
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by)
             VALUES ($1, '22222222-2222-4222-8222-000000000002', '100', $2, 'lifecycle')`, [reg, R2]);
    // R2 travels in a registration only through its link (no decision names it): still membership.
    expect((await one(returnDecision(R2, "never-shipped"))).result).toBe(`refused: subject-registered:shopify_return:${R2}`);
    // A disposed return cannot be linked, nor named by a parcel decision.
    await one(returnDecision(R1, "closed-without-refund"));
    const { link } = await import("@/lib/parcels/ops");
    expect((await link(sys as any, { registrationId: reg, submissionId: "22222222-2222-4222-8222-000000000002", shopifyReturnId: R1, by: "santi", evidence: "x" }, { write: true })).result)
      .toBe(`refused: subject-disposed:shopify_return:${R1}`);
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    await expect(
      recordParcelDecision(sys as any, { decisionId: randomUUID(), orderId: "100", payload: { returns: [R1], method: "CORREOS", amphoraReturnId: null, labelId: null }, decidedBy: "santi", censusRunId: await publishedRun(active.pg), evidence: {} })
    ).rejects.toMatchObject({ code: "RG001" });
  });

  it("P1-1: a row whose persisted facts moved since the census is refused — basket membership, processing records, tender", async () => {
    const d = await rowDecision(active.pg, 1, "no-payment-decided");
    // A new confirmed sibling on the same return and tender changes the row's basket.
    await q(`INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
               action, confirmed, return_id, return_line_item_id, refunded, credit)
             VALUES (3, '100', 'li-3', 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, $1, $2, false, false)`, [R1, rli(3)]);
    expect((await one(d)).result).toBe("refused: census-changed:1");
    await q(`UPDATE productsorder SET confirmed = false WHERE id = 3`);
    expect((await one(d)).result).toBe("disposed row 1 as no-payment-decided");
    // An operator's line-action decision is a processing record of the row.
    const d2 = await rowDecision(active.pg, 2, "no-payment-decided");
    await q(`INSERT INTO line_action_decisions (productsorder_id, action, decided_by, evidence) VALUES (2, 'DEVOLUCIÓN', 'santi', 'x')`);
    expect((await one(d2)).result).toBe("refused: census-changed:2");
  });

  it("P1-5: a never-shipped parcel is refused when Amphora received it; any received count that is not a number contradicts too", async () => {
    await one(returnDecision(R1, "closed-without-refund"));
    const reviewed = await captured(active.pg, "label", "7");
    const observation = await observed("PQ7", "not-shipped");
    const neverShipped = () =>
      decisionOf({ kind: "label", order_id: "100", subject_id: "7", carried_returns: [R1] }, "never-shipped", {
        facts: { reviewed, carrier_observation_id: observation },
      });
    // The Amphora record of this order for the same parcel (its carrier number) received one unit.
    await q(`UPDATE cutover_evidence SET payload = $1::jsonb WHERE subject_kind = 'amphora_record' AND subject_id = 'RET 9'`, [
      JSON.stringify({ id: "RET 9", order_id: "SHP 100", carrier_number: "PQ7", items: [{ sku: "SKU-1", quantity: 1, quantity_received: 1 }] }),
    ]);
    expect((await one(neverShipped())).result).toBe("refused: physical-evidence-contradicts:label:7:received");
    await q(`UPDATE cutover_evidence SET payload = $1::jsonb WHERE subject_kind = 'amphora_record' AND subject_id = 'RET 9'`, [
      JSON.stringify({ id: "RET 9", order_id: "SHP 100", carrier_number: "PQ7", items: [{ sku: "SKU-1", quantity: 1, quantity_received: "?" }] }),
    ]);
    expect((await one(neverShipped())).result).toBe("refused: physical-evidence-contradicts:label:7:received");
    // Codex code review 2: the same parcel written another way (case, separators) is the same number.
    await q(`UPDATE cutover_evidence SET payload = $1::jsonb WHERE subject_kind = 'amphora_record' AND subject_id = 'RET 9'`, [
      JSON.stringify({ id: "RET 9", order_id: "SHP 100", carrier_number: "pq-7 ", items: [{ sku: "SKU-1", quantity: 1, quantity_received: 1 }] }),
    ]);
    expect((await one(neverShipped())).result).toBe("refused: physical-evidence-contradicts:label:7:received");
    await q(`UPDATE cutover_evidence SET payload = $1::jsonb WHERE subject_kind = 'amphora_record' AND subject_id = 'RET 9'`, [
      JSON.stringify({ id: "RET 9", order_id: "SHP 100", carrier_number: "PQ7", items: [{ sku: "SKU-1", quantity: 1, quantity_received: 0 }] }),
    ]);
    expect((await one(neverShipped())).result).toBe("disposed label 7 as never-shipped");
  });

  it("P1-5: a duplicate is a same-kind record of the same parcel (same carrier number) that stays; historical-settled needs every carried row settled", async () => {
    const reviewed9 = await captured(active.pg, "amphora_record", "RET 9");
    const dup = (twin: { subject_kind: string; subject_id: string }) =>
      decisionOf({ kind: "amphora_record", order_id: "100", subject_id: "RET 9", carried_returns: [R1] }, "duplicate-record", {
        facts: { reviewed: reviewed9, duplicate_of: twin },
      });
    // Another subject of the order is not a duplicate: the label is another kind; a Shopify return is no record of the parcel.
    expect((await one(dup({ subject_kind: "label", subject_id: "7" }))).result).toBe("refused: duplicate-unproven:amphora_record:RET 9");
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'amphora_record', 'RET 10', $1::jsonb)`, [
      JSON.stringify({ id: "RET 10", order_id: "SHP 100", carrier_number: "1Z10", items: [] }),
    ]);
    expect((await one(dup({ subject_kind: "amphora_record", subject_id: "RET 10" }))).result).toBe("refused: duplicate-unproven:amphora_record:RET 9");
    await q(`UPDATE cutover_evidence SET payload = jsonb_set(payload, '{carrier_number}', '"1Z9"') WHERE subject_id = 'RET 10'`);
    expect((await one(dup({ subject_kind: "amphora_record", subject_id: "RET 10" }))).result).toBe("disposed amphora_record RET 9 as duplicate-record");

    const reviewed7 = await captured(active.pg, "label", "7");
    const settled = decisionOf({ kind: "label", order_id: "100", subject_id: "7", carried_returns: [R1] }, "historical-settled", { facts: { reviewed: reviewed7 } });
    expect((await one(settled)).result).toBe("refused: historical-settled-unproven:label:7");
    await q(`UPDATE productsorder SET refunded = true WHERE id = 1`);
    expect((await one(settled)).result).toBe("disposed label 7 as historical-settled");
  });

  it("P1-6: a link that exists is refused, never answered with a new decision", async () => {
    const reg = "11111111-1111-4111-8111-000000000001";
    const sub = "22222222-2222-4222-8222-000000000002";
    await q(`INSERT INTO parcel_registrations (id, order_id, origin, status, email_locale, email_locale_basis) VALUES ($1, '100', 'lifecycle', 'PENDING', 'es', 'order-record')`, [reg]);
    await q(`INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, email_locale, email_locale_basis,
               return_leg_cents, outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
               stripe_charge_cents, waived_cents, owed_cents, residual_cents)
             VALUES ($1, '100', 'cancelled', 'agreed', 'refund', 'CORREOS', 'es', 'request', 0,0,0,0,0,0,0,0,0,0)`, [sub]);
    const { link } = await import("@/lib/parcels/ops");
    const go = async () => (await link(sys as any, { registrationId: reg, submissionId: sub, shopifyReturnId: R2, by: "santi", evidence: "x" }, { write: true })).result;
    expect(await go()).toMatch(/^linked/);
    expect(await go()).toBe(`refused: already-linked:${reg}:${sub}`);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_decisions WHERE payload ->> 'kind' = 'link'`)).toEqual([{ n: 1 }]);
  });

  it("F-R4-2 (M3): link places a return once — refused when another registration carries it or a pending decision names it; the dry run says the same", async () => {
    const [regA, regB] = ["11111111-1111-4111-8111-00000000000a", "11111111-1111-4111-8111-00000000000b"];
    const sub = "22222222-2222-4222-8222-000000000003";
    for (const reg of [regA, regB]) {
      await q(`INSERT INTO parcel_registrations (id, order_id, origin, status, email_locale, email_locale_basis) VALUES ($1, '100', 'lifecycle', 'PENDING', 'es', 'order-record')`, [reg]);
    }
    await q(`INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, email_locale, email_locale_basis,
               return_leg_cents, outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
               stripe_charge_cents, waived_cents, owed_cents, residual_cents)
             VALUES ($1, '100', 'cancelled', 'agreed', 'refund', 'CORREOS', 'es', 'request', 0,0,0,0,0,0,0,0,0,0)`, [sub]);
    const { link } = await import("@/lib/parcels/ops");
    const go = async (reg: string, write: boolean) => (await link(sys as any, { registrationId: reg, submissionId: sub, shopifyReturnId: R2, by: "santi", evidence: "x" }, { write })).result;
    expect(await go(regA, true)).toMatch(/^linked/);
    expect(await go(regB, false)).toBe(`refused: return-registered-elsewhere:${R2}`);
    expect(await go(regB, true)).toBe(`refused: return-registered-elsewhere:${R2}`);
    // A pending (recorded, unregistered) decision naming R1 holds it too.
    await q(`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence) VALUES (gen_random_uuid(), '100', $1::jsonb, 'santi', '{}')`, [
      JSON.stringify({ returns: [R1], method: "CORREOS", amphoraReturnId: null, labelId: null }),
    ]);
    const viaR1 = async (write: boolean) => (await link(sys as any, { registrationId: regB, submissionId: sub, shopifyReturnId: R1, by: "santi", evidence: "x" }, { write })).result;
    expect(await viaR1(false)).toBe(`refused: return-in-pending-decision:${R1}`);
    expect(await viaR1(true)).toBe(`refused: return-in-pending-decision:${R1}`);
  });

  it("Q7: a notification decision names the mapped key it reviewed; bound XOR disposed; replay by id", async () => {
    await q(`INSERT INTO notification_history (order_id, key, nudge_stage, source) VALUES ('100', 'received', 0, 'orders')`);
    const d = decisionOf({ kind: "notification", order_id: "100", key: "received" }, "unbindable");
    expect((await one({ ...d, target: { kind: "notification", order_id: "100", key: "in_transit" } })).result).toBe("refused: notification-not-disposable:100");
    expect((await one(d)).result).toBe("disposed notification 100 as unbindable");
    expect((await one(d)).refused).toEqual([]);
    expect((await one(decisionOf(d.target, "unbindable"))).result).toBe("refused: notification-already-disposed:100");
    const [row] = await q(`SELECT evidence, decision_id::text AS id FROM parcel_dispositions WHERE subject_kind = 'notification'`);
    expect(row).toMatchObject({ id: d.decision_id, evidence: { source: "notification_history", key: "received" } });
  });

  // F-B8R3-3 / R2-P2-2: the dry run makes the write's decision — one verdict
  // per target kind, read by the dry run, asserted by the write after its locks.
  describe("R2-P2-2: the dry run reads the write's verdict", () => {
    const counts = async () =>
      (await q(`SELECT (SELECT count(*)::int FROM line_dispositions) AS lines, (SELECT count(*)::int FROM parcel_dispositions) AS parcels`))[0];
    const REG = "11111111-1111-4111-8111-000000000001";
    const SUB = "22222222-2222-4222-8222-000000000002";
    const submission = (state: string, extra = "") =>
      q(`INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, email_locale, email_locale_basis,
               return_leg_cents, outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
               stripe_charge_cents, waived_cents, owed_cents, residual_cents${extra ? ", accepted_at" : ""})
             VALUES ($1, '100', $2, 'agreed', 'refund', 'CORREOS', 'es', 'request', 0,0,0,0,0,0,0,0,0,0${extra ? ", now()" : ""})`, [SUB, state]);
    /** R2 travels in a registration through its link (the Q8 fixture above). */
    const linkR2 = async () => {
      await q(`INSERT INTO parcel_registrations (id, order_id, origin, status, email_locale, email_locale_basis) VALUES ($1, '100', 'lifecycle', 'PENDING', 'es', 'order-record')`, [REG]);
      await submission("cancelled");
      await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by) VALUES ($1, $2, '100', $3, 'lifecycle')`, [REG, SUB, R2]);
    };
    const label = async (disposition: string, carried: string[], facts: Record<string, unknown> = {}) =>
      decisionOf({ kind: "label", order_id: "100", subject_id: "7", carried_returns: carried }, disposition, {
        facts: { reviewed: await captured(active.pg, "label", "7"), ...facts },
      });
    const notification = (key = "received") => decisionOf({ kind: "notification", order_id: "100", key }, "unbindable");
    const history = () => q(`INSERT INTO notification_history (order_id, key, nudge_stage, source) VALUES ('100', 'received', 0, 'orders')`);
    const written = async (d: ReturnType<typeof decisionOf>) => expect((await one(d)).refused).toEqual([]);

    /** Every refusal code the write can produce, one fixture each: the state, then the decision. */
    const cases: Array<[string, () => Promise<ReturnType<typeof decisionOf>>]> = [
      // row
      ["decision-id-reused:<id>", async () => {
        const d = await rowDecision(active.pg, 1, "no-payment-decided");
        await written(d);
        return { ...d, note: "edited" };
      }],
      ["row-already-disposed:1", async () => {
        await written(await rowDecision(active.pg, 1, "no-payment-decided"));
        return rowDecision(active.pg, 1, "no-payment-decided");
      }],
      ["decision-target-changed:row:1", async () => {
        const d = await rowDecision(active.pg, 1, "no-payment-decided");
        return { ...d, target: { ...(d.target as any), quantity: 2 } };
      }],
      ["census-changed:1", async () => {
        // The run's row is not the one reviewed.
        const d = await rowDecision(active.pg, 1, "no-payment-decided");
        return { ...d, facts: { ...d.facts, census: { ...(d.facts as any).census, class: "other" } } };
      }],
      ["row-held-by-live-submission:1", async () => {
        const d = await rowDecision(active.pg, 1, "no-payment-decided");
        await submission("accepted", "accepted_at");
        await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
                   returned_cents, carried_cents, replacement_cents, pay_cents, stripe_funded_cents)
                 VALUES ($1, 'accepted', 1, 'li-1', 1, 'DEVOLUCIÓN', 5000, 5000, 0, 5000, 0)`, [SUB]);
        return d;
      }],
      ["row-has-admitted-obligation:1", async () => {
        const d = await rowDecision(active.pg, 1, "no-payment-decided");
        await submission("cancelled");
        await q(`INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
                 VALUES (gen_random_uuid(), $1, 'process_refund', 'money:x', '{1}', '{}', 'unresolved')`, [SUB]);
        return d;
      }],
      ["census-changed:1", async () => {
        // The row's persisted facts moved since the census (P1-1).
        const d = await rowDecision(active.pg, 1, "no-payment-decided");
        await q(`INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
                   action, confirmed, return_id, return_line_item_id, refunded, credit)
                 VALUES (3, '100', 'li-3', 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, $1, $2, false, false)`, [R1, rli(3)]);
        return d;
      }],
      // shopify_return / label / amphora_record
      ["decision-id-reused:<id>", async () => {
        const d = returnDecision(R1, "closed-without-refund");
        await written(d);
        return { ...d, note: "edited" };
      }],
      [`subject-already-disposed:shopify_return:${R1}`, async () => {
        await written(returnDecision(R1, "closed-without-refund"));
        return returnDecision(R1, "closed-without-refund");
      }],
      [`subject-not-of-order:shopify_return:${R1}`, async () => returnDecision(R1, "closed-without-refund", "200")],
      [`subject-registered:shopify_return:${R2}`, async () => {
        await linkR2();
        return returnDecision(R2, "never-shipped");
      }],
      [`return-not-closed:${R2}`, async () => returnDecision(R2, "closed-without-refund")],
      [`return-not-declined:${R1}`, async () => returnDecision(R1, "declined-request")],
      ["physical-facts-changed:label:7", async () => {
        const d = await label("closed-return-parcel", [R1], { carrier_observation_id: await observed("PQ7", "delivered") });
        return { ...d, facts: { ...d.facts, reviewed: { ...(d.facts as any).reviewed, trackingNumber: "X" } } };
      }],
      ["carried-return-not-of-order:label:7", async () =>
        label("closed-return-parcel", [R1, "gid://shopify/Return/99"], { carrier_observation_id: await observed("PQ7", "delivered") })],
      ["carried-return-registered:label:7", async () => {
        await linkR2();
        return label("never-shipped", [R2], { carrier_observation_id: await observed("PQ7", "not-shipped") });
      }],
      ["carried-return-not-disposed:label:7", async () => label("closed-return-parcel", [R1], { carrier_observation_id: await observed("PQ7", "delivered") })],
      ["carrier-observation-does-not-support:label:7", async () => {
        await written(returnDecision(R1, "closed-without-refund"));
        return label("closed-return-parcel", [R1], { carrier_observation_id: await observed("PQ8", "delivered") });
      }],
      ["physical-evidence-contradicts:label:7:received", async () => {
        await written(returnDecision(R1, "closed-without-refund"));
        await q(`UPDATE cutover_evidence SET payload = $1::jsonb WHERE subject_kind = 'amphora_record' AND subject_id = 'RET 9'`, [
          JSON.stringify({ id: "RET 9", order_id: "SHP 100", carrier_number: "PQ7", items: [{ sku: "SKU-1", quantity: 1, quantity_received: 1 }] }),
        ]);
        return label("never-shipped", [R1], { carrier_observation_id: await observed("PQ7", "not-shipped") });
      }],
      ["historical-settled-unproven:label:7", async () => label("historical-settled", [R1])],
      ["duplicate-unproven:amphora_record:RET 9", async () =>
        decisionOf({ kind: "amphora_record", order_id: "100", subject_id: "RET 9", carried_returns: [R1] }, "duplicate-record", {
          facts: { reviewed: await captured(active.pg, "amphora_record", "RET 9"), duplicate_of: { subject_kind: "label", subject_id: "7" } },
        })],
      // notification
      ["decision-id-reused:<id>", async () => {
        await history();
        const d = notification();
        await written(d);
        return { ...d, note: "edited" };
      }],
      ["notification-already-disposed:100", async () => {
        await history();
        await written(notification());
        return notification();
      }],
      ["notification-not-disposable:100", async () => {
        await history();
        return notification("in_transit");
      }],
      ["notification-unmapped-key:100", async () => {
        await history();
        return notification("devuelto");
      }],
    ];

    it.each(cases.map(([code, setup], n) => ({ code, setup, n })))("#$n $code: the dry run refuses exactly as the write, and writes nothing", async ({ code, setup }) => {
      const d = await setup();
      const expected = code.replace("<id>", d.decision_id);
      const before = await counts();
      const dry = (await disposeText(fileOf(d), false))[0];
      expect(dry).toMatchObject({ result: `refused: ${expected}`, refused: [expected] });
      expect(await counts()).toEqual(before);
      const wet = (await disposeText(fileOf(d), true))[0];
      expect(wet).toMatchObject({ result: `refused: ${expected}`, refused: [expected] });
      expect(await counts()).toEqual(before);
    });

    it("a valid decision: the dry run would dispose and writes nothing, the write then writes; a replay is already recorded in both", async () => {
      await history();
      const decisions = [await rowDecision(active.pg, 1, "no-payment-decided"), returnDecision(R1, "closed-without-refund"), notification()];
      for (const d of decisions) {
        const before = await counts();
        expect((await disposeText(fileOf(d), false))[0]).toMatchObject({ result: expect.stringMatching(/^would dispose /), refused: [] });
        expect(await counts()).toEqual(before);
        expect((await disposeText(fileOf(d), true))[0]).toMatchObject({ result: expect.stringMatching(/^disposed /), refused: [] });
        expect(await counts()).not.toEqual(before);
        const after = await counts();
        for (const write of [false, true]) {
          expect((await disposeText(fileOf(d), write))[0]).toMatchObject({ result: expect.stringMatching(new RegExp(`: decision ${d.decision_id} was already recorded$`)), refused: [] });
        }
        expect(await counts()).toEqual(after);
      }
    });

    it("the CLI: a refused dry run exits 1, a valid one exits 0", async () => {
      const { runRegistrationOps } = await import("@/lib/parcels/registrationOpsCli");
      const { mkdtempSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { tmpdir } = await import("node:os");
      const dir = mkdtempSync(join(tmpdir(), "dispose-dry-"));
      writeFileSync(join(dir, "refused.json"), fileOf(returnDecision(R2, "closed-without-refund")));
      writeFileSync(join(dir, "valid.json"), fileOf(returnDecision(R1, "closed-without-refund")));
      const mint = ((..._a: string[]) => sys) as any;
      const refused = await runRegistrationOps(["dispose", "--decision", join(dir, "refused.json")], mint);
      expect(refused.exitCode).toBe(1);
      expect(refused.errors.join()).toContain(`return-not-closed:${R2}`);
      expect((await runRegistrationOps(["dispose", "--decision", join(dir, "valid.json")], mint)).exitCode).toBe(0);
      expect(await counts()).toEqual({ lines: 0, parcels: 0 });
    });
  });

  // F-B8R3-3 part 2 (Codex review finding 1): a file holds only independent
  // decisions — by explicit stable ids — so its dry run equals its write.
  describe("a decision file holds only independent decisions", () => {
    const counts = async () =>
      (await q(`SELECT (SELECT count(*)::int FROM line_dispositions) AS lines, (SELECT count(*)::int FROM parcel_dispositions) AS parcels`))[0];
    const history = () => q(`INSERT INTO notification_history (order_id, key, nudge_stage, source) VALUES ('100', 'received', 0, 'orders')`);
    const notification = () => decisionOf({ kind: "notification", order_id: "100", key: "received" }, "unbindable");
    const label = async (disposition: string, carried: string[], facts: Record<string, unknown> = {}) =>
      decisionOf({ kind: "label", order_id: "100", subject_id: "7", carried_returns: carried }, disposition, {
        facts: { reviewed: await captured(active.pg, "label", "7"), ...facts },
      });
    const amphora = async (disposition: string, facts: Record<string, unknown> = {}) =>
      decisionOf({ kind: "amphora_record", order_id: "100", subject_id: "RET 9", carried_returns: [R2] }, disposition, {
        facts: { reviewed: await captured(active.pg, "amphora_record", "RET 9"), ...facts },
      });
    /** Both modes refuse the whole file with exactly `codes`, and nothing is written. */
    const refusedInBothModes = async (text: string, codes: string[]) => {
      const before = await counts();
      for (const write of [false, true]) {
        const out = await disposeText(text, write);
        expect(out).toEqual([{ decisionId: "", target: "(file)", result: `refused: ${codes.join("; ")}`, refused: codes }]);
        expect(await counts()).toEqual(before);
      }
    };

    const cases: Array<[string, () => Promise<{ text: string; codes: string[] }>]> = [
      ["the same row twice", async () => {
        const a = await rowDecision(active.pg, 1, "no-payment-decided");
        const b = await rowDecision(active.pg, 1, "paid-outside");
        return { text: fileOf(a, b), codes: ["decision-file-same-target:row:1"] };
      }],
      ["the same subject twice (review case 1)", async () => ({
        text: fileOf(returnDecision(R1, "closed-without-refund"), returnDecision(R1, "never-shipped")),
        codes: [`decision-file-same-target:shopify_return:${R1}`],
      })],
      ["the same notification twice", async () => {
        await history();
        return { text: fileOf(notification(), notification()), codes: ["decision-file-same-target:notification:100"] };
      }],
      ["a label carrying a return disposed in the same file (review case 2)", async () => ({
        text: fileOf(returnDecision(R1, "closed-without-refund"), await label("closed-return-parcel", [R1], { carrier_observation_id: await observed("PQ7", "delivered") })),
        codes: [`decision-file-depends:label:7:carried:${R1}`],
      })],
      ["a duplicate whose twin is disposed in the same file", async () => {
        await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'amphora_record', 'RET 10', $1::jsonb)`, [
          JSON.stringify({ id: "RET 10", order_id: "SHP 100", carrier_number: "1Z9", items: [] }),
        ]);
        const twin = decisionOf({ kind: "amphora_record", order_id: "100", subject_id: "RET 10", carried_returns: [R2] }, "historical-settled", {
          facts: { reviewed: await captured(active.pg, "amphora_record", "RET 10") },
        });
        const dup = await amphora("duplicate-record", { duplicate_of: { subject_kind: "amphora_record", subject_id: "RET 10" } });
        return { text: fileOf(twin, dup), codes: ["decision-file-depends:amphora_record:RET 9:duplicate_of:amphora_record:RET 10"] };
      }],
    ];

    it.each(cases.map(([name, setup]) => ({ name, setup })))("$name: refused before anything runs, in both modes, writing nothing", async ({ setup }) => {
      const { text, codes } = await setup();
      await refusedInBothModes(text, codes);
    });

    it("a file of independent decisions still runs: the dry run would dispose each, the write disposes each", async () => {
      await history();
      const file = fileOf(
        await rowDecision(active.pg, 2, "no-payment-decided"),
        returnDecision(R1, "closed-without-refund"),
        returnDecision(R2, "never-shipped"),
        notification()
      );
      const before = await counts();
      const dry = await disposeText(file, false);
      expect(dry.map((o) => o.result)).toEqual([
        expect.stringMatching(/^would dispose row 2 /),
        expect.stringMatching(/^would dispose shopify_return gid:\/\/shopify\/Return\/1 /),
        expect.stringMatching(/^would dispose shopify_return gid:\/\/shopify\/Return\/2 /),
        expect.stringMatching(/^would dispose notification 100 /),
      ]);
      expect(await counts()).toEqual(before);
      const wet = await disposeText(file, true);
      expect(wet.map((o) => o.result)).toEqual([
        "disposed row 2 as no-payment-decided",
        `disposed shopify_return ${R1} as closed-without-refund`,
        `disposed shopify_return ${R2} as never-shipped`,
        "disposed notification 100 as unbindable",
      ]);
    });

    /** Run one file: the dry run's outcome per decision equals the write's (would dispose ↔ disposed; the same refusal). */
    const dryEqualsWrite = async (text: string) => {
      const before = await counts();
      const dry = await disposeText(text, false);
      expect(await counts()).toEqual(before);
      const wet = await disposeText(text, true);
      expect(dry.map((o) => [o.decisionId, o.refused])).toEqual(wet.map((o) => [o.decisionId, o.refused]));
      dry.forEach((o, n) => {
        if (o.refused.length === 0) {
          expect(o.result).toMatch(/^would dispose /);
          expect(wet[n].result).toMatch(/^disposed /);
        }
      });
      return wet;
    };

    it("review case 1 in two files, in order: each file's dry run equals its write", async () => {
      const first = returnDecision(R1, "closed-without-refund");
      const second = returnDecision(R1, "never-shipped");
      expect((await dryEqualsWrite(fileOf(first)))[0].refused).toEqual([]);
      expect((await dryEqualsWrite(fileOf(second)))[0].refused).toEqual([`subject-already-disposed:shopify_return:${R1}`]);
    });

    it("review case 2 in two files, in order: both succeed, each file's dry run equals its write", async () => {
      const ret = returnDecision(R1, "closed-without-refund");
      const parcel = await label("closed-return-parcel", [R1], { carrier_observation_id: await observed("PQ7", "delivered") });
      expect((await dryEqualsWrite(fileOf(ret)))[0].result).toBe(`disposed shopify_return ${R1} as closed-without-refund`);
      expect((await dryEqualsWrite(fileOf(parcel)))[0].result).toBe("disposed label 7 as closed-return-parcel");
    });
  });
});

describe("F-R4-1 (M2): physical dispositions cite a stored carrier observation; no-shopify-return; carrier drift (n)", () => {
  beforeAll(async () => {
    await active.ready;
  });
  beforeEach(async () => {
    await active.reset();
    await seed(active.pg);
  });
  const q = async (text: string, params: any[] = []) => (await active.pg.query(text, params)).rows;
  const labelDecision = async (disposition: string, carried: string[], facts: Record<string, unknown>) =>
    decisionOf({ kind: "label", order_id: "100", subject_id: "7", carried_returns: carried }, disposition, {
      facts: { reviewed: await captured(active.pg, "label", "7"), ...facts },
    });
  const correosRead = async (events: unknown[], status = "matched") => {
    const id = randomUUID();
    await q(
      `INSERT INTO carrier_observations (id, order_id, subject_kind, subject_id, locator, carrier, source, read_status, outcome, events, observed_by, payload, read_at)
       VALUES ($1, '100', 'label', '7', 'PQ7', 'CORREOS', 'correos', $2, 'unknown', $3::jsonb, 'correos-localizador', '{}', now())`,
      [id, status, JSON.stringify(events)]
    );
    return id;
  };
  const interpreting = async (readId: string, outcome: string) => {
    const id = randomUUID();
    await q(
      `INSERT INTO carrier_observations (id, order_id, subject_kind, subject_id, locator, carrier, source, basis, based_on, outcome, events, observed_by, payload, read_at)
       VALUES ($1, '100', 'label', '7', 'PQ7', 'CORREOS', 'operator', 'interprets-read', $2, $3, '["Admitido"]', 'santi', '{}', now())`,
      [id, readId, outcome]
    );
    return id;
  };
  const drift = async () => {
    const { POSTCONDITIONS } = await import("@/lib/parcels/cutover");
    return (await active.readQuery(POSTCONDITIONS.n.query())).rows.map((r: any) => `${r.subject_kind}:${r.subject_id}:${r.problem}`);
  };

  it("the cited observation must be a person's, of this subject and number, with an outcome the disposition needs; the writer keeps it", async () => {
    await one(returnDecision(R1, "closed-without-refund"));
    const read = await correosRead([{ codEvento: "I010000V" }]);
    // A Correos read carries no outcome: citing it is no support.
    expect((await one(await labelDecision("closed-return-parcel", [R1], { carrier_observation_id: read }))).result).toBe(
      "refused: carrier-observation-does-not-support:label:7"
    );
    // Another subject's observation is no support either.
    const other = await observed("1Z9", "delivered", ["amphora_record", "RET 9"]);
    expect((await one(await labelDecision("closed-return-parcel", [R1], { carrier_observation_id: other }))).result).toBe(
      "refused: carrier-observation-does-not-support:label:7"
    );
    const ok = await interpreting(read, "delivered");
    expect((await one(await labelDecision("closed-return-parcel", [R1], { carrier_observation_id: ok }))).result).toBe(
      "disposed label 7 as closed-return-parcel"
    );
    const [e] = await q(`SELECT evidence FROM parcel_dispositions WHERE subject_kind = 'label' AND subject_id = '7'`);
    expect(e.evidence.carrier_observation).toMatchObject({ id: ok, outcome: "delivered", based_on: read, locator: "PQ7", source: "operator" });
    expect(await drift()).toEqual([]);
  });

  it("an observation that says otherwise refuses the disposition (at the write), and fails n when it arrives later", async () => {
    await one(returnDecision(R1, "closed-without-refund"));
    const notShipped = await observed("PQ7", "not-shipped");
    const shipped = await observed("PQ7", "shipped");
    expect((await one(await labelDecision("never-shipped", [R1], { carrier_observation_id: notShipped }))).result).toBe(
      "refused: carrier-evidence-contradicted:label:7"
    );
    await active.reset();
    await seed(active.pg);
    await one(returnDecision(R1, "closed-without-refund"));
    const alone = await observed("PQ7", "not-shipped");
    expect((await one(await labelDecision("never-shipped", [R1], { carrier_observation_id: alone }))).result).toBe("disposed label 7 as never-shipped");
    expect(await drift()).toEqual([]);
    // Later, the carrier scans it — on another subject of the order with the same number.
    await q(`UPDATE cutover_evidence SET payload = $1::jsonb WHERE subject_kind = 'amphora_record' AND subject_id = 'RET 9'`, [
      JSON.stringify({ id: "RET 9", order_id: "SHP 100", carrier_number: "pq-7", items: [] }),
    ]);
    await observed("PQ7", "delivered", ["amphora_record", "RET 9"]);
    expect(await drift()).toEqual(["label:7:carrier-evidence-contradicted"]);
    expect(shipped).toBeTruthy();
  });

  it("n: a newer matched Correos read with other events than the one interpreted is carrier drift", async () => {
    await one(returnDecision(R1, "closed-without-refund"));
    const read = await correosRead([{ codEvento: "A090000V" }]);
    const obs = await interpreting(read, "not-shipped");
    expect((await one(await labelDecision("never-shipped", [R1], { carrier_observation_id: obs }))).result).toBe("disposed label 7 as never-shipped");
    // The re-read before verify: same events — no drift; an unmatched answer is no evidence.
    await correosRead([{ codEvento: "A090000V" }]);
    await correosRead([], "no-trace-or-other-number");
    expect(await drift()).toEqual([]);
    // Correos admitted it since.
    await correosRead([{ codEvento: "A090000V" }, { codEvento: "A010000V" }]);
    expect(await drift()).toEqual(["label:7:carrier-evidence-changed"]);
  });

  it("no-shopify-return: only on an order whose capture lists no Shopify return, with no confirmed row and no live submission", async () => {
    // Order 300: an Amphora record and nothing in Shopify.
    await q(`INSERT INTO orders (id, order_number) VALUES ('300', '#300')`);
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('300', 'order_returns', '300', '{"returns":[]}')`);
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('300', 'amphora_record', 'SHP 300', $1::jsonb)`, [
      JSON.stringify({ id: "SHP 300", internal_status: "PENDING", items: [] }),
    ]);
    const decision = async (order: string, id: string) =>
      decisionOf({ kind: "amphora_record", order_id: order, subject_id: id, carried_returns: [] }, "no-shopify-return", {
        facts: { reviewed: await captured(active.pg, "amphora_record", id), resolution: "Amphora request; nothing left the warehouse; customer answered by mail" },
      });
    // Order 100 has Shopify returns.
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'order_returns', '100', $1::jsonb)`, [
      JSON.stringify({ returns: [R1, R2] }),
    ]);
    expect((await one(await decision("100", "RET 9"))).result).toBe("refused: order-has-shopify-return:100");
    await q(`INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed, action, confirmed, refunded, credit)
             VALUES (30, '300', 'li-30', 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, false, false)`);
    expect((await one(await decision("300", "SHP 300"))).result).toBe("refused: order-has-confirmed-row:300");
    await q(`UPDATE productsorder SET confirmed = false WHERE id = 30`);
    // Codex code review 1: a submission that holds its lines (here processing, awaiting its Shopify return) is live.
    await q(`INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, email_locale, email_locale_basis,
               return_leg_cents, outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
               stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at)
             VALUES ('33333333-3333-4333-8333-000000000300', '300', 'processing', 'agreed', 'refund', 'CORREOS', 'es', 'request', 0,0,0,0,0,0,0,0,0,0, now())`);
    expect((await one(await decision("300", "SHP 300"))).result).toBe("refused: order-has-live-submission:300");
    await q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = '33333333-3333-4333-8333-000000000300'`);
    // A marker that does not state its returns as an array states nothing.
    await q(`UPDATE cutover_evidence SET payload = '{}' WHERE subject_kind = 'order_returns' AND order_id = '300'`);
    expect((await one(await decision("300", "SHP 300"))).result).toBe("refused: order-has-shopify-return:300");
    await q(`UPDATE cutover_evidence SET payload = '{"returns":[]}' WHERE subject_kind = 'order_returns' AND order_id = '300'`);
    expect((await one(await decision("300", "SHP 300"))).result).toBe("disposed amphora_record SHP 300 as no-shopify-return");
  });
});

// ── the races, on two real connections ───────────────────────────────────────
describe.skipIf(!pg16Available)("change 4 on PostgreSQL 16: the order lock serializes every subject-decision writer", () => {
  let pg16: Awaited<ReturnType<typeof startPg16>>;
  beforeAll(async () => {
    pg16 = await startPg16();
    active = pg16;
  }, 60_000);
  afterAll(async () => {
    await pg16?.stop();
  });
  let run = "";
  beforeEach(async () => {
    await pg16.reset();
    await seed(pg16.pool as any);
    run = await publishedRun(pg16.pool as any);
  });
  const lockWaiters = (n: number) => waitForLockWaiters(pg16.pool as any, n);

  /**
   * Hold the orders' rows, start `first` and wait until it either waits on a
   * lock or has already finished (a writer that takes another lock first, like
   * the notification binder, never queues on the order row), start `second` and
   * wait until it waits too, release: `first` is ahead of `second` in every case.
   * Observed lock waits, never sleeps, decide the order.
   */
  async function inOrder<A, B>(first: () => Promise<A>, second: () => Promise<B>, orders: string[] = ["100"]): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const holder = await pg16.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM orders WHERE id = ANY ($1::text[]) ORDER BY id FOR UPDATE`, [orders]);
      let firstDone = false;
      const a = first().finally(() => {
        firstDone = true;
      });
      const aSettled = a.then(() => undefined, () => undefined);
      await Promise.race([aSettled, lockWaiters(1)]);
      const b = second();
      await lockWaiters(firstDone ? 1 : 2);
      await holder.query("COMMIT");
      const [ra] = await Promise.allSettled([a]);
      const [rb] = await Promise.allSettled([b]);
      return [ra, rb];
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  }
  const legacy = () => import("@/lib/parcels/legacyParcel");
  const decideR2 = async () =>
    (await legacy()).recordParcelDecision(sys as any, {
      decisionId: randomUUID(),
      orderId: "100", payload: { returns: [R2], method: "CORREOS", amphoraReturnId: null, labelId: null }, decidedBy: "santi", censusRunId: run, evidence: {},
    });
  const rejection = (r: PromiseSettledResult<unknown>) => (r.status === "rejected" ? String((r.reason as any)?.cause?.message ?? (r.reason as any)?.message) : null);

  it("F-R4-2 (M4): a carrier number claimed by another order while a decide waits on the number lock refuses that decide", async () => {
    // Order 200: one captured return and one captured label carrying PQ-7.
    const R3 = "gid://shopify/Return/3";
    await pg16.pool.query(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
         action, confirmed, return_id, return_line_item_id, refunded, credit)
       VALUES (3, '200', 'li-3', 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, $1, $2, false, false)`,
      [R3, rli(3)]
    );
    await pg16.pool.query(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('200', 'shopify_return', $1, $2::jsonb)`, [
      R3, JSON.stringify({ orderGid: "gid://shopify/Order/200", status: "OPEN", lines: [{ returnLineItemId: rli(3), quantity: 1, sku: "SKU-3" }] }),
    ]);
    await pg16.pool.query(`INSERT INTO return_labels (id, order_id, tracking_number, pdf_base64) VALUES (8, '200', 'PQ-7', 'x')`);
    await pg16.pool.query(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('200', 'label', '8', '{"trackingNumber":"PQ-7"}')`);
    const { recordOrderDecisions } = await import("@/lib/parcels/orderDecision");
    const { CUTOVER_NUMBER_LOCK_KEY } = await import("@/lib/parcels/locks");
    const decision = { decisionId: randomUUID(), payload: { returns: [R3], method: "CORREOS" as const, amphoraReturnId: null, labelId: 8 }, censusRunId: run, numberKey: "PQ7", evidence: {} };
    const holder = await pg16.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT pg_advisory_xact_lock($1::bigint)`, [CUTOVER_NUMBER_LOCK_KEY]);
      const write = recordOrderDecisions(sys as any, "200", "santi", [decision]).then(() => "decided", (e) => String(e?.cause?.message ?? e?.message));
      await lockWaiters(1);
      // Meanwhile order 100's decision claiming the same number commits.
      await holder.query(
        `INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
         VALUES (gen_random_uuid(), '100', $1::jsonb, 'santi', '{"number_key":"PQ7"}'::jsonb)`,
        [JSON.stringify({ returns: [R1], method: "CORREOS", amphoraReturnId: null, labelId: null })]
      );
      await holder.query("COMMIT");
      expect(await write).toBe("number-claimed:PQ7");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM parcel_decisions WHERE order_id = '200'`)).rows).toEqual([{ n: 0 }]);
  }, 30_000);

  it("dispose then decide: the decision is refused (the disposition committed first)", async () => {
    const [d, c] = await inOrder(() => one(returnDecision(R2, "never-shipped")), decideR2);
    expect(d).toMatchObject({ status: "fulfilled", value: { refused: [] } });
    expect(rejection(c)).toBe("decision-subject-disposed:100");
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM parcel_decisions`)).rows).toEqual([{ n: 0 }]);
  }, 30_000);

  it("decide then dispose: an unrecorded decision does not block the disposition; recording it afterwards is refused (held)", async () => {
    const [c, d] = await inOrder(decideR2, () => one(returnDecision(R2, "never-shipped")));
    expect(c.status).toBe("fulfilled");
    expect(d).toMatchObject({ status: "fulfilled", value: { refused: [] } });
    const recorded = await (await legacy()).recordLegacyParcel(sys as any, (c as PromiseFulfilledResult<string>).value);
    expect(recorded).toEqual({ ok: false, held: "decision-subject-disposed:100" });
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM parcel_registrations`)).rows).toEqual([{ n: 0 }]);
  }, 30_000);

  it("record then dispose: the return is registered, so the disposition is refused", async () => {
    const decisionId = await decideR2();
    const [r, d] = await inOrder(() => legacy().then((m) => m.recordLegacyParcel(sys as any, decisionId)), () => one(returnDecision(R2, "never-shipped")));
    expect(r).toMatchObject({ status: "fulfilled", value: { ok: true } });
    expect(d).toMatchObject({ status: "fulfilled", value: { result: `refused: subject-registered:shopify_return:${R2}` } });
  }, 30_000);

  it("dispose then record: the record writer refuses the decision under the same lock; nothing registers", async () => {
    const decisionId = await decideR2();
    const [d, r] = await inOrder(() => one(returnDecision(R2, "never-shipped")), () => legacy().then((m) => m.recordLegacyParcel(sys as any, decisionId)));
    expect(d).toMatchObject({ status: "fulfilled", value: { refused: [] } });
    expect(r).toMatchObject({ status: "fulfilled", value: { ok: false, held: "decision-subject-disposed:100" } });
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM parcel_registrations`)).rows).toEqual([{ n: 0 }]);
  }, 30_000);

  it("the same decision twice at once: one writes, the other is a replay; two different decisions at once: one writes, the other is refused", async () => {
    const d = returnDecision(R1, "closed-without-refund");
    const [a, b] = await inOrder(() => one(d), () => one(d));
    expect(a).toMatchObject({ status: "fulfilled", value: { result: `disposed shopify_return ${R1} as closed-without-refund` } });
    expect(b).toMatchObject({ status: "fulfilled", value: { result: `shopify_return ${R1}: decision ${d.decision_id} was already recorded`, refused: [] } });
    const row = await rowDecision(pg16.pool as any, 1, "no-payment-decided");
    const [x, y] = await inOrder(() => one(row), () => one({ ...row, decision_id: crypto.randomUUID() }));
    expect(x).toMatchObject({ status: "fulfilled", value: { refused: [] } });
    expect(y).toMatchObject({ status: "fulfilled", value: { result: "refused: row-already-disposed:1" } });
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM line_dispositions`)).rows).toEqual([{ n: 1 }]);
  }, 30_000);

  it("link vs dispose on one return, both orders: exactly one wins", async () => {
    const reg = "11111111-1111-4111-8111-000000000001";
    const sub = "22222222-2222-4222-8222-000000000002";
    await pg16.pool.query(`INSERT INTO parcel_registrations (id, order_id, origin, status, email_locale, email_locale_basis) VALUES ($1, '100', 'lifecycle', 'PENDING', 'es', 'order-record')`, [reg]);
    await pg16.pool.query(`INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, email_locale, email_locale_basis,
               return_leg_cents, outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
               stripe_charge_cents, waived_cents, owed_cents, residual_cents)
             VALUES ($1, '100', 'cancelled', 'agreed', 'refund', 'CORREOS', 'es', 'request', 0,0,0,0,0,0,0,0,0,0)`, [sub]);
    const link = async () =>
      (await (await import("@/lib/parcels/ops")).link(sys as any, { registrationId: reg, submissionId: sub, shopifyReturnId: R2, by: "santi", evidence: "x" }, { write: true })).result;
    const [l, d] = await inOrder(link, () => one(returnDecision(R2, "never-shipped")));
    expect(l).toMatchObject({ status: "fulfilled", value: expect.stringMatching(/^linked/) });
    expect(d).toMatchObject({ status: "fulfilled", value: { result: `refused: subject-registered:shopify_return:${R2}` } });
    await pg16.reset();
    await seed(pg16.pool as any);
    await pg16.pool.query(`INSERT INTO parcel_registrations (id, order_id, origin, status, email_locale, email_locale_basis) VALUES ($1, '100', 'lifecycle', 'PENDING', 'es', 'order-record')`, [reg]);
    await pg16.pool.query(`INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, email_locale, email_locale_basis,
               return_leg_cents, outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
               stripe_charge_cents, waived_cents, owed_cents, residual_cents)
             VALUES ($1, '100', 'cancelled', 'agreed', 'refund', 'CORREOS', 'es', 'request', 0,0,0,0,0,0,0,0,0,0)`, [sub]);
    const [d2, l2] = await inOrder(() => one(returnDecision(R2, "never-shipped")), link);
    expect(d2).toMatchObject({ status: "fulfilled", value: { refused: [] } });
    expect(l2).toMatchObject({ status: "fulfilled", value: `refused: subject-disposed:shopify_return:${R2}` });
  }, 60_000);

  it("Q7: binding vs disposing one notification, both orders: bound XOR disposed", async () => {
    const reg = "11111111-1111-4111-8111-000000000001";
    await pg16.pool.query(`INSERT INTO parcel_registrations (id, order_id, origin, status, locator, carrier, email_locale, email_locale_basis) VALUES ($1, '100', 'lifecycle', 'PENDING', 'PQ7', 'CORREOS', 'es', 'order-record')`, [reg]);
    await pg16.pool.query(`INSERT INTO notification_history (order_id, key, nudge_stage, source) VALUES ('100', 'received', 0, 'orders')`);
    const { bindNotificationHistory } = await import("@/lib/parcels/cutover");
    const bind = () => bindNotificationHistory(sys as any, { orderId: "100", registrationId: reg, key: "received", by: "santi" });
    const d = decisionOf({ kind: "notification", order_id: "100", key: "received" }, "unbindable");
    const [b, x] = await inOrder(bind, () => one(d));
    expect(b).toMatchObject({ status: "fulfilled", value: { ok: true } });
    expect(x).toMatchObject({ status: "fulfilled", value: { result: "refused: notification-not-disposable:100" } });
  }, 30_000);

  it("P1-8: one decision id, a row decision and a subject decision on DIFFERENT orders at once: one writes, the other is refused (the shared authority)", async () => {
    await pg16.pool.query(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('200', 'shopify_return', 'gid://shopify/Return/3', $1::jsonb)`, [
      JSON.stringify({ orderGid: "gid://shopify/Order/200", status: "CLOSED", lines: [] }),
    ]);
    const row = await rowDecision(pg16.pool as any, 1, "no-payment-decided");
    const subject = { ...returnDecision("gid://shopify/Return/3", "closed-without-refund", "200"), decision_id: row.decision_id };
    // Both wait on their own order (100, 200), released together: neither sees the other's decision row when it checks.
    const [a, b] = await inOrder(() => one(row), () => one(subject), ["100", "200"]);
    const results = [a, b].map((r) => (r as PromiseFulfilledResult<any>).value.result).sort();
    expect(results.filter((r) => r.startsWith("disposed"))).toHaveLength(1);
    expect(results.filter((r) => r === `refused: decision-id-reused:${row.decision_id}`)).toHaveLength(1);
    const { rows } = await pg16.pool.query(`SELECT decision_table FROM disposition_decisions WHERE decision_id = $1`, [row.decision_id]);
    expect(rows).toHaveLength(1);
    const written = await pg16.pool.query(
      `SELECT (SELECT count(*) FROM line_dispositions WHERE decision_id = $1) + (SELECT count(*) FROM parcel_dispositions WHERE decision_id = $1) AS n`,
      [row.decision_id]
    );
    expect(Number(written.rows[0].n)).toBe(1);
  }, 30_000);

  it("P1-1: a row's facts that change while its disposition waits for the lock refuse it (census-changed): tender, under the lock", async () => {
    const d = await rowDecision(pg16.pool as any, 1, "no-payment-decided");
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM orders WHERE id = '100' FOR UPDATE`);
    const pending = one(d);
    await lockWaiters(1);
    await holder.query(`UPDATE productsorder SET credit = true WHERE id = 1`);
    await holder.query("COMMIT");
    holder.release();
    expect((await pending).result).toBe("refused: census-changed:1");
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM line_dispositions`)).rows).toEqual([{ n: 0 }]);
  }, 30_000);

  it("P1-7: a row settled while the record writer waits for the lock refuses the record (row-state-changed); nothing registers", async () => {
    const decisionId = await decideR2();
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM orders WHERE id = '100' FOR UPDATE`);
    const pending = (await legacy()).recordLegacyParcel(sys as any, decisionId);
    await lockWaiters(1);
    await holder.query(`UPDATE productsorder SET refunded = true WHERE id = 2`);
    await holder.query("COMMIT");
    holder.release();
    expect(await pending).toEqual({ ok: false, held: "row-state-changed:100" });
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM parcel_registrations`)).rows).toEqual([{ n: 0 }]);
  }, 30_000);

  it("P1-6: a registration cancelled while the link waits for the lock refuses the link (registration-not-live)", async () => {
    const reg = "11111111-1111-4111-8111-000000000001";
    const sub = "22222222-2222-4222-8222-000000000002";
    await pg16.pool.query(`INSERT INTO parcel_registrations (id, order_id, origin, status, email_locale, email_locale_basis) VALUES ($1, '100', 'lifecycle', 'PENDING', 'es', 'order-record')`, [reg]);
    await pg16.pool.query(`INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, email_locale, email_locale_basis,
               return_leg_cents, outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
               stripe_charge_cents, waived_cents, owed_cents, residual_cents)
             VALUES ($1, '100', 'cancelled', 'agreed', 'refund', 'CORREOS', 'es', 'request', 0,0,0,0,0,0,0,0,0,0)`, [sub]);
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM orders WHERE id = '100' FOR UPDATE`);
    const pending = (await import("@/lib/parcels/ops")).link(sys as any, { registrationId: reg, submissionId: sub, shopifyReturnId: R2, by: "santi", evidence: "x" }, { write: true }).then((o) => o.result);
    await lockWaiters(1);
    await holder.query(`UPDATE parcel_registrations SET state = 'cancelled', cancelled_at = now() WHERE id = $1`, [reg]);
    await holder.query("COMMIT");
    holder.release();
    expect(await pending).toBe(`refused: registration-not-live:${reg}`);
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM registration_links`)).rows).toEqual([{ n: 0 }]);
  }, 30_000);

});
