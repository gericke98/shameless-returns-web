import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import * as schema from "@/db/schema";
import { runbookMigrations } from "@/lib/cutover/runbook";
import { FROZEN_ORDER_COLUMNS_DDL, pgliteTransactions } from "./support/settlementDb";

// drizzle/0016a (cancel-stray plan §3, REV 2 "Migration"): the audit columns
// the stray command writes are the SAME columns F4's audited release writes
// (lib/parcels/ops.ts releaseFailed), and `assert_true` is F4's own guard
// (0018). So the sequence production will run must hold end to end:
//
//   main (0001–0016) → 0016a → 0016a again → stray gate → the REAL drizzle/
//   0017–0033 in the runbook's order (lib/cutover/runbook.ts, 0019 included)
//   → F4's release writes both columns
//
// F4 cutover B6 (R2-11, D10-A): the migrations are the files that ship, read
// from drizzle/ in runbookMigrations() order — not a copy (the old
// tests/fixtures/f4-migrations copy had drifted from 0025/0026 and stopped at
// 0027). Each file runs as ONE transaction, the way the runbook applies it
// (`psql -X --set=ON_ERROR_STOP=on --single-transaction`). The stray gate
// (lib/cutover/strayGate.ts) runs on main's schema, before 0017.

const AUDIT = "drizzle/0016a_submission_cancel_audit.sql";
/** #63's W4 tables and `submission_lines.carried_cents` (plan 2026-12-16 R6-8: applied in production before the stray gate). */
const TERMS = "drizzle/0016b_legacy_terms_approvals.sql";

let current: PGlite | null = null;
vi.mock("@/db/drizzle", async () => {
  const handle = () => {
    if (!current) throw new Error("no database");
    return current;
  };
  return (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return drizzle(handle(), { schema });
    },
    transact: (s: any[]) => pgliteTransactions(handle()).transact(s as any),
    readQuery: (s: any) => pgliteTransactions(handle()).readQuery(s),
  } as any);
});

function createTableFromSchema(table: PgTable): string {
  const config = getTableConfig(table);
  const columns = config.columns.map((c) => {
    const type = c.getSQLType() === "serial" ? "serial" : c.getSQLType();
    return `"${c.name}" ${type}${c.primary ? " PRIMARY KEY" : ""}`;
  });
  return `CREATE TABLE IF NOT EXISTS "${config.name}" (${columns.join(", ")})`;
}

const run = async (pg: PGlite, file: string) => pg.exec(`BEGIN;\n${readFileSync(file, "utf8")}\nCOMMIT;`);

/** Production's tables before the hand-written migrations, then every main migration (0001–0016) in order. */
async function mainDatabase() {
  const pg = new PGlite();
  await pg.exec(createTableFromSchema(schema.orders));
  // Main's order columns that F4's model no longer carries (db/schema.ts FROZEN_ORDER_COLUMNS).
  await pg.exec(FROZEN_ORDER_COLUMNS_DDL);
  await pg.exec(createTableFromSchema(schema.productsOrder));
  await pg.exec(createTableFromSchema(schema.returnLabels));
  await pg.exec(`ALTER TABLE "productsorder" ADD COLUMN IF NOT EXISTS "gift_card_id" text`);
  const main = readdirSync("drizzle")
    .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < "0017")
    .sort();
  expect(main.at(-1)).toBe("0016_operator_hold.sql");
  for (const f of main) await run(pg, `drizzle/${f}`);
  current = pg;
  return pg;
}

/** The F4 migrations, from the files that ship, in the runbook's order. */
async function f4Migrations(pg: PGlite) {
  const files = runbookMigrations();
  expect(files[0]).toBe("0017_return_lifecycle.sql");
  expect(files).toContain("0019_parcel_registrations_validate.sql");
  expect(files.at(-1)).toBe(readdirSync("drizzle").filter((f) => f.endsWith(".sql")).sort().at(-1));
  for (const f of files) await run(pg, `drizzle/${f}`);
}

const rows = async (pg: PGlite, q: string, p: any[] = []) => (await pg.query<any>(q, p)).rows;

