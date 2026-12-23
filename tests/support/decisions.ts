// Reviewed disposition decisions for tests (lib/parcels/dispositions.ts): a
// row decision is built from the row as persisted — exactly what a person
// would copy into the decision file — with a fresh stable decision id.
import { randomUUID } from "node:crypto";
import type { DispositionDecision, DispositionTarget } from "@/lib/parcels/dispositions";

type Q = { query: (text: string, params?: any[]) => Promise<any> };
/** Any of the tests' query helpers: a pg/PGlite handle's `query`, or a helper returning rows. */
type Run = (text: string, params?: any[]) => Promise<any>;
const rowsOfAny = (r: any): any[] => r?.rows ?? r ?? [];

/**
 * Rev 7 B4 fixture: a residual census run classifying `only` (default: every
 * confirmed row) as `class` with no admission and empty classification facts,
 * and the row's real persisted facts (`residual_row_facts`, drizzle/0018).
 * Published when asked (superseding the published one) — written directly, as
 * a fixture; the real writer and the publication's coverage and decided-run
 * rules are tested in tests/residualCensusRuns.test.ts.
 */
export async function censusRun(run: Run, opts: { publish?: boolean; only?: number[]; cls?: string } = {}): Promise<string> {
  const id = randomUUID();
  const rows = rowsOfAny(
    await run(
      opts.only
        ? `SELECT id, order_id FROM productsorder WHERE id = ANY ($1::int[]) ORDER BY id`
        : `SELECT id, order_id FROM productsorder WHERE confirmed = true ORDER BY id`,
      opts.only ? [opts.only] : []
    )
  );
  await run(`INSERT INTO residual_census_runs (id, operator, scope, state, row_count) VALUES ($1, 'test', 'full', 'open', $2)`, [id, rows.length]);
  for (const r of rows) {
    await run(
      `INSERT INTO residual_census (run_id, productsorder_id, order_id, admits, basis, cap_cents, class, reason, facts, persisted_facts, classified_by)
       VALUES ($1, $2, $3, false, NULL, NULL, $4, 'fixture', '{}'::jsonb, residual_row_facts($2), 'test')`,
      [id, Number(r.id), String(r.order_id), opts.cls ?? "fixture"]
    );
  }
  if (opts.publish) {
    await run(`UPDATE residual_census_runs SET state = 'superseded', superseded_at = now() WHERE state = 'published'`);
    await run(`UPDATE residual_census_runs SET state = 'published', published_at = now() WHERE id = $1`, [id]);
  }
  return id;
}

/**
 * The classification facts the census script states for a row, built by its
 * own builder (lib/settlement/reconcile.ts residualCensusFacts) from the row as
 * persisted — what the census writer checks against the row before it stores a
 * run (`census-observed-changed`). `extra` adds classification evidence.
 */
export async function censusFactsOf(run: Run, productsorderId: number, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const [r] = rowsOfAny(
    await run(
      `SELECT id, order_id, return_id, return_line_item_id, line_item, action, new_variant_id, credit, refunded, price, quantity
         FROM productsorder WHERE id = $1`,
      [productsorderId]
    )
  );
  if (!r) throw new Error(`no row ${productsorderId}`);
  // F-B8R3-4: the row's settled fact, read with the ONE definition (lib/settlement/settled.ts).
  const { settledRow } = await import("@/lib/settlement/settled");
  const { sql } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const settledSql = new PgDialect().sqlToQuery(settledRow(sql.raw("p"))).sql;
  const [s] = rowsOfAny(await run(`SELECT ${settledSql} AS settled FROM productsorder p WHERE p.id = $1`, [productsorderId]));
  const { residualCensusFacts } = await import("@/lib/settlement/reconcile");
  const facts = residualCensusFacts(
    {
      orderId: String(r.order_id), returnId: r.return_id ?? null, returnLineItemId: r.return_line_item_id ?? null,
      lineItemId: String(r.line_item), action: r.action ?? null, newVariantId: r.new_variant_id ?? null,
      credit: r.credit === true, refunded: r.refunded === true, settled: s?.settled === true, price: String(r.price), quantity: Number(r.quantity),
      isReplacement: false,
    },
    { lane: null as any, cls: "fixture" as any, returnStatus: null as any, moneyEffects: [], unattributed: [] } as any
  );
  return { ...facts, ...extra };
}

/** The published census run's id — a fixture run over every confirmed row is published when none is. */
export async function publishedRun(pg: Q): Promise<string> {
  const run: Run = (t, p) => pg.query(t, p);
  const [r] = rowsOfAny(await run(`SELECT id::text AS id FROM residual_census_runs WHERE state = 'published'`));
  return r ? String(r.id) : censusRun(run, { publish: true });
}

export const decisionOf = (
  target: DispositionTarget,
  disposition: string,
  extra: Partial<Pick<DispositionDecision, "facts" | "note" | "decided_by" | "decided_on" | "decision_id">> = {}
): DispositionDecision => ({
  decision_id: extra.decision_id ?? randomUUID(),
  target,
  disposition,
  decided_by: extra.decided_by ?? "santi",
  decided_on: extra.decided_on ?? "2026-12-18",
  facts: extra.facts ?? {},
  note: extra.note ?? "test",
});

/** A row target exactly as the row is persisted. */
export async function rowTarget(pg: Q, productsorderId: number): Promise<DispositionTarget> {
  const {
    rows: [r],
  } = await pg.query(`SELECT id, order_id, return_id, return_line_item_id, quantity FROM productsorder WHERE id = $1`, [productsorderId]);
  if (!r) throw new Error(`no row ${productsorderId}`);
  return {
    kind: "row",
    productsorder_id: Number(r.id),
    order_id: String(r.order_id),
    shopify_return_gid: r.return_id ?? null,
    return_line_item_gid: r.return_line_item_id ?? null,
    quantity: Number(r.quantity),
  };
}

/**
 * A row decision on the PUBLISHED census run (B4): the run's row for it, as
 * reviewed, goes in `facts.census`. A published run that does not classify the
 * row is replaced by a fixture run that does.
 */
export async function rowDecision(pg: Q, productsorderId: number, disposition: string, extra: Parameters<typeof decisionOf>[2] = {}) {
  const run: Run = (t, p) => pg.query(t, p);
  const find = async () =>
    rowsOfAny(
      await run(
        `SELECT c.run_id::text AS run_id, c.class, c.admits, c.basis, c.cap_cents, c.facts, c.persisted_facts
           FROM residual_census c JOIN residual_census_runs r ON r.id = c.run_id AND r.state = 'published'
          WHERE c.productsorder_id = $1`,
        [productsorderId]
      )
    )[0];
  let c = await find();
  if (!c) {
    await censusRun(run, { publish: true });
    c = await find();
  }
  const d = decisionOf(await rowTarget(pg, productsorderId), disposition, {
    ...extra,
    facts: { ...(extra.facts ?? {}), census: {
      class: c.class, admits: c.admits, basis: c.basis, cap_cents: c.cap_cents === null ? null : Number(c.cap_cents),
      facts: c.facts, persisted: c.persisted_facts,
    } },
  });
  return { ...d, census_run_id: String(c.run_id) };
}

/** The file text `registration-ops dispose --decision` reads. */
export const fileOf = (...decisions: DispositionDecision[]) => JSON.stringify(decisions.length === 1 ? decisions[0] : decisions);
