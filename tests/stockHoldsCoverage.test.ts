import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StockFailure } from "@/lib/stockCoverage";
import { sys } from "./support/verified";
import { censusRun } from "./support/decisions";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import type { SubmissionLineRow } from "@/lib/settlement/ledger";
import { configureShopify } from "./support/serviceEnv";

// Exchange reservation plan R2-4 + R3-1: a line its OWN reserved Amphora hold
// keeps out of `available` is covered by definition and subtracts nothing from
// anyone else; every other open line counts as before; the end of a line is
// the shared terminal predicate. Real ledger SQL in PGlite, Amphora's stock at
// the reader's module boundary.

configureShopify();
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
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as StockFailure | null, reads: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));

const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
const V = "gid://shopify/ProductVariant/11";
const exchangeLine = (po: number, over: Partial<SubmissionLineRow> = {}) =>
  line(po, { action: "CAMBIO", newVariantId: V, payCents: 0, ...over });

/** A hold of row `po` of submission `s`, in `state` (reserved needs Amphora's id). */
async function hold(s: { id: string; orderId: string }, po: number, state = "reserved") {
  const [row] = await q(
    `INSERT INTO amphora_stock_holds (submission_id, order_id, productsorder_id, replacement_variant_id, replacement_sku, units,
       state, unblock_at, amphora_order_id, reserved_at)
     VALUES ($1, $2, $3::int, $4, $4, 1, $5::text, now() + interval '90 days',
             CASE WHEN $5::text = 'reserved' THEN 'API X-' || $3::int::text END, CASE WHEN $5::text = 'reserved' THEN now() END)
     RETURNING id`,
    [s.id, s.orderId, po, V, state]
  );
  return String(row.id);
}

async function stamps(first: string, later: string) {
  await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T10:00:00Z' WHERE id=$1`, [first]);
  await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T11:00:00Z' WHERE id=$1`, [later]);
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  (await import("./support/amphoraStockMock")).resetStock(stock);
});

describe("R2-4: a reserved hold's line is covered and subtracts nothing", () => {
  it("the submission holding the last unit is covered without reading; a later one is not counted against it", async () => {
    const { exchangeCoverage } = await import("@/lib/settlement/stockGate");
    const first = await seedSubmission(env.pg, { orderId: "100", lines: [exchangeLine(1)] });
    const later = await seedSubmission(env.pg, { orderId: "200", lines: [exchangeLine(2)] });
    await stamps(first.id, later.id);
    await hold(first, 1);
    // Amphora already took the first one's unit out of `available`: one more is left.
    stock.available[V] = 1;
    expect(await exchangeCoverage(first.id, [{ variantGid: V, quantity: 1, productsorderId: 1 }])).toEqual({ kind: "covered" });
    expect(stock.reads).toBe(0);
    expect(await exchangeCoverage(later.id, [{ variantGid: V, quantity: 1, productsorderId: 2 }])).toEqual({ kind: "covered" });
    // And with nothing left, the later one is refused — the held unit is not its.
    stock.available[V] = 0;
    expect(await exchangeCoverage(later.id, [{ variantGid: V, quantity: 1, productsorderId: 2 }])).toMatchObject({
      kind: "short",
      short: [{ sku: V, need: 1, available: 0, earlier: 0 }],
    });
  });

  it("accept time (lineCoverage, acceptCoverage) does not count a held line either", async () => {
    const { acceptCoverage, lineCoverage } = await import("@/lib/settlement/stockGate");
    const { openExchangeDemand } = await import("@/lib/settlement/ledger");
    const first = await seedSubmission(env.pg, { orderId: "100", lines: [exchangeLine(1)] });
    await hold(first, 1);
    stock.available[V] = 1;
    expect(await openExchangeDemand()).toEqual([]);
    expect(await acceptCoverage([{ variantGid: V, quantity: 1 }])).toEqual({ kind: "covered" });
    expect(await lineCoverage({ variantGid: V, quantity: 1 }, [])).toEqual({ kind: "covered" });
  });

  it("a hold that is only requested, short or unknown is not held: the line counts as demand", async () => {
    const { openExchangeDemand } = await import("@/lib/settlement/ledger");
    for (const state of ["requested", "short", "unknown"]) {
      await env.reset();
      const s = await seedSubmission(env.pg, { orderId: "100", lines: [exchangeLine(1)] });
      await hold(s, 1, state);
      expect(await openExchangeDemand()).toMatchObject([{ submissionId: s.id, variantGid: V, quantity: 1 }]);
    }
  });

  it("a release that may have reached Amphora ends the exclusion (fails closed)", async () => {
    const { openExchangeDemand } = await import("@/lib/settlement/ledger");
    const s = await seedSubmission(env.pg, { orderId: "100", lines: [exchangeLine(1)] });
    const id = await hold(s, 1);
    const [sh] = await q(`SELECT id FROM return_shipments WHERE submission_id=$1`, [s.id]);
    await q(
      `INSERT INTO shipment_effects (shipment_id, kind, command_key, stock_hold_id) VALUES ($1, 'amphora_reserve_release', $2, $3)`,
      [sh.id, `release:${id}`, id]
    );
    expect(await openExchangeDemand()).toEqual([]); // undispatched: nothing left yet
    await q(
      `UPDATE shipment_effects SET state = 'dispatched', claim_token = gen_random_uuid(), generation = 0, request = '{}', dispatched_at = now()
        WHERE stock_hold_id = $1`,
      [id]
    );
    expect(await openExchangeDemand()).toMatchObject([{ submissionId: s.id }]);
  });

  it("two lines on one SKU: only the reserved one is covered, the other subtracts", async () => {
    const { exchangeCoverage } = await import("@/lib/settlement/stockGate");
    const first = await seedSubmission(env.pg, { orderId: "100", lines: [exchangeLine(1), exchangeLine(2)] });
    const later = await seedSubmission(env.pg, { orderId: "200", lines: [exchangeLine(3)] });
    await stamps(first.id, later.id);
    await hold(first, 1);
    stock.available[V] = 1;
    const both = [
      { variantGid: V, quantity: 1, productsorderId: 1 },
      { variantGid: V, quantity: 1, productsorderId: 2 },
    ];
    expect(await exchangeCoverage(first.id, both)).toEqual({ kind: "covered" });
    expect(await exchangeCoverage(later.id, [{ variantGid: V, quantity: 1, productsorderId: 3 }])).toMatchObject({
      kind: "short",
      short: [{ sku: V, need: 1, available: 1, earlier: 1 }],
    });
  });

  it("another submission's hold on the same row never covers this one (joined on the line's own submission)", async () => {
    const { exchangeCoverage } = await import("@/lib/settlement/stockGate");
    const a = await seedSubmission(env.pg, { orderId: "100", lines: [exchangeLine(1)] });
    await hold(a, 1);
    stock.available[V] = 0;
    expect(await exchangeCoverage(crypto.randomUUID(), [{ variantGid: V, quantity: 1, productsorderId: 1 }])).toMatchObject({
      kind: "unreadable",
    });
  });
});

