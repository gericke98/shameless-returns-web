// Production's database as MAIN left it: the tables that predate the
// hand-written migrations, then main's own migration files 0001–0016 in order.
// The lettered files (0016a, 0016b, 0016c — main's merged pickup schema) and
// the cutover's own (0017 on) are the caller's to apply.
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import * as schema from "@/db/schema";
import { FROZEN_ORDER_COLUMNS_DDL } from "./settlementDb";

function createTableFromSchema(table: PgTable): string {
  const config = getTableConfig(table);
  const columns = config.columns.map((c) => {
    const type = c.getSQLType() === "serial" ? "serial" : c.getSQLType();
    return `"${c.name}" ${type}${c.primary ? " PRIMARY KEY" : ""}`;
  });
  return `CREATE TABLE IF NOT EXISTS "${config.name}" (${columns.join(", ")})`;
}

/** One migration file as ONE transaction, as the runbook applies it (`psql --single-transaction`). */
export const runMigration = async (pg: PGlite, file: string) => pg.exec(`BEGIN;\n${readFileSync(file, "utf8")}\nCOMMIT;`);

export async function buildMainDatabase(): Promise<PGlite> {
  const pg = new PGlite();
  await pg.exec(createTableFromSchema(schema.orders));
  // Main's order columns that F4's model no longer carries (db/schema.ts FROZEN_ORDER_COLUMNS).
  await pg.exec(FROZEN_ORDER_COLUMNS_DDL);
  await pg.exec(createTableFromSchema(schema.productsOrder));
  await pg.exec(createTableFromSchema(schema.returnLabels));
  await pg.exec(createTableFromSchema(schema.shippingFees));
  await pg.exec(`ALTER TABLE "productsorder" ADD COLUMN IF NOT EXISTS "gift_card_id" text`);
  const main = readdirSync("drizzle")
    .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < "0017")
    .sort();
  if (main.at(-1) !== "0016_operator_hold.sql") throw new Error(`main's migrations end at ${main.at(-1)}`);
  for (const f of main) await runMigration(pg, `drizzle/${f}`);
  return pg;
}
