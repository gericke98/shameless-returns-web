import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { lockWaiters, pg16Available, startPg16 } from "./support/pg16";
import { sys } from "./support/verified";
import { fileOf, rowDecision } from "./support/decisions";

// F4 merge Rev 7 B4: the residual census as immutable RUNS — id, operator,
// scope, publication state — published only on exact two-way coverage of the
// residual population; the decide sheet, parcel decisions, row dispositions
// and residual approvals name the published run they were reviewed on, and
// `census-changed` refuses a decision whose reviewed classification no longer
// holds. PGlite for the contract; PostgreSQL 16 for the publication lock.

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
const rli = (id: number) => `gid://shopify/ReturnLineItem/${id}`;
const cutover = () => import("@/lib/parcels/cutover");

/** Order 100: rows 1 and 2 on captured return R1 (CLOSED), and row 3 on no return. */
async function seed(pg: Pg) {
  await pg.query(`INSERT INTO orders (id, order_number) VALUES ('100', '#100')`);
  for (const [id, ret] of [[1, R1], [2, R1], [3, null]] as const) {
    await pg.query(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
         action, confirmed, return_id, return_line_item_id, refunded, credit)
       VALUES ($1, '100', $2, 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, $3, $4, false, false)`,
      [id, `li-${id}`, ret, ret ? rli(id) : null]
    );
  }
  await pg.query(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('100', 'shopify_return', $1, $2::jsonb)`, [
    R1,
    JSON.stringify({ orderGid: "gid://shopify/Order/100", status: "CLOSED", lines: [1, 2].map((i) => ({ returnLineItemId: rli(i), quantity: 1, sku: `SKU-${i}` })) }),
  ]);
}

type Row = import("@/lib/parcels/cutover").ResidualCensusRow;
const row = (po: number, over: Partial<Row> = {}): Row => ({
  productsorderId: po, orderId: "100", admits: false, basis: null, capCents: null, cls: "settled", reason: null, facts: { po }, ...over,
});
/** Records a run through the real writer, each row's facts as the census script states them (plus the test's own). */
const record = async (rows: Row[], orderId: string | null = null) => {
  const { censusFactsOf } = await import("./support/decisions");
  const stated: Row[] = [];
  for (const r of rows) stated.push({ ...r, facts: await censusFactsOf(q, r.productsorderId, r.facts) });
  return (await cutover()).recordResidualCensusRun(sys as any, { operator: "santi", orderId }, stated);
};
const publish = async (run: string) => (await cutover()).publishResidualCensus(sys as any, run);
const q = async (text: string, params: any[] = []) => (await (active.pg ?? active.pool).query(text, params)).rows;
const runs = async () => q(`SELECT id::text AS id, state, operator, scope, row_count FROM residual_census_runs ORDER BY started_at, id`);
const raised = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (error: any) {
    return String(error?.cause?.message ?? error?.message);
  }
};

