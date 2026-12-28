import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import * as schema from "@/db/schema";
import { FROZEN_ORDER_COLUMNS_DDL, MIGRATIONS } from "./support/settlementDb";
import { pg16Available, startPg16 } from "./support/pg16";

// F4 merge Rev 7.1 change 1: the per-kind disposition vocabulary lives in
// drizzle/0018 AND drizzle/0037 (which drops and re-adds the CHECK), and a
// parcel disposition is write-once. The cutover writes dispositions at
// `decide` (after 0018) and runs 0037 later in the same pause, so every value
// written at 0018 must survive 0037 unchanged — exercised on the real files.

const F18 = "drizzle/0018_parcel_registrations.sql";
const UPTO_0018 = MIGRATIONS.slice(0, MIGRATIONS.indexOf(F18) + 1);
const AFTER_0018 = MIGRATIONS.slice(MIGRATIONS.indexOf(F18) + 1);

function createTableFromSchema(table: PgTable): string {
  const config = getTableConfig(table);
  const columns = config.columns.map((c) => `"${c.name}" ${c.getSQLType()}${c.primary ? " PRIMARY KEY" : ""}`);
  return `CREATE TABLE IF NOT EXISTS "${config.name}" (${columns.join(", ")})`;
}

type Q = (sql: string, params?: any[]) => Promise<any[]>;

const PREAMBLE = [
  createTableFromSchema(schema.orders),
  FROZEN_ORDER_COLUMNS_DDL,
  createTableFromSchema(schema.productsOrder),
  `CREATE TABLE IF NOT EXISTS "return_labels" (id serial PRIMARY KEY, order_id text NOT NULL,
     tracking_number text NOT NULL, pdf_base64 text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
  readFileSync("drizzle/0005_receipt_shortfalls.sql", "utf8"),
];

/** Every value each subject kind admits at 0018 (the decide boundary). */
const ADMITTED: Array<[kind: string, id: string, disposition: string]> = [
  ["shopify_return", "gid://shopify/Return/1", "never-shipped"],
  ["shopify_return", "gid://shopify/Return/2", "historical-settled"],
  ["shopify_return", "gid://shopify/Return/3", "duplicate-record"],
  ["shopify_return", "gid://shopify/Return/4", "closed-without-refund"],
  ["shopify_return", "gid://shopify/Return/5", "declined-request"],
  ["label", "11", "never-shipped"],
  ["label", "12", "closed-return-parcel"],
  ["amphora_record", "RET 1", "historical-settled"],
  ["amphora_record", "RET 2", "closed-return-parcel"],
  // F-R4-1: a record or label on an order with no Shopify return.
  ["label", "13", "no-shopify-return"],
  ["amphora_record", "SHP 3", "no-shopify-return"],
];

async function insert(q: Q, kind: string, id: string, disposition: string, n: number) {
  await q(
    `INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by, decision_id, decision)
     VALUES ('100', $1, $2, $3, $4::jsonb, 'santi', gen_random_uuid(), '{}'::jsonb)`,
    [kind, id, disposition, JSON.stringify({ n })]
  );
}

async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(accepted)";
}

async function exercise(q: Q, exec: (sql: string) => Promise<void>) {
  for (const sql of PREAMBLE) await exec(sql);
  for (const file of UPTO_0018) await exec(readFileSync(file, "utf8"));
  let n = 0;
  for (const [kind, id, disposition] of ADMITTED) await insert(q, kind, id, disposition, ++n);
  // The vocabulary is per kind.
  expect(await rejection(insert(q, "label", "13", "closed-without-refund", 90))).toMatch(/parcel_dispositions_disposition_check/);
  expect(await rejection(insert(q, "amphora_record", "RET 3", "declined-request", 91))).toMatch(/parcel_dispositions_disposition_check/);
  expect(await rejection(insert(q, "shopify_return", "gid://shopify/Return/9", "closed-return-parcel", 92))).toMatch(
    /parcel_dispositions_disposition_check/
  );
  // Rev 7.1 change 3: every disposition carries its decision and its stable id, once.
  expect(await rejection(q(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by)
                            VALUES ('100', 'label', '15', 'never-shipped', '{}', 's')`))).toMatch(/decision/);
  const [{ decision_id: taken }] = await q(`SELECT decision_id FROM parcel_dispositions WHERE subject_id = '11'`);
  expect(await rejection(q(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by, decision_id, decision)
                            VALUES ('100', 'label', '16', 'never-shipped', '{}', 's', $1, '{}')`, [taken]))).toMatch(/parcel_dispositions_decision_uq/);
  // Write-once.
  expect(await rejection(q(`UPDATE parcel_dispositions SET disposition = 'never-shipped' WHERE subject_id = 'RET 2'`))).toMatch(/write-once/);
  expect(await rejection(q(`DELETE FROM parcel_dispositions WHERE subject_id = '11'`))).toMatch(/write-once/);
  const before = await q(`SELECT * FROM parcel_dispositions ORDER BY subject_kind, subject_id`);
  expect(before).toHaveLength(ADMITTED.length);

  // The rest of the pause's chain, through 0037 (which re-adds the CHECK).
  for (const file of AFTER_0018) await exec(readFileSync(file, "utf8"));
  const after = await q(
    `SELECT id, order_id, subject_kind, subject_id, disposition, evidence, decided_by, decided_at, decision_id, decision
       FROM parcel_dispositions ORDER BY subject_kind, subject_id`
  );
  expect(after).toEqual(
    before.map((r: any) => ({
      id: r.id, order_id: r.order_id, subject_kind: r.subject_kind, subject_id: r.subject_id, disposition: r.disposition,
      evidence: r.evidence, decided_by: r.decided_by, decided_at: r.decided_at, decision_id: r.decision_id, decision: r.decision,
    }))
  );
  // 0037 still refuses a value of another kind, and keeps write-once.
  expect(await rejection(insert(q, "label", "14", "declined-request", 93))).toMatch(/parcel_dispositions_disposition_check/);
  expect(await rejection(q(`DELETE FROM parcel_dispositions`))).toMatch(/write-once/);
}

describe("Rev 7.1 change 1: the disposition vocabulary survives 0018 → 0037 (PGlite)", () => {
  it("writes every admitted value at 0018, refuses the wrong kind, refuses change, and reads them back after 0037", async () => {
    const pg = new PGlite();
    await exercise(
      async (s, p = []) => (await pg.query<any>(s, p)).rows,
      async (s) => {
        await pg.exec(s);
      }
    );
    await pg.close();
  });
});

describe.skipIf(!pg16Available)("Rev 7.1 change 1: the same on PostgreSQL 16", () => {
  let env: Awaited<ReturnType<typeof startPg16>> | null = null;
  afterAll(async () => {
    await env?.stop();
  });
  it("0018 → dispositions → 0037: read back unchanged", async () => {
    // A bare cluster: startPg16 applies the whole chain; this test needs the 0018 boundary, so it uses a fresh database.
    env = await startPg16();
    await env.pool.query(`CREATE DATABASE vocab`);
    const { Pool } = await import("pg");
    const opts: any = (env.pool as any).options;
    const pool = new Pool({ host: opts.host, port: opts.port, user: opts.user, database: "vocab", max: 2 });
    try {
      await exercise(
        async (s, p = []) => (await pool.query(s, p)).rows,
        async (s) => {
          await pool.query(s);
        }
      );
    } finally {
      await pool.end();
    }
  }, 120_000);
});
