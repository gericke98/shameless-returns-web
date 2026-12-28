// Intent: the submission's lifecycle plan as rows (F4 plan rev 3 §A, B2, B8).
//
// Accepting a submission — free at submit, paid in the Stripe webhook — moves
// it to `processing` AND writes its shipment and that lane's planned effects,
// in ONE statement (lib/server/submissionScope.ts). The lane's effects are not
// re-encoded here: this module turns `plannedEffects()` (lib/lifecycle/lanes.ts,
// the one place a lane's order is written) into a VALUES table for every lane,
// and the statement joins it on the shipment's method — the submission's own
// `return_method`. So the plan the run reads (`seq` order) is exactly what
// `plannedEffects` said at the moment of intent.
//
// NOT "use server". Imports nothing request-bound.
import { sql, type SQL } from "drizzle-orm";
import { LANE_METHODS, plannedEffects } from "./lanes";

/**
 * Whether a CORREOS return also pre-registers its parcel on Amphora (create +
 * approve). Read once, at intent, and frozen into the plan (B8): a run never
 * re-reads the flag. On unless the env says exactly "off" (any case) — the
 * reading the pre-F4 domestic pre-registration (lib/server/amphoraReturn.ts,
 * removed in F4-1 T6) used, unchanged.
 */
export function domesticPreregisterFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.AMPHORA_DOMESTIC_PREREGISTER ?? "").toLowerCase() !== "off";
}

/** Every lane's planned effects, as (method, kind, command_key, seq) rows, seq 1..n per lane. */
export function lanePlanRows(opts: { domesticPreregister: boolean }) {
  return LANE_METHODS.flatMap((method) =>
    plannedEffects(method, opts).map((effect, i) => ({
      method,
      kind: effect.kind,
      commandKey: effect.commandKey,
      seq: i + 1,
    }))
  );
}

/**
 * The `plan` CTE: `plan(method, kind, command_key, seq) AS (VALUES …)`.
 * Typed explicitly — bind parameters in a VALUES list are otherwise `text`.
 */
export function lanePlanCte(opts: { domesticPreregister: boolean }): SQL {
  const rows = lanePlanRows(opts).map(
    (r) => sql`(${r.method}::text, ${r.kind}::text, ${r.commandKey}::text, ${r.seq}::smallint)`
  );
  return sql`plan(method, kind, command_key, seq) AS (VALUES ${sql.join(rows, sql`, `)})`;
}

/**
 * The CTEs that follow an accept CTE named `acc` (which RETURNS the accepted
 * submission's `id`, `order_id`, `return_method`, `email_locale`): `reg`
 * inserts the parcel this submission will travel in (F4-4a: a lifecycle
 * submission is always its own new parcel) with its email language decided by
 * its owner — this submission's, basis `submission` (D11-A, drizzle/0030) —
 * `link` records the membership (`decided_by = 'lifecycle'`;
 * its Shopify return id is written by the confirmation), `sh` inserts its one
 * shipment naming that parcel, `eff` inserts the lane's planned effects
 * (undispatched; the generation is written by the claim,
 * lib/lifecycle/effects.ts). All read `acc`, so when the accept matched
 * nothing, nothing is inserted. The ids are minted here so the four rows
 * name each other explicitly.
 */
export const shipmentAndEffects = sql`
      ids AS (
        SELECT acc.id AS submission_id, acc.order_id, acc.return_method, acc.email_locale,
               gen_random_uuid() AS registration_id FROM acc
      ),
      reg AS (
        INSERT INTO parcel_registrations (id, order_id, origin, email_locale, email_locale_basis)
        SELECT ids.registration_id, ids.order_id, 'lifecycle', ids.email_locale, 'submission' FROM ids
        RETURNING id
      ),
      link AS (
        INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by)
        SELECT ids.registration_id, ids.submission_id, ids.order_id, 'lifecycle' FROM ids
        RETURNING 1
      ),
      sh AS (
        INSERT INTO return_shipments (submission_id, order_id, method, registration_id)
        SELECT ids.submission_id, ids.order_id, ids.return_method, ids.registration_id FROM ids
        RETURNING id, method
      ),
      eff AS (
        INSERT INTO shipment_effects (shipment_id, kind, command_key, seq)
        SELECT sh.id, plan.kind, plan.command_key, plan.seq
          FROM sh JOIN plan ON plan.method = sh.method
        RETURNING 1
      )`;