describe("census runs (B4) on PGlite", () => {
  beforeAll(async () => {
    await active.ready;
  });
  beforeEach(async () => {
    await active.reset();
    await seed(active.pg);
  });

  it("publishes only on exact two-way coverage; a scoped run is diagnostic; a new publication supersedes and keeps the old", async () => {
    const short = await record([row(1), row(2)]);
    expect(await publish(short)).toEqual({ ok: false, refusal: "census-coverage:3|" });
    await q(`INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed, action, confirmed, refunded, credit)
             VALUES (4, '100', 'li-4', 'p', 't', 'M', 'v', '50.00', 1, false, NULL, false, false, false)`);
    const extra = await record([row(1), row(2), row(3), row(4)]);
    expect(await publish(extra)).toEqual({ ok: false, refusal: "census-coverage:|4" });
    const scoped = await record([row(1), row(2), row(3)], "100");
    expect(await publish(scoped)).toEqual({ ok: false, refusal: `census-run-not-publishable:${scoped}` });

    const first = await record([row(1), row(2), row(3)]);
    expect(await publish(first)).toEqual({ ok: true });
    expect(await publish(first)).toEqual({ ok: false, refusal: `census-run-not-publishable:${first}` });
    await expect((await cutover()).publishedCensusRun()).resolves.toMatchObject({ id: first, operator: "santi" });
    const second = await record([row(1), row(2), row(3, { cls: "unpaid", admits: true, basis: "unpaid", capCents: 5000 })]);
    expect(await publish(second)).toEqual({ ok: true });
    const states = Object.fromEntries((await runs()).map((r: any) => [r.id, r.state]));
    expect(states).toEqual({ [short]: "open", [extra]: "open", [scoped]: "open", [first]: "superseded", [second]: "published" });
    expect(await q(`SELECT count(*)::int AS n FROM residual_census WHERE run_id = $1`, [first])).toEqual([{ n: 3 }]);
  });

  it("Q11 A: a row decided on a superseded run keeps its decision only while its facts equal that run's", async () => {
    const first = await record([row(1), row(2), row(3)]);
    expect(await publish(first)).toEqual({ ok: true });
    const { dispose } = await import("@/lib/parcels/dispositions");
    const d = await rowDecision(active.pg, 1, "no-payment-decided");
    expect((await dispose(sys as any, fileOf(d), { write: true }))[0].result).toBe("disposed row 1 as no-payment-decided");
    // Row 1 is out of the population now; a republication over rows 2–3 keeps its decision while its facts hold.
    const second = await record([row(2), row(3)]);
    expect(await publish(second)).toEqual({ ok: true });
    const { checkPostconditions } = await cutover();
    const i = async () => (await checkPostconditions("final")).i;
    expect(await i()).toEqual([]);
    // The decided row's facts change after the decision: postcondition i names it, and a further publication refuses whole.
    await q(`UPDATE productsorder SET refunded = true WHERE id = 1`);
    expect(await i()).toEqual([{ problem: "decided on a superseded run, facts changed", id: 1 }]);
    const third = await record([row(2), row(3)]);
    expect(await publish(third)).toEqual({ ok: false, refusal: "census-decision-facts-changed:1" });
    expect(Object.fromEntries((await runs()).map((r: any) => [r.id, r.state]))).toEqual({ [first]: "superseded", [second]: "published", [third]: "open" });
    // Facts restored: the same decision holds again and the publication goes through.
    await q(`UPDATE productsorder SET refunded = false WHERE id = 1`);
    expect(await publish(third)).toEqual({ ok: true });
  });

  it("runs and their rows are immutable: rows only while open, a run only moves open → published → superseded, nothing is deleted", async () => {
    const run = await record([row(1), row(2), row(3)]);
    expect(await publish(run)).toEqual({ ok: true });
    expect(await raised(q(`UPDATE residual_census SET class = 'x' WHERE run_id = $1`, [run]))).not.toBeNull();
    expect(await raised(q(`DELETE FROM residual_census WHERE run_id = $1`, [run]))).not.toBeNull();
    expect(
      await raised(q(`INSERT INTO residual_census (run_id, productsorder_id, order_id, admits, class, facts, classified_by) VALUES ($1, 1, '100', false, 'x', '{}', 'x')`, [run]))
    ).toMatch(/residual-census-run-closed/);
    expect(await raised(q(`UPDATE residual_census_runs SET operator = 'other' WHERE id = $1`, [run]))).toMatch(/residual-census-run-immutable/);
    expect(await raised(q(`UPDATE residual_census_runs SET state = 'open', published_at = NULL WHERE id = $1`, [run]))).toMatch(/residual-census-run-immutable/);
    expect(await raised(q(`DELETE FROM residual_census_runs WHERE id = $1`, [run]))).not.toBeNull();
  });

  it("postcondition i reads the published run: none, a row it does not classify, an admitted row undecided", async () => {
    const { checkPostconditions } = await cutover();
    const i = async () => (await checkPostconditions("final")).i;
    expect(await i()).toEqual([{ problem: "no published census run", id: null }, ...[1, 2, 3].map((id) => ({ problem: "not classified", id }))]);
    const run = await record([row(1), row(2), row(3, { cls: "unpaid", admits: true, basis: "unpaid", capCents: 5000 })]);
    expect(await publish(run)).toEqual({ ok: true });
    expect(await i()).toEqual([{ problem: "admitted residual undecided", id: 3 }]);
  });

  // F-R5-2 (rehearsal 5, #312201 row 1189): every row disposition is terminal —
  // nothing pays for the row from then on (dispositions.ts writeRow; the approval
  // writer refuses it, `row-disposed`) — so each one decides an admitted row.
  it.each(["paid-outside", "not-a-return", "no-payment-decided"])("F-R5-2: an admitted row disposed %s is decided (postcondition i clears)", async (disposition) => {
    const { checkPostconditions } = await cutover();
    const i = async () => (await checkPostconditions("final")).i;
    const run = await record([row(1), row(2), row(3, { cls: "unpaid", admits: true, basis: "unpaid", capCents: 5000 })]);
    expect(await publish(run)).toEqual({ ok: true });
    expect(await i()).toEqual([{ problem: "admitted residual undecided", id: 3 }]);
    const { dispose } = await import("@/lib/parcels/dispositions");
    const d = await rowDecision(active.pg, 3, disposition);
    expect((await dispose(sys as any, fileOf(d), { write: true }))[0].result).toBe(`disposed row 3 as ${disposition}`);
    expect(await i()).toEqual([]);
    // The published run is the reviewed snapshot: it still admits the row, with its cap.
    expect(await q(`SELECT admits, cap_cents FROM residual_census WHERE run_id = $1 AND productsorder_id = 3`, [run])).toEqual([{ admits: true, cap_cents: 5000 }]);
  });

  it("a row disposition is decided on the published run's row as reviewed: a re-published census that changed it refuses (census-changed)", async () => {
    const first = await record([row(1), row(2), row(3, { cls: "unpaid", admits: true, basis: "unpaid", capCents: 5000 })]);
    expect(await publish(first)).toEqual({ ok: true });
    const d = await rowDecision(active.pg, 3, "no-payment-decided");
    expect(d.census_run_id).toBe(first);
    const second = await record([row(1), row(2), row(3, { cls: "unpaid", admits: true, basis: "unpaid", capCents: 4000 })]);
    expect(await publish(second)).toEqual({ ok: true });
    const { dispose } = await import("@/lib/parcels/dispositions");
    // The reviewed snapshot names a run that is no longer published, or a classification it no longer has.
    expect((await dispose(sys as any, fileOf(d), { write: true }))[0].result).toBe("refused: census-changed:3");
    expect((await dispose(sys as any, fileOf({ ...d, census_run_id: second } as any), { write: true }))[0].result).toBe("refused: census-changed:3");
    const again = await rowDecision(active.pg, 3, "no-payment-decided");
    expect((await dispose(sys as any, fileOf(again), { write: true }))[0].result).toBe("disposed row 3 as no-payment-decided");
    expect(await q(`SELECT census_run_id::text AS run, evidence -> 'census' ->> 'cap_cents' AS cap FROM line_dispositions WHERE productsorder_id = 3`)).toEqual([
      { run: second, cap: "4000" },
    ]);
  });

  it("review P1-2: the run stores each row's persisted facts (residual_row_facts) and refuses rows whose stated facts are no longer the row's", async () => {
    const run = await record([row(1), row(2), row(3)]);
    const [stored] = await q(`SELECT persisted_facts AS f FROM residual_census WHERE run_id = $1 AND productsorder_id = 1`, [run]);
    const [now] = await q(`SELECT residual_row_facts(1) AS f`);
    expect(stored.f).toEqual(now.f);
    expect(stored.f).toMatchObject({ row: { return_id: R1, credit: false, refunded: false }, basket: [1, 2], operations: [], submission_lines: [] });
    // The classification read the row before it changed: the whole run is refused, nothing written.
    const { censusFactsOf } = await import("./support/decisions");
    const stale = { ...row(1), facts: await censusFactsOf(q, 1) };
    await q(`UPDATE productsorder SET refunded = true WHERE id = 1`);
    const before = (await runs()).length;
    const refused = await raised((await cutover()).recordResidualCensusRun(sys as any, { operator: "santi", orderId: null }, [stale]));
    expect(refused).toMatch(/^census-observed-changed:/);
    expect(await runs()).toHaveLength(before);
  });

  it("F-B8R3-4: the row's settled fact is a stated fact — a run stating it wrong, or not at all, is refused; persisted facts carry its inputs", async () => {
    const { censusFactsOf } = await import("./support/decisions");
    const stated = await censusFactsOf(q, 2);
    expect(stated).toMatchObject({ refunded: false, settled: false });
    const before = (await runs()).length;
    const wrong = await raised((await cutover()).recordResidualCensusRun(sys as any, { operator: "santi", orderId: null }, [{ ...row(2), facts: { ...stated, settled: true } }]));
    expect(wrong).toMatch(/^census-observed-changed:/);
    const { settled: _omitted, ...missing } = stated;
    const absent = await raised((await cutover()).recordResidualCensusRun(sys as any, { operator: "santi", orderId: null }, [{ ...row(2), facts: missing }]));
    expect(absent).toMatch(/^census-observed-changed:/);
    expect(await runs()).toHaveLength(before);
    // residual_row_facts holds the settled fact's inputs (refunded, every operation's state), so a later change is census-changed.
    const run = await record([row(2)]);
    const [stored] = await q(`SELECT persisted_facts AS f FROM residual_census WHERE run_id = $1 AND productsorder_id = 2`, [run]);
    expect(stored.f).toMatchObject({ row: { refunded: false }, operations: [] });
  });

  it("the decide sheet needs the published run and names it; a parcel decision keeps the run's snapshot and the registration revalidates it", async () => {
    const ops = await import("@/lib/parcels/ops");
    await expect(ops.sheet({ stage: "decide" })).rejects.toThrow(/no published residual census run/);
    const first = await record([row(1), row(2), row(3)]);
    expect(await publish(first)).toEqual({ ok: true });
    const all = ops.parseSheet(await ops.sheet({ stage: "decide" }));
    // The return, and a fact line per row it holds: every line names the run.
    expect(all.map((r) => [r.subject_kind, r.census_run_id])).toEqual([["shopify_return", first], ["row", first], ["row", first]]);
    const printed = all.filter((r) => r.subject_kind !== "row");
    // F-R5-3: no lane to print (no record, label or owner), so no suggestion; the person names the parcel and its lane.
    expect(printed.map((r) => [r.suggested_parcel, r.suggestion_refused])).toEqual([["", "method (none)"]]);
    // A sheet naming no run, or a run that is not published, decides nothing.
    const withRun = (run: string) =>
      [ops.SHEET_COLUMNS.join(","), ...printed.map((r) => ops.SHEET_COLUMNS.map((c) => (c === "census_run_id" ? run : c === "parcel" ? "100-1" : c === "method" ? "CORREOS" : c === "suggestion_refused" ? "" : r[c])).join(","))].join("\n") + "\n";
    expect((await ops.decide(sys as any, withRun(""), "santi", { write: true }))[0].refused).toEqual([
      "census_run_id: one published census run on every row of the parcel (found none)",
    ]);
    const scoped = await record([row(1)], "100");
    expect((await ops.decide(sys as any, withRun(scoped), "santi", { write: true }))[0].result).toBe(`refused: census-run-not-published:${scoped}`);
    const [decided] = await ops.decide(sys as any, withRun(first), "santi", { write: true });
    expect(decided.result).toBe("decided");
    const [d] = await q(`SELECT evidence -> 'census' AS census FROM parcel_decisions WHERE id = $1`, [decided.decisionId]);
    expect(d.census).toEqual({
      run_id: first,
      rows: [1, 2].map((po) => ({ productsorder_id: po, admits: false, basis: null, cap_cents: null, class: "settled", facts: expect.objectContaining({ po }) })),
    });
    // Re-published with a material fact of row 2 changed: the decision is held, nothing written.
    const second = await record([row(1), row(2, { facts: { po: 2, shopify_return_status: "OPEN" } }), row(3)]);
    expect(await publish(second)).toEqual({ ok: true });
    const { importLegacyParcel } = await import("@/lib/parcels/legacyParcel");
    expect(await importLegacyParcel(sys as any, decided.decisionId!)).toEqual({ ok: false, held: `census-changed:decision:${decided.decisionId}` });
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 0 }]);
  });
});