describe("R3-1: exchangeLineEnded — every terminal clause ends the promise, the holder lock does not", () => {
  const ended = async (submissionId: string) => {
    const { sql } = await import("drizzle-orm");
    const { exchangeLineEnded, exchangeLineEndReason } = await import("@/lib/settlement/ledger");
    const rows: any = await env.readQuery(sql`
      SELECT ${exchangeLineEnded(sql`sl`, sql`s`, sql`p`)} AS ended, ${exchangeLineEndReason(sql`sl`, sql`s`, sql`p`)} AS reason
        FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id JOIN productsorder p ON p.id = sl.productsorder_id
       WHERE sl.submission_id = ${submissionId}`);
    return (rows.rows ?? rows)[0];
  };
  const op = (s: { id: string }, state: string) =>
    q(
      `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
       VALUES (gen_random_uuid(), $1::uuid, 'exchange_order', 'x:' || $1::text, '{1}', '{}', $2)`,
      [s.id, state]
    );

  const clauses: Array<[string, (s: { id: string; orderId: string }) => Promise<unknown>]> = [
    ["cancelled", (s) => q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [s.id])],
    ["settled", (s) => q(`UPDATE submission_lines SET settled_at = now() WHERE submission_id = $1`, [s.id])],
    ["refunded", () => q(`UPDATE productsorder SET refunded = true WHERE id = 1`)],
    [
      "approved",
      (s) =>
        q(
          `INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
           VALUES (1, $1, 'unpaid', 100, 100, 'santi')`,
          [s.id]
        ),
    ],
    ["settled", (s) => op(s, "done")],
    ["voided", (s) => op(s, "void")],
    [
      "manual",
      (s) =>
        q(
          `INSERT INTO settlement_holds (id, submission_id, cause, detail, taken_by, taken_at, resolution, resolved_at, resolved_by, evidence)
           VALUES (gen_random_uuid(), $1, 'operator', '{}', 'santi', now(), 'manual', now(), 'santi', 'paid by hand')`,
          [s.id]
        ),
    ],
    [
      "disposition",
      async (s) =>
        q(
          `INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
           VALUES (1, $1, 'paid-outside', '{}', 'santi', gen_random_uuid(), '{}'::jsonb, $2)`,
          [s.orderId, await censusRun(q, { only: [1] })]
        ),
    ],
  ];

  for (const [reason, end] of clauses) {
    it(`${reason}: ended, and the reason is the clause`, async () => {
      const s = await seedSubmission(env.pg, { orderId: "100", lines: [exchangeLine(1)] });
      expect(await ended(s.id)).toEqual({ ended: false, reason: null });
      await end(s);
      expect(await ended(s.id)).toEqual({ ended: true, reason });
    });
  }

  it("a cancellation holding the submission is a lock, not an end", async () => {
    const s = await seedSubmission(env.pg, { orderId: "100", lines: [exchangeLine(1)] });
    await q(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now() WHERE id = $1`, [s.id]);
    expect(await ended(s.id)).toEqual({ ended: false, reason: null });
  });
});

void sys;
