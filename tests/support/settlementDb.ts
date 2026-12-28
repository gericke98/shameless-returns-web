// An in-process Postgres (PGlite) carrying the REAL settlement migrations, for
// tests that must run the ledger's SQL rather than a mock of it.
//
// `orders`, `productsorder` and `return_labels` predate the hand-written migrations, so their
// columns are generated from db/schema.ts (names and types only — no FKs, no
// defaults beyond the primary key). Everything settlement owns comes from the
// migration files themselves: 0004 (ops_alerts), 0006–0012, 0014, 0016, 0016a, 0016b, 0016c, 0017–0037 (0015 is
// applied only by the test that proves it). 0016c (pickup-point notices) is
// main's too: the merged baseline F4's sequence starts from (plan
// 2026-12-23-f4-pickup-integration.md appendix D).
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { transactionsOver, type RunTransaction } from "@/db/transactions";
import * as schema from "@/db/schema";
import { PICKUP_RESET } from "./pickupDb";

/**
 * Production's frozen order columns (db/schema.ts FROZEN_ORDER_COLUMNS): no
 * longer in the model, still in the table — the cutover reads them.
 */
export const FROZEN_ORDER_COLUMNS_DDL = Object.entries(schema.FROZEN_ORDER_COLUMNS)
  .map(([name, type]) => `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "${name}" ${type};`)
  .join("\n");

function createTableFromSchema(table: PgTable): string {
  const config = getTableConfig(table);
  const columns = config.columns.map((c) => {
    const type = c.getSQLType() === "serial" ? "serial" : c.getSQLType();
    return `"${c.name}" ${type}${c.primary ? " PRIMARY KEY" : ""}`;
  });
  return `CREATE TABLE IF NOT EXISTS "${config.name}" (${columns.join(", ")})`;
}

export const MIGRATIONS = [
  "drizzle/0004_ops_alerts.sql",
  "drizzle/0005_receipt_shortfalls.sql",
  "drizzle/0006_return_submissions.sql",
  "drizzle/0007_settlement_operations.sql",
  "drizzle/0008_settlement_lease_generation.sql",
  "drizzle/0009_settlement_reconciliation.sql",
  "drizzle/0010_settlement_approvals.sql",
  "drizzle/0011_reconciliation_identity.sql",
  "drizzle/0012_reconciliation_void.sql",
  "drizzle/0014_settlement_holds.sql",
  "drizzle/0016_operator_hold.sql",
  "drizzle/0016a_submission_cancel_audit.sql",
  "drizzle/0016b_legacy_terms_approvals.sql",
  "drizzle/0016c_outbound_pickup.sql",
  "drizzle/0017_return_lifecycle.sql",
  "drizzle/0018_parcel_registrations.sql",
  "drizzle/0020_customer_paths_and_observation.sql",
  "drizzle/0021_track17_auto_check.sql",
  "drizzle/0022_self_woken_attempt.sql",
  "drizzle/0023_submission_payments.sql",
  "drizzle/0024_payment_refunds.sql",
  "drizzle/0025_method_changes.sql",
  "drizzle/0026_cancel_commands_and_collection.sql",
  "drizzle/0027_collection_requests.sql",
  "drizzle/0028_gateway_key_fences.sql",
  "drizzle/0029_amphora_stock_holds.sql",
  "drizzle/0030_email_language_and_command_payload.sql",
  "drizzle/0031_settlement_admissions.sql",
  "drizzle/0032_provider_identity.sql",
  "drizzle/0033_identity_conflict_resolution.sql",
  "drizzle/0034_receipt_count_authority.sql",
  "drizzle/0035_admission_run_slots.sql",
  "drizzle/0036_recovery_rotation.sql",
  "drizzle/0037_notification_dispositions.sql",
  "drizzle/0038_return_window_extensions.sql",
];

/**
 * F4 cutover B6 (D1-A): apply migration files to an existing PGlite, as the
 * runbook applies them — for a test that runs a cutover step AT its boundary
 * and then moves the schema on (tests/cutoverRegistrations.test.ts, its D1-A sequence).
 */
export async function applyMigrations(pg: PGlite, files: readonly string[]): Promise<void> {
  // Each file as ONE transaction (`psql --single-transaction`): a failing guard changes nothing.
  for (const file of files) {
    try {
      await pg.exec(`BEGIN;\n${readFileSync(file.startsWith("drizzle/") ? file : `drizzle/${file}`, "utf8")}\nCOMMIT;`);
    } catch (error) {
      await pg.exec("ROLLBACK;").catch(() => undefined);
      throw error;
    }
  }
}

