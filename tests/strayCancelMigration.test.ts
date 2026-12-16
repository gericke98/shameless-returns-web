import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import * as schema from "@/db/schema";

// drizzle/0016a (cancel-stray plan §3, REV 2 "Migration"): the audit columns
// the stray command writes are the SAME columns F4's audited release writes
// (F4 0020:48-49, lib/parcels/ops.ts:548), and `assert_true` is F4's own guard
// (F4 0018:55). So the sequence production will run must hold end to end:
//
//   main (0001–0016) → 0016a → 0016a again → F4 0017–0027 → F4's release writes both columns
//
// F4's migrations are a verbatim copy at feat/change-method aceb9c4
// (tests/fixtures/f4-migrations). Each file runs as ONE transaction, the way
// the runbook applies it (`psql -X --set=ON_ERROR_STOP=on --single-transaction`).

const AUDIT = "drizzle/0016a_submission_cancel_audit.sql";
const F4_DIR = "tests/fixtures/f4-migrations";

function createTableFromSchema(table: PgTable): string {
  const config = getTableConfig(table);
  const columns = config.columns.map((c) => {
    const type = c.getSQLType() === "serial" ? "serial" : c.getSQLType();
    return `"${c.name}" ${type}${c.primary ? " PRIMARY KEY" : ""}`;
  });
  return `CREATE TABLE IF NOT EXISTS "${config.name}" (${columns.join(", ")})`;
}

const run = async (pg: PGlite, file: string) => pg.exec(`BEGIN;\n${readFileSync(file, "utf8")}\nCOMMIT;`);

/** Production's tables before the hand-written migrations, then every main migration in order. */
async function mainDatabase() {
  const pg = new PGlite();
  await pg.exec(createTableFromSchema(schema.orders));
  await pg.exec(createTableFromSchema(schema.productsOrder));
  await pg.exec(createTableFromSchema(schema.returnLabels));
  await pg.exec(`ALTER TABLE "productsorder" ADD COLUMN IF NOT EXISTS "gift_card_id" text`);
  const main = readdirSync("drizzle")
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  expect(main.at(-1)).toBe("0016_operator_hold.sql");
  for (const f of main) await run(pg, `drizzle/${f}`);
  return pg;
}

const rows = async (pg: PGlite, q: string, p: any[] = []) => (await pg.query<any>(q, p)).rows;

async function seedSubmission(pg: PGlite, id: string, state = "accepted") {
  await pg.query(`INSERT INTO orders (id, order_number) VALUES ('100', '#100') ON CONFLICT DO NOTHING`);
  await pg.query(
    `INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents,
       outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
       stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
     VALUES ($1, '100', $2, 'refund', 'SELF', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now())`,
    [id, state]
  );
}

const S1 = "00000000-0000-4000-8000-000000000001";
const S2 = "00000000-0000-4000-8000-000000000002";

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

  it("main → 0016a twice → F4 0017–0027 → F4's audited release writes both columns", async () => {
    const pg = await mainDatabase();
    await run(pg, AUDIT);
    await run(pg, AUDIT);
    // A stray this command cancelled before the F4 cutover.
    await seedSubmission(pg, S1);
    await pg.query(
      `UPDATE return_submissions SET state = 'cancelled', cancelled_by = 'santi', cancel_evidence = 'stray #313359' WHERE id = $1`,
      [S1]
    );

    const f4 = readdirSync(F4_DIR).filter((f) => f.endsWith(".sql")).sort();
    expect(f4[0]).toBe("0017_return_lifecycle.sql");
    expect(f4.at(-1)).toBe("0027_collection_requests.sql");
    for (const f of f4) await run(pg, `${F4_DIR}/${f}`);

    // The pre-cutover audit survives every F4 migration, and 0016a's CHECK still stands.
    expect(await rows(pg, `SELECT state, cancelled_by, cancel_evidence FROM return_submissions WHERE id = $1`, [S1])).toEqual([
      { state: "cancelled", cancelled_by: "santi", cancel_evidence: "stray #313359" },
    ]);
    expect(
      await rows(pg, `SELECT conname FROM pg_constraint WHERE conname = 'return_submissions_cancel_audit_check'`)
    ).toHaveLength(1);

    // F4's release (lib/parcels/ops.ts releaseFailed at aceb9c4), its decision statement verbatim
    // but for the interpolations: `failed → cancelled` with both audit columns, under assert_true.
    await seedSubmission(pg, S2, "accepted");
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