describe.skipIf(!pg16Available)("census publication on PostgreSQL 16 (B4)", () => {
  let pg16: Awaited<ReturnType<typeof startPg16>>;
  beforeAll(async () => {
    pg16 = await startPg16();
    active = pg16;
  }, 60_000);
  afterAll(async () => {
    await pg16?.stop();
  });
  beforeEach(async () => {
    await pg16.reset();
    await seed(pg16.pool as any);
  });

  it("a publication waits for a disposition that checked the published run, and its coverage sees what that disposition committed", async () => {
    const first = await record([row(1), row(2), row(3, { cls: "unpaid", admits: true, basis: "unpaid", capCents: 5000 })]);
    expect(await publish(first)).toEqual({ ok: true });
    const d = await rowDecision(pg16.pool as any, 3, "no-payment-decided");
    // The next run was classified while row 3 was still in the population.
    const next = await record([row(1), row(2), row(3, { cls: "unpaid", admits: true, basis: "unpaid", capCents: 5000 })]);
    // Stall the disposition at its INSERT — after its order, row and census locks.
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE line_dispositions IN EXCLUSIVE MODE`);
    const { dispose } = await import("@/lib/parcels/dispositions");
    const disposing = dispose(sys as any, fileOf(d), { write: true });
    await lockWaiters(pg16.pool as any, 1);
    const publishing = publish(next);
    await lockWaiters(pg16.pool as any, 2);
    await holder.query("COMMIT");
    holder.release();
    expect((await disposing)[0].result).toBe("disposed row 3 as no-payment-decided");
    // Row 3 left the population when the disposition committed: the run's row for it is extra.
    expect(await publishing).toEqual({ ok: false, refusal: "census-coverage:|3" });
  });
});
