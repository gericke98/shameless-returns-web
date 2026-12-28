import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { pg16Available, startPg16 } from "./support/pg16";
import { planFor, seedSubmission, admissionIdentity } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { censusRun, fileOf, rowDecision } from "./support/decisions";

// F4-4a §4 / R3-1 on the real SQL: receipt is decided per (registration, SKU)
// over the WHOLE parcel, net of every reservation, and admission reserves the
// received units it spends — once, in its CAS statement, under the parcel lock.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let active: { db: any; transact: (s: any[]) => Promise<any>; readQuery: (s: any) => Promise<any> };
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return active.db;
    },
    transact: (s: any[]) => active.transact(s),
    readQuery: (s: any) => active.readQuery(s),
  } as any)
);

type Q = { query: (text: string, params?: any[]) => Promise<any> };
const rows = async (pg: Q, text: string, params: any[] = []) => (await pg.query(text, params)).rows;

/**
 * Two accepted submissions of order 100 travelling in ONE parcel (A's
 * registration): A owns row 1, B owns row 2, both of SKU `SKU-1`, counted
 * `received` units.
 */
async function sharedParcel(pg: Q, received: number | null) {
  const a = await seedSubmission(pg as any, { lines: [line(1)], parcel: { received: "none" } });
  const b = await seedSubmission(pg as any, { lines: [line(2)], parcel: false });
  const reg = a.registrationId!;
  await pg.query(`INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
                  VALUES ($1, '100', $2, 'gid://shopify/Return/1', 'lifecycle')`, [reg, b.id]);
  await pg.query(`INSERT INTO return_shipments (submission_id, order_id, method, registration_id) VALUES ($1, '100', 'CORREOS', $2)`, [b.id, reg]);
  await pg.query(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                    shopify_return_line_item_id, sku, quantity, source)
                  VALUES ($1, 'live', '100', 2, $2, $3, 'SKU-1', 1, 'checked_request')`, [reg, b.id, b.lines[0].returnLineItemId]);
  if (received !== null) {
    await pg.query(`UPDATE parcel_registrations SET status = 'RECEIVED', received_items = $2::jsonb, received_observed_at = now(), count_state = 'counted' WHERE id = $1`,
      [reg, JSON.stringify({ "SKU-1": received })]);
  }
  return { a, b, reg };
}

const admit = async (s: Awaited<ReturnType<typeof seedSubmission>>) => {
  const { insertAdmission } = await import("@/lib/settlement/ledger");
  const plan = planFor(s);
  return insertAdmission(sys, { ...admissionIdentity(),
    submissionId: s.id,
    rows: s.lines.map((l: any) => l.productsorderId),
    seenSeq: 0,
    ops: plan.ops,
    reverseFulfillment: plan.reverseFulfillment,
  });
};
const coverage = async (ids: number[]) => (await import("@/lib/parcels/receipt")).receiptCoverage(ids);

describe("receipt per parcel (PGlite)", () => {
  const env = settlementDatabase();
  beforeAll(async () => {
    await env.ready;
    active = env as any;
  });
  beforeEach(async () => {
    active = env as any;
    await env.reset();
  });

  it("one unit for two submissions' rows of one SKU: BOTH short — no ordering decides who is paid", async () => {
    const { a, b } = await sharedParcel(env.pg, 1);
    expect((await coverage([1, 2])).map((c) => c.outcome)).toEqual(["short", "short"]);
    expect(await admit(a)).toMatchObject({ admitted: false });
    expect(await admit(b)).toMatchObject({ admitted: false });
    expect(await rows(env.pg, "SELECT * FROM receipt_reservations")).toEqual([]);
  });

  it("two units: both covered, each admission reserves its own unit once", async () => {
    const { a, b } = await sharedParcel(env.pg, 2);
    expect(await admit(a)).toMatchObject({ admitted: true });
    expect(await admit(b)).toMatchObject({ admitted: true });
    expect(await rows(env.pg, "SELECT productsorder_id, units, source FROM receipt_reservations ORDER BY productsorder_id")).toEqual([
      { productsorder_id: 1, units: 1, source: "admission" },
      { productsorder_id: 2, units: 1, source: "admission" },
    ]);
  });

  it("a human allocation splits a short SKU: the allocated row is covered, the other stays short", async () => {
    const { a, b, reg } = await sharedParcel(env.pg, 1);
    await env.pg.query(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by, evidence)
                        VALUES (1, $1, '100', 'SKU-1', 1, 'allocation', 'santi', '{"why":"photo of one garment"}')`, [reg]);
    expect((await coverage([1, 2])).map((c) => c.outcome)).toEqual(["covered", "short"]);
    expect(await admit(a)).toMatchObject({ admitted: true });
    expect(await admit(b)).toMatchObject({ admitted: false });
  });

  it("a refunded sibling's historical reservation consumes the unit first", async () => {
    const { b, reg } = await sharedParcel(env.pg, 1);
    await env.pg.query(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
                        VALUES (1, $1, '100', 'SKU-1', 1, 'historical', 'cutover')`, [reg]);
    expect((await coverage([2]))[0].outcome).toBe("short");
    expect(await admit(b)).toMatchObject({ admitted: false });
  });

  it("the capacity trigger refuses a non-historical reservation beyond what was received", async () => {
    const { reg } = await sharedParcel(env.pg, 1);
    await env.pg.query(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
                        VALUES (1, $1, '100', 'SKU-1', 1, 'allocation', 'santi')`, [reg]);
    await expect(
      env.pg.query(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
                    VALUES (2, $1, '100', 'SKU-1', 1, 'allocation', 'santi')`, [reg])
    ).rejects.toThrow(/receipt reservation/);
  });

  it("an uncounted parcel is not_counted — never short, never admitted", async () => {
    const { a, reg } = await sharedParcel(env.pg, null);
    // In the warehouse, count not finished yet (a PENDING record is not_in_warehouse).
    await env.pg.query(`UPDATE parcel_registrations SET status = 'RECEIVED' WHERE id = $1`, [reg]);
    expect((await coverage([1, 2])).map((c) => c.outcome)).toEqual(["not_counted", "not_counted"]);
    expect(await admit(a)).toMatchObject({ admitted: false });
  });

  // The CAS level (rows handed in); the expansion itself is tested through
  // admit() in settlementHolds.test.ts "receipt over the expanded admission unit".
  it("the CAS: one short row of the rows admitted together refuses all of them", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1), line(2)], parcel: { received: { 1: 1, 2: 0 } } });
    expect((await coverage([1, 2])).map((c) => c.outcome)).toEqual(["covered", "short"]);
    expect(await admit(s)).toMatchObject({ admitted: false });
    expect(await rows(env.pg, "SELECT * FROM receipt_reservations")).toEqual([]);
  });

  it("Codex F1: a reservation always holds the line's FULL quantity — a partial one is refused, never covers the line", async () => {
    // Row 1 is quantity 2; one unit received. A one-unit reservation would
    // otherwise mark the whole two-unit line covered and pay for both.
    const a = await seedSubmission(env.pg as any, { lines: [line(1, { quantity: 2 })], parcel: { received: "none" } });
    const reg = a.registrationId!;
    await env.pg.query(`UPDATE parcel_registrations SET status = 'RECEIVED', received_items = '{"SKU-1":1}', received_observed_at = now(), count_state = 'counted' WHERE id = $1`, [reg]);
    await expect(
      env.pg.query(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
                    VALUES (1, $1, '100', 'SKU-1', 1, 'allocation', 'santi')`, [reg])
    ).rejects.toThrow(/receipt reservation/);
    await expect(
      env.pg.query(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
                    VALUES (1, $1, '100', 'SKU-1', 1, 'historical', 'cutover')`, [reg])
    ).rejects.toThrow(/receipt reservation/);
    expect((await coverage([1]))[0].outcome).toBe("short");
    expect(await admit(a)).toMatchObject({ admitted: false });
    expect(await rows(env.pg, "SELECT * FROM receipt_reservations")).toEqual([]);
  });

  it("Codex F2: a disposed row is never admitted, and a held or admitted row is never disposed", async () => {
    const { dispose } = await import("@/lib/parcels/dispositions");
    const W = { write: true };
    const a = await seedSubmission(env.pg as any, { lines: [line(1)], parcel: { received: "all" } });
    // A live submission holds the row: the disposition is refused (cancel it first).
    expect((await dispose(sys as any, fileOf(await rowDecision(env.pg as any, 1, "no-payment-decided")), W))[0].result)
      .toBe("refused: row-held-by-live-submission:1");
    // A disposition that got in anyway (the pre-fix order) can never be paid.
    await env.pg.query(`INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
                        VALUES (1, '100', 'paid-outside', '{}', 'santi', gen_random_uuid(), '{}'::jsonb, $1)`, [await censusRun((t, p) => env.pg.query(t, p), { only: [1] })]);
    expect(await admit(a)).toMatchObject({ admitted: false });
    expect(await rows(env.pg, "SELECT count(*)::int AS n FROM settlement_operations")).toEqual([{ n: 0 }]);
  });

  it("Codex F2: an admitted obligation blocks a disposition even once its submission is no longer live", async () => {
    const { dispose } = await import("@/lib/parcels/dispositions");
    const a = await seedSubmission(env.pg as any, { lines: [line(1)], parcel: { received: "all" } });
    expect(await admit(a)).toMatchObject({ admitted: true });
    await env.pg.query(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [a.id]);
    expect((await dispose(sys as any, fileOf(await rowDecision(env.pg as any, 1, "paid-outside")), { write: true }))[0].result)
      .toBe("refused: row-has-admitted-obligation:1");
    expect(await rows(env.pg, "SELECT count(*)::int AS n FROM line_dispositions")).toEqual([{ n: 0 }]);
  });

  it("a row in no live parcel has no registration record", async () => {
    await seedSubmission(env.pg, { lines: [line(5)], parcel: false });
    expect((await coverage([5]))[0]).toMatchObject({ outcome: "no_registration_record", registrationId: null });
  });
});

describe.skipIf(!pg16Available)("receipt per parcel — concurrent admissions on PostgreSQL 16", () => {
  let pg16: Awaited<ReturnType<typeof startPg16>>;
  beforeAll(async () => {
    pg16 = await startPg16();
    active = pg16 as any;
  }, 60_000);
  afterAll(async () => {
    await pg16?.stop();
  });

  it("two admissions of one parcel race: never more units reserved than received", async () => {
    for (const received of [1, 2, 1, 2, 1, 2, 1, 2]) {
      active = pg16 as any;
      await pg16.reset();
      const { a, b } = await sharedParcel(pg16.pool as any, received);
      const [ra, rb] = await Promise.all([admit(a), admit(b)]);
      const reserved = await rows(pg16.pool as any, "SELECT count(*)::int AS n FROM receipt_reservations");
      // Aggregate: with one unit both are short (neither admitted); with two both are covered.
      expect([ra.admitted, rb.admitted]).toEqual(received === 2 ? [true, true] : [false, false]);
      expect(reserved).toEqual([{ n: received === 2 ? 2 : 0 }]);
    }
  });
});
