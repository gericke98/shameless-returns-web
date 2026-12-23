// PGlite with the pickup migration only, through production's own
// transactionsOver (db/transactions.ts), for the pickup store tests.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "@/db/schema";
import { transactionsOver, type RunTransaction } from "@/db/transactions";

/**
 * drizzle/0016c's rows, children first — the ONE reset of the pickup tables,
 * shared by this database and the merged one (tests/support/settlementDb.ts).
 */
export const PICKUP_RESET = `
  DELETE FROM parcel_reviews; DELETE FROM pickup_policy; DELETE FROM pickup_attempts; DELETE FROM pickup_proposals;
  DELETE FROM pickup_standing_approvals; DELETE FROM pickup_entitlements;
  DELETE FROM parcel_state; DELETE FROM parcel_observations; DELETE FROM reader_nonces; DELETE FROM reader_run_items;
  DELETE FROM reader_runs; DELETE FROM outbound_carrier_refs; DELETE FROM outbound_orders;`;

export function pickupDatabase() {
  const pg = new PGlite();
  const ready = (async () => {
    await pg.exec(readFileSync("drizzle/0016c_outbound_pickup.sql", "utf8"));
  })();
  const db = drizzle(pg, { schema });
  const run: RunTransaction = async (statements, mode) => {
    const result = await pg.transaction(async (tx) => {
      await tx.exec(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED${mode.readOnly ? " READ ONLY" : ""}`);
      const out: any[][] = [];
      for (const s of statements) out.push((await tx.query<any>(s.sql, s.params as any[])).rows);
      return out;
    });
    return result ?? [];
  };
  const { transact, readQuery } = transactionsOver(run);
  async function reset() {
    await pg.exec(PICKUP_RESET);
  }
  return { pg, db, transact, readQuery, reset, ready };
}
