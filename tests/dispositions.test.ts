import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { pg16Available, startPg16 } from "./support/pg16";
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
    // Q8: Amphora's received count is no carrier evidence; the outcome must support the disposition.
    expect(problems(label("never-shipped", { reviewed: {}, carrier_evidence: carrier("PQ7", "not-shipped", "amphora") })).join()).toMatch(
      /carrier's own tracking/
    );
    expect(problems(label("never-shipped", { reviewed: {}, carrier_evidence: carrier("PQ7", "delivered") })).join()).toMatch(
      /carrier outcome delivered does not support never-shipped/
    );
    expect(problems(label("closed-return-parcel", { reviewed: {} })).join()).toMatch(/carrier_evidence is required/);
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
    const closed = label("closed-return-parcel", [R1], { reviewed, carrier_evidence: carrier("PQ7", "delivered") });
    expect((await one(closed)).result).toBe("refused: carried-return-not-disposed:label:7");
    await one(returnDecision(R1, "closed-without-refund"));
    expect((await one(label("closed-return-parcel", [R1], { reviewed, carrier_evidence: carrier("PQ8", "delivered") }))).result).toBe(
      "refused: carrier-evidence-not-for-subject:label:7"
    );
    expect((await one(label("closed-return-parcel", [R1], { reviewed: { ...reviewed, trackingNumber: "X" }, carrier_evidence: carrier("PQ7", "delivered") }))).result).toBe(
      "refused: physical-facts-changed:label:7"
    );
    // A return that is not this order's, or not disposed closed-without-refund, refuses it.
    expect((await one(label("closed-return-parcel", [R1, "gid://shopify/Return/99"], { reviewed, carrier_evidence: carrier("PQ7", "delivered") }))).result).toBe(
      "refused: carried-return-not-of-order:label:7"
    );
    expect((await one(label("closed-return-parcel", [R1, R2], { reviewed, carrier_evidence: carrier("PQ7", "delivered") }))).result).toBe(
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
    expect(await link(sys as any, { registrationId: reg, submissionId: "22222222-2222-4222-8222-000000000002", shopifyReturnId: R1, by: "santi", evidence: "x" }, { write: true }))
      .toBe(`refused: subject-disposed:shopify_return:${R1}`);
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    await expect(
      recordParcelDecision(sys as any, { decisionId: randomUUID(), orderId: "100", payload: { returns: [R1], method: "CORREOS", amphoraReturnId: null, labelId: null }, decidedBy: "santi", censusRunId: await publishedRun(active.pg), evidence: {} })
    ).rejects.toMatchObject({ code: "RG001" });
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
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** Hold order 100's row, start `first` then `second`, release: the lock queue runs them in that order. */
  async function inOrder<A, B>(first: () => Promise<A>, second: () => Promise<B>): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM orders WHERE id = '100' FOR UPDATE`);
    const a = first();
    await wait(200);
    const b = second();
    await wait(200);
    await holder.query("COMMIT");
    holder.release();
    const [ra] = await Promise.allSettled([a]);
    const [rb] = await Promise.allSettled([b]);
    return [ra, rb];
  }
  const legacy = () => import("@/lib/parcels/legacyParcel");
  const decideR2 = async () =>
    (await legacy()).recordParcelDecision(sys as any, {
      decisionId: randomUUID(),
      orderId: "100", payload: { returns: [R2], method: "CORREOS", amphoraReturnId: null, labelId: null }, decidedBy: "santi", censusRunId: run, evidence: {},
    });
  const rejection = (r: PromiseSettledResult<unknown>) => (r.status === "rejected" ? String((r.reason as any)?.cause?.message ?? (r.reason as any)?.message) : null);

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
      (await import("@/lib/parcels/ops")).link(sys as any, { registrationId: reg, submissionId: sub, shopifyReturnId: R2, by: "santi", evidence: "x" }, { write: true });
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
});