/** drizzle/0032: provider identity conflicts — they name holds, parcels and effects, so emptied first. */
export const PROVIDER_CONFLICTS_RESET = `DELETE FROM provider_identity_conflicts;`;

/** drizzle/0031: the admission records — immutable (trigger), so emptied by TRUNCATE before their submissions. */
export const ADMISSIONS_RESET = `TRUNCATE settlement_admissions;`;

/** drizzle/0029: the holds, emptied after the effects that name them, before their submissions. */
export const STOCK_HOLDS_RESET = `DELETE FROM stock_hold_decisions; DELETE FROM amphora_stock_holds;`;

/**
 * drizzle/0028 (G2): the command keys — immutable (no UPDATE, no DELETE by
 * trigger), so emptied by TRUNCATE, which fires no row trigger.
 */
export const COMMAND_KEYS_RESET = `TRUNCATE command_keys;`;

/**
 * drizzle/0027 (N1): the collection requests, their confirmations and
 * observations — circular by FK (a request names its confirmation), so emptied
 * by TRUNCATE … CASCADE, which also empties shipment_effects (nothing
 * references that). Run before the shipments and registrations they reference.
 */
export const COLLECTION_RESET = `TRUNCATE collection_confirmations, collection_observations, collection_requests CASCADE;`;

/** drizzle/0026 (K1): obligations conditional on a cancel command, emptied before the commands. */
export const CANCEL_COMMANDS_RESET = `DELETE FROM payment_refunds WHERE command_id IS NOT NULL;`;

/** drizzle/0025's rows, emptied before the shipments, payments and submissions they reference. */
export const METHOD_CHANGES_RESET_HEAD = `
  UPDATE return_submissions SET holder = NULL, holder_since = NULL, holder_method_change = NULL
   WHERE holder_method_change IS NOT NULL;
  DELETE FROM lifecycle_wakes;`;
export const METHOD_CHANGES_RESET_TAIL = `
  DELETE FROM submission_payments WHERE method_change_id IS NOT NULL; DELETE FROM method_changes;`;

/**
 * F4-4a's tables, emptied before the F4-1 ones they reference. TRUNCATE, not
 * DELETE: the write-once tables refuse DELETE by trigger, and TRUNCATE fires
 * no row trigger.
 */
export const PARCEL_TABLES_RESET = `
  UPDATE return_submissions SET holder_command = NULL WHERE holder_command IS NOT NULL;
  DELETE FROM registration_commands;
  TRUNCATE carrier_observations, receipt_reservations, parcel_investigations, line_dispositions, parcel_dispositions, disposition_decisions,
           cutover_evidence, notification_history, order_return_snapshots,
           receipt_shortfalls, parcel_lines,
           -- Rev 7 B4: the census runs and their rows (immutable), with what names them.
           settlement_approvals, residual_census, residual_census_runs;`;
export const PARCEL_LINKS_RESET = `
  DELETE FROM registration_links; DELETE FROM parcel_registrations; DELETE FROM parcel_decisions;`;

/**
 * Production's `transact` / `readQuery` (db/transactions.ts) over a PGlite
 * handle: the driver-level transaction is one PGlite transaction in the mode
 * asked for; everything above the driver is production's own.
 */