async function seedSubmission(pg: PGlite, id: string, state = "accepted", method = "SELF") {
  await pg.query(`INSERT INTO orders (id, order_number) VALUES ('100', '#100') ON CONFLICT DO NOTHING`);
  await pg.query(
    `INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents,
       outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
       stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
     VALUES ($1, '100', $2, 'refund', $3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now())`,
    [id, state, method]
  );
}

const S1 = "00000000-0000-4000-8000-000000000001";
const S2 = "00000000-0000-4000-8000-000000000002";
const S3 = "00000000-0000-4000-8000-000000000003";
const RECORD = (dispositions: Array<{ submissionId: string; decision: string; by: string; evidence: string }>) => ({
  signedBy: "santi",
  evidence: "stray census 2026-12-16",
  dispositions,
});

describe("drizzle/0016a — the shared cancel audit", () => {
  it("applies on main, and applying it again changes nothing", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    await run(pg, AUDIT);
    const cols = await rows(
      pg,
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_name = 'return_submissions' AND column_name IN ('cancelled_by', 'cancel_evidence')
        ORDER BY column_name`
    );
    expect(cols).toEqual([
      { column_name: "cancel_evidence", data_type: "text", is_nullable: "YES" },
      { column_name: "cancelled_by", data_type: "text", is_nullable: "YES" },
    ]);
    const checks = await rows(
      pg,
      `SELECT conname FROM pg_constraint WHERE conname = 'return_submissions_cancel_audit_check'`
    );
    expect(checks).toHaveLength(1);
    expect(await rows(pg, `SELECT proname FROM pg_proc WHERE proname = 'assert_true'`)).toHaveLength(1);
  });

  it("the CHECK: both NULL, or both set and non-blank — nothing else", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    await seedSubmission(pg, S1);
    // A customer cancel leaves both NULL (existing rows stay valid).
    expect(await rows(pg, `SELECT cancelled_by FROM return_submissions WHERE id = $1`, [S1])).toEqual([{ cancelled_by: null }]);
    for (const [by, ev] of [
      ["santi", null],
      [null, "why"],
      ["  ", "why"],
      ["santi", " \t"],
    ]) {
      await expect(
        pg.query(`UPDATE return_submissions SET cancelled_by = $2, cancel_evidence = $3 WHERE id = $1`, [S1, by, ev])
      ).rejects.toThrow(/return_submissions_cancel_audit_check/);
    }
    await pg.query(`UPDATE return_submissions SET cancelled_by = 'santi', cancel_evidence = 'stray' WHERE id = $1`, [S1]);
    expect(await rows(pg, `SELECT cancelled_by, cancel_evidence FROM return_submissions WHERE id = $1`, [S1])).toEqual([
      { cancelled_by: "santi", cancel_evidence: "stray" },
    ]);
  });

  it("assert_true raises RG001 with the caller's message and rolls the statement back", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    expect(await rows(pg, `SELECT assert_true(true, 'fine') AS ok`)).toEqual([{ ok: true }]);
    await expect(pg.query(`SELECT assert_true(false, 'stray-batch-changed')`)).rejects.toMatchObject({
      code: "RG001",
      message: "stray-batch-changed",
    });
    await expect(pg.query(`SELECT assert_true(NULL, 'null is not true')`)).rejects.toMatchObject({ code: "RG001" });
  });

  it("main → 0016a twice → stray gate → drizzle 0017–0033 (runbook order) → F4's audited release writes both columns", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    await run(pg, AUDIT);
    // A stray this command cancelled before the F4 cutover.
    await seedSubmission(pg, S1);
    await pg.query(
      `UPDATE return_submissions SET state = 'cancelled', cancelled_by = 'santi', cancel_evidence = 'stray #313359' WHERE id = $1`,
      [S1]
    );

    // main's stray command wrote its alert with the cancel (main strayCancellation.ts).
    await pg.query(`INSERT INTO ops_alerts (dedupe_key, subject, body) VALUES ($1, 'stray', 'cancelled')`, [`stray-cancelled:${S1}`]);
    const { strayGate } = await import("@/lib/cutover/strayGate");
    expect((await strayGate(RECORD([]))).pass).toBe(true);

    await f4Migrations(pg);

    // The pre-cutover audit survives every F4 migration, and 0016a's CHECK still stands.
    expect(await rows(pg, `SELECT state, cancelled_by, cancel_evidence FROM return_submissions WHERE id = $1`, [S1])).toEqual([
      { state: "cancelled", cancelled_by: "santi", cancel_evidence: "stray #313359" },
    ]);
    expect(
      await rows(pg, `SELECT conname FROM pg_constraint WHERE conname = 'return_submissions_cancel_audit_check'`)
    ).toHaveLength(1);

    // F4's release (lib/parcels/ops.ts releaseFailed), its decision statement verbatim
    // but for the interpolations: `failed → cancelled` with both audit columns, under assert_true.
    // A submission written on the FINAL schema (0030's language, 0023's payment provenance).
    await pg.query(
      `INSERT INTO return_submissions (email_locale, email_locale_basis, payment_provenance, id, order_id, state, tender,
         return_method, return_leg_cents, outbound_leg_cents, charged_fee_cents, returned_value_cents,
         replacement_value_cents, net_cents, stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
       VALUES ('es', 'request', 'free', $1, '100', 'accepted', 'refund', 'SELF', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now())`,
      [S2]
    );
    await pg.query(
      `UPDATE return_submissions SET state = 'failed', failed_at = now(), failed_reason = 'shopify-request-open' WHERE id = $1`,
      [S2]
    );
    const release = (by: string) =>
      pg.query(
        `WITH released AS (
           UPDATE return_submissions
              SET state = 'cancelled', cancelled_by = $2, cancel_evidence = $3
            WHERE id = $1 AND return_submissions.state IN ('failed') AND holder IS NULL
              AND NOT EXISTS (SELECT 1 FROM shipment_effects e
                               WHERE e.shipment_id IN (SELECT sh.id FROM return_shipments sh WHERE sh.submission_id = $1)
                                 AND e.state IN ('dispatched', 'unknown'))
              AND NOT EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = $1)
           RETURNING id)
         SELECT assert_true(EXISTS (SELECT 1 FROM released), 'release-changed') AS ok`,
        [S2, by, "declined R1 in Shopify; customer resubmitted"]
      );
    // 0016a's CHECK binds F4's writer too: a blank --by never lands.
    await expect(release("   ")).rejects.toThrow(/return_submissions_cancel_audit_check/);
    expect((await release("santi")).rows).toEqual([{ ok: true }]);
    expect(await rows(pg, `SELECT state, cancelled_by, cancel_evidence FROM return_submissions WHERE id = $1`, [S2])).toEqual([
      { state: "cancelled", cancelled_by: "santi", cancel_evidence: "declined R1 in Shopify; customer resubmitted" },
    ]);
    // Released once: a second release changes nothing and says so (F4's own guard).
    await expect(release("santi")).rejects.toMatchObject({ code: "RG001", message: "release-changed" });
  }, 60_000);
});

/** A productsorder row of order 100 and its submission line (return identity set or not). */
async function seedLine(pg: PGlite, submissionId: string, row: number, returnLineItemId: string | null, lineItem = `li-${row}`) {
  await pg.query(`INSERT INTO productsorder (id, order_id, line_item) VALUES ($1, '100', $2) ON CONFLICT DO NOTHING`, [row, lineItem]);
  await pg.query(
    `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action,
       returned_cents, replacement_cents, pay_cents, stripe_funded_cents, return_line_item_id, carried_cents)
     VALUES ($1, $2, $3, 1, 'DEVOLUCIÓN', 0, 0, 0, 0, $4, 0)`,
    [submissionId, row, lineItem, returnLineItemId]
  );
}

describe("F4 stray gate (D10-A) — on main's schema, before drizzle/0017", () => {
  const gate = async (dispositions: Parameters<typeof RECORD>[0] = []) =>
    (await import("@/lib/cutover/strayGate")).strayGate(RECORD(dispositions));
  const dispose = (submissionId: string) => ({ submissionId, decision: "keep: customer paid, refund by hand", by: "santi", evidence: "ticket 42" });

  it("the census covers EVERY lane: a CORREOS submission lacking return identity blocks until it has a named disposition", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    await run(pg, TERMS);
    await seedSubmission(pg, S1, "accepted", "CORREOS"); // no lines at all
    await seedSubmission(pg, S2, "accepted", "AMPHORA");
    await seedLine(pg, S2, 1, null); // a line with no return identity
    await seedSubmission(pg, S3, "accepted", "SELF");
    await seedLine(pg, S3, 2, "gid://shopify/ReturnLineItem/2"); // complete identity: not a stray

    const blocked = await gate();
    expect(blocked.pass).toBe(false);
    expect(blocked.census.map((c) => [c.submissionId, c.method])).toEqual([
      [S1, "CORREOS"],
      [S2, "AMPHORA"],
    ]);
    expect(blocked.undisposed.map((c) => c.submissionId)).toEqual([S1, S2]);

    const half = await gate([dispose(S1)]);
    expect(half.pass).toBe(false);
    expect(half.undisposed.map((c) => c.submissionId)).toEqual([S2]);

    const passed = await gate([dispose(S1), dispose(S2)]);
    expect(passed.pass).toBe(true);
    expect(passed.census).toHaveLength(2);
  });

  it("a disposition naming a submission outside the census is stale and blocks", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    await run(pg, TERMS);
    const r = await gate([dispose(S3)]);
    expect(r.strayDispositions).toEqual([S3]);
    expect(r.pass).toBe(false);
  });

  it("audit: a hand-cancelled submission must be cancelled, carry both columns, and have its stray-cancelled alert", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    await run(pg, TERMS);
    await seedSubmission(pg, S1, "accepted", "CORREOS");
    await pg.query(`UPDATE return_submissions SET cancelled_by = 'santi', cancel_evidence = 'stray' WHERE id = $1`, [S1]);
    expect((await gate([dispose(S1)])).audit).toEqual([
      { submissionId: S1, problem: "state accepted, not cancelled" },
      { submissionId: S1, problem: "no stray-cancelled ops alert" },
    ]);

    await pg.query(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [S1]);
    expect((await gate()).audit).toEqual([{ submissionId: S1, problem: "no stray-cancelled ops alert" }]);

    await pg.query(`INSERT INTO ops_alerts (dedupe_key, subject, body) VALUES ($1, 's', 'b')`, [`stray-cancelled:${S1}`]);
    const r = await gate();
    expect(r.audit).toEqual([]);
    expect(r.census).toEqual([]); // cancelled is not accepted: out of the census
    expect(r.pass).toBe(true);
  });

  it("0017's two duplicate checks: one holder per productsorder line, one row per (order_id, line_item)", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    await run(pg, TERMS);
    await seedSubmission(pg, S1);
    await seedLine(pg, S1, 7, "gid://shopify/ReturnLineItem/7");
    await seedSubmission(pg, S2, "awaiting_payment");
    await seedLine(pg, S2, 7, null);
    await pg.query(`INSERT INTO productsorder (id, order_id, line_item) VALUES (8, '100', 'li-7')`);

    const r = await gate();
    expect(r.duplicateHolders).toEqual([{ productsorderId: 7, submissions: [S1, S2] }]);
    expect(r.duplicateLines).toEqual([{ orderId: "100", lineItem: "li-7", rows: [7, 8] }]);
    expect(r.pass).toBe(false);

    // A cancelled holder no longer holds (0017's partial index is over the holding states).
    await pg.query(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [S2]);
    await pg.query(`DELETE FROM productsorder WHERE id = 8`);
    const cleared = await gate();
    expect(cleared.duplicateHolders).toEqual([]);
    expect(cleared.duplicateLines).toEqual([]);
    expect(cleared.pass).toBe(true);
  });

  it("parseStrayRecord: signed, evidenced, and every disposition fully named", async () => {
    const { parseStrayRecord } = await import("@/lib/cutover/strayGate");
    expect(parseStrayRecord(RECORD([dispose(S1)]))).toMatchObject({ ok: true });
    expect(parseStrayRecord({ signedBy: " ", evidence: "x", dispositions: [{ submissionId: S1, decision: "", by: "s", evidence: "e" }] })).toEqual({
      ok: false,
      problems: ["signedBy", "dispositions[0].decision"],
    });
    expect(parseStrayRecord({ signedBy: "s", evidence: "e" })).toEqual({ ok: false, problems: ["dispositions must be a list"] });
  });
});

// drizzle/0016b (plan 2026-12-15 rev 4.3 #9, rev 4.6 S1): W4's approval and
// funding tables and `submission_lines.carried_cents`, after 0016a and before
// F4's 0017–0037. Applied twice; existing lines are backfilled with exactly
// their returned value; W4's rows survive every F4 migration.

describe("drizzle/0016b — W4's approved terms", () => {
  it("main → 0016a → 0016b twice → F4 0017–0037: backfill is the value in force, approval and funding rows survive", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    // A portal line written before 0016b.
    await seedSubmission(pg, S1);
    await pg.query(
      `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action, new_variant_id,
         returned_cents, replacement_cents, pay_cents, stripe_funded_cents)
       VALUES ($1, 1, '701', 1, 'CAMBIO', 'gid://shopify/ProductVariant/42', 2660, 2660, 0, 850)`,
      [S1]
    );
    await run(pg, TERMS);
    await run(pg, TERMS);
    expect(await rows(pg, `SELECT carried_cents FROM submission_lines WHERE submission_id = $1`, [S1])).toEqual([{ carried_cents: 2660 }]);
    // Every writer must state it: no default.
    await expect(
      pg.query(
        `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action,
           returned_cents, replacement_cents, pay_cents, stripe_funded_cents)
         VALUES ($1, 2, '702', 1, 'DEVOLUCIÓN', 100, 0, 100, 0)`,
        [S1]
      )
    ).rejects.toThrow(/carried_cents/);
    await expect(
      pg.query(
        `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action,
           returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
         VALUES ($1, 2, '702', 1, 'DEVOLUCIÓN', 100, 0, 100, 0, 101)`,
        [S1]
      )
    ).rejects.toThrow(/submission_lines_carried_check/);

    // A W4 approval with its funding, before the F4 cutover.
    await seedSubmission(pg, S2);
    await pg.query(
      `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action, new_variant_id,
         returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
       VALUES ($1, 3, '703', 1, 'CAMBIO', '42', 5500, 4500, 1000, 300, 4500)`,
      [S2]
    );
    await pg.query(
      `INSERT INTO legacy_terms_approvals (submission_id, productsorder_id, return_id, returned_cents, pay_cents,
         stripe_funded_cents, stripe_sessions, approved_by, evidence)
       VALUES ($1, 3, 'gid://shopify/Return/9', 5500, 1000, 300, '{cs_a}', 'santi', 'stated')`,
      [S2]
    );
    await pg.query(
      `INSERT INTO legacy_terms_funding (submission_id, productsorder_id, stripe_session_id, session_amount_cents,
         funded_cents, approved_by, evidence)
       VALUES ($1, 3, 'cs_a', 300, 300, 'santi', 'stated')`,
      [S2]
    );
    // Its authority needs its submission line, and its funding its approval.
    await expect(
      pg.query(
        `INSERT INTO legacy_terms_approvals (submission_id, productsorder_id, return_id, returned_cents, pay_cents, approved_by, evidence)
         VALUES ($1, 99, 'gid://shopify/Return/9', 1, 0, 'santi', 'x')`,
        [S2]
      )
    ).rejects.toThrow(/legacy_terms_approvals_line_fk/);
    await expect(
      pg.query(`INSERT INTO legacy_terms_approvals (submission_id, productsorder_id, return_id, returned_cents, pay_cents, approved_by, evidence)
                VALUES ($1, 1, 'gid://shopify/Return/9', 100, 101, 'santi', 'x')`, [S1])
    ).rejects.toThrow(/check/i);
    await run(pg, TERMS);

    await f4Migrations(pg);
    expect(await rows(pg, `SELECT productsorder_id, pay_cents, stripe_funded_cents, stripe_sessions FROM legacy_terms_approvals`)).toEqual([
      { productsorder_id: 3, pay_cents: 1000, stripe_funded_cents: 300, stripe_sessions: ["cs_a"] },
    ]);
    expect(await rows(pg, `SELECT productsorder_id, stripe_session_id, funded_cents FROM legacy_terms_funding`)).toEqual([
      { productsorder_id: 3, stripe_session_id: "cs_a", funded_cents: 300 },
    ]);
    expect(await rows(pg, `SELECT productsorder_id, carried_cents FROM submission_lines ORDER BY productsorder_id`)).toEqual([
      { productsorder_id: 1, carried_cents: 2660 },
      { productsorder_id: 3, carried_cents: 4500 },
    ]);
  }, 60_000);
});
