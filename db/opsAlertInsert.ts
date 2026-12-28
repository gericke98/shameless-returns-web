// THE ops-alert outbox insert, in one place (F4-1 T7 review, Codex #1). Pure:
// it builds a statement and runs nothing, so both db/drizzle.ts (the
// table-bound writer that runs it alone) and a producer's own transaction
// (lib/server/opsAlertOutbox.ts `opsAlertStatement`) use this same text.
import { sql, type SQL } from "drizzle-orm";

export type OpsAlert = { dedupeKey: string; subject: string; body: string };

/**
 * Insert the alert unless its dedupe key exists. Rows: `[{ id }]` if queued,
 * `[]` if the key existed or `onlyIf` was false.
 *
 * `onlyIf` lets a producer queue the alert in the SAME statement as the change
 * it reports — e.g. a data-modifying CTE `changed` and
 * `onlyIf = EXISTS (SELECT 1 FROM changed)` — so the condition and its alert
 * commit together or not at all.
 */
export function opsAlertInsert(alert: OpsAlert, onlyIf?: SQL): SQL {
  return sql`INSERT INTO ops_alerts (dedupe_key, subject, body)
    SELECT ${alert.dedupeKey}::text, ${alert.subject}::text, ${alert.body}::text
    ${onlyIf ? sql`WHERE ${onlyIf}` : sql``}
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id`;
}

/**
 * The same insert for a SET of alerts a statement decides (one per row its
 * data-modifying CTE changed): `rows` is a SELECT of exactly
 * (dedupe_key, subject, body). Rows: `[{ dedupe_key, subject }]` of those queued.
 */
export function opsAlertRowsInsert(rows: SQL): SQL {
  return sql`INSERT INTO ops_alerts (dedupe_key, subject, body)
    SELECT a.dedupe_key::text, a.subject::text, a.body::text FROM (${rows}) AS a (dedupe_key, subject, body)
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING dedupe_key, subject`;
}
