// A throwaway, local, real PostgreSQL 16 for the settlement concurrency tests:
// a fresh cluster in a temp dir, TCP on 127.0.0.1 only, destroyed afterwards.
// PGlite is a single connection, so races between two connections can only be
// tested here. Skips (and says so) when no PostgreSQL 16 is installed.
//
// It NEVER reads DATABASE_URL: it only ever connects to the cluster it made.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { transactionsOver, type RunTransaction } from "@/db/transactions";
import * as schema from "@/db/schema";
import {
  FROZEN_ORDER_COLUMNS_DDL,
  METHOD_CHANGES_RESET_HEAD,
  METHOD_CHANGES_RESET_TAIL,
  MIGRATIONS,
  PARCEL_LINKS_RESET,
  PARCEL_TABLES_RESET,
  CANCEL_COMMANDS_RESET,
  COLLECTION_RESET,
  COMMAND_KEYS_RESET,
  STOCK_HOLDS_RESET,
  ADMISSIONS_RESET,
  PROVIDER_CONFLICTS_RESET,
} from "./settlementDb";

const BIN = process.env.PG16_BIN ?? "/opt/homebrew/opt/postgresql@16/bin";
export const pg16Available = existsSync(join(BIN, "pg_ctl")) && existsSync(join(BIN, "initdb"));

function createTableFromSchema(table: PgTable): string {
  const config = getTableConfig(table);
  const columns = config.columns.map((c) => `"${c.name}" ${c.getSQLType()}${c.primary ? " PRIMARY KEY" : ""}`);
  return `CREATE TABLE IF NOT EXISTS "${config.name}" (${columns.join(", ")})`;
}

export async function startPg16() {
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const dir = mkdtempSync(join(tmpdir(), "s2pg-"));
  const port = 56000 + Math.floor(Math.random() * 3000);
  execFileSync(join(BIN, "initdb"), ["-D", dir, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { stdio: "ignore" });
  execFileSync(
    join(BIN, "pg_ctl"),
    ["-D", dir, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=''`, "-l", join(dir, "log"), "-w", "start"],
    { stdio: "ignore" }
  );
  const pool = new Pool({ host: "127.0.0.1", port, user: "postgres", database: "postgres", max: 20 });
  await pool.query(createTableFromSchema(schema.orders));
  await pool.query(FROZEN_ORDER_COLUMNS_DDL);
  await pool.query(createTableFromSchema(schema.productsOrder));
  await pool.query(createTableFromSchema(schema.returnLabels));
  for (const file of MIGRATIONS) await pool.query(readFileSync(file, "utf8"));
  const db = drizzle(pool, { schema });
  /**
   * The driver-level transaction on a real connection: BEGIN in the mode
   * asked for … COMMIT, as Neon runs it server-side. Everything above the
   * driver is production's own (db/transactions.ts).
   */
  const pgTransaction: RunTransaction = async (statements, mode) => {
    if (mode.isolationLevel !== "ReadCommitted") throw new Error(`unsupported isolation ${mode.isolationLevel}`);
    const client = await pool.connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED${mode.readOnly ? " READ ONLY" : ""}`);
      const out: any[][] = [];
      for (const s of statements) out.push((await client.query(s.sql, s.params as any[])).rows);
      await client.query("COMMIT");
      return out;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
  const { transact, readQuery } = transactionsOver(pgTransaction);

  async function stop() {
    await pool.end();
    try {
      execFileSync(join(BIN, "pg_ctl"), ["-D", dir, "-m", "immediate", "stop"], { stdio: "ignore" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async function reset() {
    await pool.query(`
      ${PROVIDER_CONFLICTS_RESET}
      ${ADMISSIONS_RESET}
      DELETE FROM hold_draft_releases; DELETE FROM settlement_holds;
      DELETE FROM line_action_decisions; DELETE FROM settlement_approvals;
      DELETE FROM legacy_terms_funding; DELETE FROM legacy_terms_approvals; DELETE FROM replacement_funding_decisions;
      DELETE FROM replacement_lines; DELETE FROM settlement_operations;
      ${METHOD_CHANGES_RESET_HEAD}
      ${CANCEL_COMMANDS_RESET}
      ${COLLECTION_RESET}
      ${COMMAND_KEYS_RESET}
      ${PARCEL_TABLES_RESET}
      UPDATE return_submissions SET self_woken_attempt_id = NULL WHERE self_woken_attempt_id IS NOT NULL;
      DELETE FROM tracking_attempts; DELETE FROM shipment_effects; DELETE FROM return_labels;
      ${STOCK_HOLDS_RESET}
      ${METHOD_CHANGES_RESET_TAIL}
      DELETE FROM return_shipments; ${PARCEL_LINKS_RESET} DELETE FROM submission_lines; DELETE FROM submission_payments; DELETE FROM return_submissions;
      DELETE FROM payment_refunds; DELETE FROM order_payments; DELETE FROM ops_alerts; DELETE FROM productsorder; DELETE FROM orders;`);
  }

  return { pool, db, transact, readQuery, stop, reset };
}

/**
 * Review 2826ba8 P2: race order by explicit synchronisation, never a sleep —
 * resolves once `n` backends of this database wait on a lock (PostgreSQL's own
 * pg_stat_activity), failing loudly if they never do.
 */
export async function lockWaiters(pool: { query: (text: string) => Promise<{ rows: any[] }> }, n: number): Promise<void> {
  for (let i = 0; i < 2000; i += 1) {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
    );
    if (rows[0].n >= n) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`fewer than ${n} backends ever waited on a lock`);
}