export function pgliteTransactions(pg: PGlite) {
  const pgliteTransaction: RunTransaction = async (statements, mode) => {
    if (mode.isolationLevel !== "ReadCommitted") throw new Error(`unsupported isolation ${mode.isolationLevel}`);
    const result = await pg.transaction(async (tx) => {
      await tx.exec(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED${mode.readOnly ? " READ ONLY" : ""}`);
      const out: any[][] = [];
      for (const s of statements) out.push((await tx.query<any>(s.sql, s.params as any[])).rows);
      return out;
    });
    return result ?? [];
  };
  return transactionsOver(pgliteTransaction);
}

/**
 * Synchronous so a `vi.mock` factory can close over it; await `ready` (in a
 * `beforeAll`) before the first query.
 */
export function settlementDatabase(opts: { through?: string } = {}) {
  // `through`: stop after the migration whose file name starts with it — for a
  // test of an EARLIER migration's own SQL (e.g. drizzle/0017 before 0018
  // relocated its physical columns). Every other test runs the full chain.
  const last = opts.through ? MIGRATIONS.findIndex((f) => f.startsWith(`drizzle/${opts.through}`)) : MIGRATIONS.length - 1;
  if (last < 0) throw new Error(`no migration ${opts.through}`);
  const migrations = MIGRATIONS.slice(0, last + 1);
  const withParcels = migrations.includes("drizzle/0018_parcel_registrations.sql");
  const withPayments = migrations.includes("drizzle/0020_customer_paths_and_observation.sql");
  const withSelfWoken = migrations.includes("drizzle/0022_self_woken_attempt.sql");
  const withSubmissionPayments = migrations.includes("drizzle/0023_submission_payments.sql");
  const withPaymentRefunds = migrations.includes("drizzle/0024_payment_refunds.sql");
  const withMethodChanges = migrations.includes("drizzle/0025_method_changes.sql");
  const withCancelCommands = migrations.includes("drizzle/0026_cancel_commands_and_collection.sql");
  const withCollection = migrations.includes("drizzle/0027_collection_requests.sql");
  const withCommandKeys = migrations.includes("drizzle/0028_gateway_key_fences.sql");
  const withWindowExtensions = migrations.includes("drizzle/0038_return_window_extensions.sql");
  const withStockHolds = migrations.includes("drizzle/0029_amphora_stock_holds.sql");
  const withAdmissions = migrations.includes("drizzle/0031_settlement_admissions.sql");
  const withConflicts = migrations.includes("drizzle/0032_provider_identity.sql");
  const withPickup = migrations.includes("drizzle/0016c_outbound_pickup.sql");
  const pg = new PGlite();
  const ready = (async () => {
    await pg.exec(createTableFromSchema(schema.orders));
    await pg.exec(FROZEN_ORDER_COLUMNS_DDL);
    await pg.exec(createTableFromSchema(schema.productsOrder));
    await pg.exec(createTableFromSchema(schema.returnLabels));
    // Rev 5 R5-1a: the fee table the legacy terms price with (db/fees.ts readFeeTable).
    await pg.exec(createTableFromSchema(schema.shippingFees));
    // Production keeps `gift_card_id` for history; db/schema.ts no longer
    // models it (S3 R4), and only the reconciliation reads it, by name.
    await pg.exec(`ALTER TABLE "productsorder" ADD COLUMN IF NOT EXISTS "gift_card_id" text`);
    for (const file of migrations) await pg.exec(readFileSync(file, "utf8"));
  })();
  const db = drizzle(pg, { schema });

  const { transact, readQuery } = pgliteTransactions(pg);

  async function reset() {
    await pg.exec(`
      ${withConflicts ? PROVIDER_CONFLICTS_RESET : ""}
      ${withPickup ? PICKUP_RESET : ""}
      DELETE FROM line_action_decisions; DELETE FROM settlement_approvals;
      DELETE FROM legacy_terms_funding; DELETE FROM legacy_terms_approvals;
      DELETE FROM reconciliation_effect_decisions; DELETE FROM legacy_replacement_orders;
      DELETE FROM legacy_replacement_census; DELETE FROM replacement_funding_decisions; DELETE FROM reconciliation_voids;
      ${withAdmissions ? ADMISSIONS_RESET : ""}
      DELETE FROM hold_draft_releases; DELETE FROM settlement_holds; DELETE FROM replacement_lines; DELETE FROM settlement_operations;
      ${withMethodChanges ? METHOD_CHANGES_RESET_HEAD : ""}
      ${withCancelCommands ? CANCEL_COMMANDS_RESET : ""}
      ${withCollection ? COLLECTION_RESET : ""}
      ${withCommandKeys ? COMMAND_KEYS_RESET : ""}
      ${withWindowExtensions ? "DELETE FROM return_window_extensions;" : ""}
      ${withParcels ? PARCEL_TABLES_RESET : ""}
      ${withSelfWoken ? "UPDATE return_submissions SET self_woken_attempt_id = NULL WHERE self_woken_attempt_id IS NOT NULL;" : ""}
      DELETE FROM tracking_attempts; DELETE FROM shipment_effects; DELETE FROM return_labels;
      ${withStockHolds ? STOCK_HOLDS_RESET : ""}
      ${withMethodChanges ? METHOD_CHANGES_RESET_TAIL : ""}
      DELETE FROM return_shipments; ${withParcels ? PARCEL_LINKS_RESET : ""} DELETE FROM submission_lines;
      ${withSubmissionPayments ? "DELETE FROM submission_payments;" : ""} DELETE FROM return_submissions;
      ${withPaymentRefunds ? "DELETE FROM payment_refunds;" : ""} ${withPayments ? "DELETE FROM order_payments;" : ""} DELETE FROM ops_alerts; DELETE FROM productsorder; DELETE FROM orders;`);
  }

  return { pg, db, transact, readQuery, reset, ready };
}
