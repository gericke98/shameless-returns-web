import "server-only";
// The cutover PREFLIGHT, runbook step `verify-0016b` (F4 merge R6-8; Rev 7.1
// change 1 and Q5 = A; Codex r2 B8). READ-ONLY, against the database as main
// left it, inside the pause, before main's stray command and drizzle/0017.
// Every check is SQL over the target itself — never a file name taken as
// proof that a migration ran:
//
//   f4-never-applied  drizzle/0018 is edited in place by Rev 7 (its census-run
//                     and disposition schema): it may run only on a database
//                     that never applied it — none of the tables it creates
//                     (parcel_dispositions, line_dispositions, residual_census,
//                     residual_census_runs)
//                     exists.
//   0016b-schema      main's drizzle/0016b is in force: every column (type,
//                     NOT NULL, default — `carried_cents` has none), every
//                     constraint with its definition, VALIDATED, and every
//                     index it declares, plus the composite key its ownership
//                     FKs reference — from the catalog, both ways.
//   0016b-backfill    every line carries its returned value, as 0016b
//                     backfilled it and the portal writes it; only a line with
//                     an approval (settlement_approvals / W4) may carry
//                     returned − pay instead.
//   0016c-schema      main's drizzle/0016c (pickup-point notices) is in force:
//                     every column, constraint (VALIDATED, the state CHECKs and
//                     FKs included), key and VALID index — the partial unique
//                     indexes (one live proposal per entitlement, one standing
//                     approval in force, one open review per reason) with
//                     their predicates — of its thirteen tables, from the
//                     catalog, both ways (plan 2026-12-23-f4-pickup-
//                     integration.md §5.4, appendix D). A main-schema
//                     prerequisite proven here, outside the F4 sequence.
//   no-w4-approval    Rev 7.1 Q5 = A: W4 is frozen and its writer retired, so
//                     no legacy_terms_approvals row enters the cutover (the
//                     final gate asserts it again: postcondition m).
//   no-command-without-request
//                     Codex r2 B6: drizzle/0030 stores a submit command only
//                     WITH its canonical request (its CHECK), and an earlier
//                     command's request cannot be reconstructed. The rows are
//                     read, not the schema: 0030 being absent proves nothing
//                     about commands already stored.
//
// NOT "use server".
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { w4Approvals } from "@/lib/parcels/cutover";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type PreflightCheck = { id: string; what: string; problems: string[] };
export type PreflightReport = { pass: boolean; checks: PreflightCheck[] };

/** The tables drizzle/0018 creates that Rev 7 changed: any of them present means 0018 already ran here. */
export const F4_0018_TABLES = ["parcel_dispositions", "line_dispositions", "residual_census", "residual_census_runs", "carrier_observations"] as const;

async function f4NeverApplied(): Promise<PreflightCheck> {
  const [row] = rowsOf(
    await readQuery(sql`
      SELECT coalesce(array_agg(t ORDER BY n), ARRAY[]::text[]) AS present
        FROM unnest(${`{${F4_0018_TABLES.join(",")}}`}::text[]) WITH ORDINALITY AS x(t, n)
       WHERE to_regclass('public.' || t) IS NOT NULL`)
  );
  const present: string[] = row?.present ?? [];
  return {
    id: "f4-never-applied",
    what: "drizzle/0018 was never applied to this database (none of its disposition / census tables exists)",
    problems: present.map((t) => `table ${t} exists: drizzle/0018 was applied here`),
  };
}

/** drizzle/0016c as the catalog describes it (PostgreSQL 16 and PGlite agree: tests/cutoverPreflight.test.ts). */
export const SCHEMA_0016C: readonly string[] = [
  "column outbound_carrier_refs.amphora_order_id text not null",
  "column outbound_carrier_refs.first_seen_at timestamp with time zone not null default now()",
  "column outbound_carrier_refs.kind text not null",
  "column outbound_carrier_refs.reference text not null",
  "column outbound_orders.amphora_created_at timestamp with time zone",
  "column outbound_orders.amphora_order_id text not null",
  "column outbound_orders.amphora_status text",
  "column outbound_orders.carrier text",
  "column outbound_orders.carrier_number text",
  "column outbound_orders.carrier_url text",
  "column outbound_orders.first_seen_at timestamp with time zone not null default now()",
  "column outbound_orders.order_name text",
  "column outbound_orders.shipped_at timestamp with time zone",
  "column outbound_orders.shopify_order_id text",
  "column outbound_orders.stage text not null default 'unshipped'::text",
  "column outbound_orders.updated_at timestamp with time zone not null default now()",
  "column parcel_observations.amphora_order_id text not null",
  "column parcel_observations.carrier text not null",
  "column parcel_observations.id uuid not null",
  "column parcel_observations.newest_event_at timestamp with time zone",
  "column parcel_observations.observed_at timestamp with time zone not null default now()",
  "column parcel_observations.payload jsonb not null",
  "column parcel_observations.payload_hash text not null",
  "column parcel_observations.run_id uuid not null",
  "column parcel_reviews.amphora_order_id text not null",
  "column parcel_reviews.detail text",
  "column parcel_reviews.disposition text",
  "column parcel_reviews.evidence text",
  "column parcel_reviews.id uuid not null",
  "column parcel_reviews.opened_at timestamp with time zone not null default now()",
  "column parcel_reviews.reason text not null",
  "column parcel_reviews.resolved_at timestamp with time zone",
  "column parcel_reviews.reviewer text",
  "column parcel_state.amphora_order_id text not null",
  "column parcel_state.evidence_hash text not null",
  "column parcel_state.evidence_version integer not null default 1",
  "column parcel_state.newest_event_at timestamp with time zone",
  "column parcel_state.observation_id uuid not null",
  "column parcel_state.observed_on date not null",
  "column parcel_state.reading jsonb not null",
  "column parcel_state.updated_at timestamp with time zone not null default now()",
  "column pickup_attempts.claimed_at timestamp with time zone not null default clock_timestamp()",
  "column pickup_attempts.dispatched_at timestamp with time zone",
  "column pickup_attempts.error text",
  "column pickup_attempts.error_code integer",
  "column pickup_attempts.id uuid not null",
  "column pickup_attempts.lease_gen integer not null",
  "column pickup_attempts.message_id text",
  "column pickup_attempts.outcome text",
  "column pickup_attempts.owner uuid not null",
  "column pickup_attempts.proposal_id uuid not null",
  "column pickup_entitlements.amphora_order_id text not null",
  "column pickup_entitlements.created_at timestamp with time zone not null default now()",
  "column pickup_entitlements.id uuid not null",
  "column pickup_entitlements.purpose text not null",
  "column pickup_entitlements.state text not null default 'open'::text",
  "column pickup_entitlements.updated_at timestamp with time zone not null default now()",
  "column pickup_policy.id integer not null",
  "column pickup_policy.open_from timestamp with time zone not null",
  "column pickup_policy.set_at timestamp with time zone not null default now()",
  "column pickup_policy.set_by text not null",
  "column pickup_proposals.approved_at timestamp with time zone",
  "column pickup_proposals.approved_by text",
  "column pickup_proposals.attempt_id uuid",
  "column pickup_proposals.carrier_url text not null",
  "column pickup_proposals.content jsonb not null",
  "column pickup_proposals.content_hash text not null",
  "column pickup_proposals.created_at timestamp with time zone not null default now()",
  "column pickup_proposals.dispatched_at timestamp with time zone",
  "column pickup_proposals.entitlement_id uuid not null",
  "column pickup_proposals.error text",
  "column pickup_proposals.error_code integer",
  "column pickup_proposals.evidence_version integer not null",
  "column pickup_proposals.id uuid not null",
  "column pickup_proposals.lease_gen integer not null default 0",
  "column pickup_proposals.lease_until timestamp with time zone",
  "column pickup_proposals.locale text not null",
  "column pickup_proposals.message_id text",
  "column pickup_proposals.owner uuid",
  "column pickup_proposals.recipient text not null",
  "column pickup_proposals.send_on date not null",
  "column pickup_proposals.standing_approval_id uuid",
  "column pickup_proposals.state text not null default 'proposed'::text",
  "column pickup_proposals.updated_at timestamp with time zone not null default now()",
  "column pickup_standing_approvals.granted_at timestamp with time zone not null default now()",
  "column pickup_standing_approvals.granted_by text not null",
  "column pickup_standing_approvals.id uuid not null",
  "column pickup_standing_approvals.revoked_at timestamp with time zone",
  "column pickup_standing_approvals.revoked_by text",
  "column reader_nonces.nonce text not null",
  "column reader_nonces.seen_at timestamp with time zone not null default now()",
  "column reader_run_items.amphora_order_id text not null",
  "column reader_run_items.carrier text not null",
  "column reader_run_items.carrier_url text not null",
  "column reader_run_items.detail text",
  "column reader_run_items.outcome text not null default 'pending'::text",
  "column reader_run_items.run_id uuid not null",
  "column reader_run_items.updated_at timestamp with time zone not null default now()",
  "column reader_runs.created_at timestamp with time zone not null default now()",
  "column reader_runs.id uuid not null",
  "column reader_runs.madrid_date date not null",
  "column reader_runs.reader_id text",
  "column reader_runs.started_at timestamp with time zone",
  "constraint outbound_carrier_refs.outbound_carrier_refs_amphora_order_id_fkey FOREIGN KEY (amphora_order_id) REFERENCES outbound_orders(amphora_order_id)",
  "constraint outbound_carrier_refs.outbound_carrier_refs_kind_check CHECK ((kind = ANY (ARRAY['amphora_carrier_number'::text, 'gls_expedition'::text])))",
  "constraint outbound_carrier_refs.outbound_carrier_refs_pkey PRIMARY KEY (amphora_order_id, kind, reference)",
  "constraint outbound_orders.outbound_orders_pkey PRIMARY KEY (amphora_order_id)",
  "constraint outbound_orders.outbound_orders_stage_check CHECK ((stage = ANY (ARRAY['unshipped'::text, 'open'::text, 'closed'::text, 'review'::text])))",
  "constraint parcel_observations.parcel_observations_amphora_order_id_fkey FOREIGN KEY (amphora_order_id) REFERENCES outbound_orders(amphora_order_id)",
  "constraint parcel_observations.parcel_observations_pkey PRIMARY KEY (id)",
  "constraint parcel_observations.parcel_observations_run_id_fkey FOREIGN KEY (run_id) REFERENCES reader_runs(id)",
  "constraint parcel_reviews.parcel_reviews_amphora_order_id_fkey FOREIGN KEY (amphora_order_id) REFERENCES outbound_orders(amphora_order_id)",
  "constraint parcel_reviews.parcel_reviews_pkey PRIMARY KEY (id)",
  "constraint parcel_state.parcel_state_amphora_order_id_fkey FOREIGN KEY (amphora_order_id) REFERENCES outbound_orders(amphora_order_id)",
  "constraint parcel_state.parcel_state_observation_id_fkey FOREIGN KEY (observation_id) REFERENCES parcel_observations(id)",
  "constraint parcel_state.parcel_state_pkey PRIMARY KEY (amphora_order_id)",
  "constraint pickup_attempts.pickup_attempts_outcome_check CHECK ((outcome = ANY (ARRAY['accepted'::text, 'rejected'::text, 'uncertain'::text, 'superseded'::text, 'expired'::text])))",
  "constraint pickup_attempts.pickup_attempts_pkey PRIMARY KEY (id)",
  "constraint pickup_attempts.pickup_attempts_proposal_id_fkey FOREIGN KEY (proposal_id) REFERENCES pickup_proposals(id)",
  "constraint pickup_attempts.pickup_attempts_proposal_id_lease_gen_key UNIQUE (proposal_id, lease_gen)",
  "constraint pickup_entitlements.pickup_entitlements_amphora_order_id_fkey FOREIGN KEY (amphora_order_id) REFERENCES outbound_orders(amphora_order_id)",
  "constraint pickup_entitlements.pickup_entitlements_amphora_order_id_purpose_key UNIQUE (amphora_order_id, purpose)",
  "constraint pickup_entitlements.pickup_entitlements_pkey PRIMARY KEY (id)",
  "constraint pickup_entitlements.pickup_entitlements_purpose_check CHECK ((purpose = ANY (ARRAY['first'::text, 'reminder'::text])))",
  "constraint pickup_entitlements.pickup_entitlements_state_check CHECK ((state = ANY (ARRAY['open'::text, 'spent'::text, 'uncertain'::text, 'refused'::text])))",
  "constraint pickup_policy.pickup_policy_id_check CHECK ((id = 1))",
  "constraint pickup_policy.pickup_policy_pkey PRIMARY KEY (id)",
  "constraint pickup_proposals.pickup_proposals_check CHECK (((approved_by IS NULL) OR (standing_approval_id IS NULL)))",
  "constraint pickup_proposals.pickup_proposals_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES pickup_entitlements(id)",
  "constraint pickup_proposals.pickup_proposals_locale_check CHECK ((locale = ANY (ARRAY['es'::text, 'en'::text])))",
  "constraint pickup_proposals.pickup_proposals_pkey PRIMARY KEY (id)",
  "constraint pickup_proposals.pickup_proposals_standing_approval_id_fkey FOREIGN KEY (standing_approval_id) REFERENCES pickup_standing_approvals(id)",
  "constraint pickup_proposals.pickup_proposals_state_check CHECK ((state = ANY (ARRAY['proposed'::text, 'approved'::text, 'claimed'::text, 'dispatched'::text, 'accepted'::text, 'rejected'::text, 'uncertain'::text, 'superseded'::text])))",
  "constraint pickup_standing_approvals.pickup_standing_approvals_check CHECK (((revoked_by IS NULL) = (revoked_at IS NULL)))",
  "constraint pickup_standing_approvals.pickup_standing_approvals_pkey PRIMARY KEY (id)",
  "constraint reader_nonces.reader_nonces_pkey PRIMARY KEY (nonce)",
  "constraint reader_run_items.reader_run_items_amphora_order_id_fkey FOREIGN KEY (amphora_order_id) REFERENCES outbound_orders(amphora_order_id)",
  "constraint reader_run_items.reader_run_items_outcome_check CHECK ((outcome = ANY (ARRAY['pending'::text, 'observed'::text, 'failed'::text])))",
  "constraint reader_run_items.reader_run_items_pkey PRIMARY KEY (run_id, amphora_order_id)",
  "constraint reader_run_items.reader_run_items_run_id_fkey FOREIGN KEY (run_id) REFERENCES reader_runs(id)",
  "constraint reader_runs.reader_runs_madrid_date_key UNIQUE (madrid_date)",
  "constraint reader_runs.reader_runs_pkey PRIMARY KEY (id)",
  "index CREATE INDEX outbound_orders_stage ON public.outbound_orders USING btree (stage)",
  "index CREATE INDEX parcel_observations_order ON public.parcel_observations USING btree (amphora_order_id, observed_at)",
  "index CREATE UNIQUE INDEX outbound_carrier_refs_pkey ON public.outbound_carrier_refs USING btree (amphora_order_id, kind, reference)",
  "index CREATE UNIQUE INDEX outbound_orders_pkey ON public.outbound_orders USING btree (amphora_order_id)",
  "index CREATE UNIQUE INDEX parcel_observations_pkey ON public.parcel_observations USING btree (id)",
  "index CREATE UNIQUE INDEX parcel_reviews_one_open ON public.parcel_reviews USING btree (amphora_order_id, reason) WHERE (resolved_at IS NULL)",
  "index CREATE UNIQUE INDEX parcel_reviews_pkey ON public.parcel_reviews USING btree (id)",
  "index CREATE UNIQUE INDEX parcel_state_pkey ON public.parcel_state USING btree (amphora_order_id)",
  "index CREATE UNIQUE INDEX pickup_attempts_pkey ON public.pickup_attempts USING btree (id)",
  "index CREATE UNIQUE INDEX pickup_attempts_proposal_id_lease_gen_key ON public.pickup_attempts USING btree (proposal_id, lease_gen)",
  "index CREATE UNIQUE INDEX pickup_entitlements_amphora_order_id_purpose_key ON public.pickup_entitlements USING btree (amphora_order_id, purpose)",
  "index CREATE UNIQUE INDEX pickup_entitlements_pkey ON public.pickup_entitlements USING btree (id)",
  "index CREATE UNIQUE INDEX pickup_policy_pkey ON public.pickup_policy USING btree (id)",
  "index CREATE UNIQUE INDEX pickup_proposals_one_live ON public.pickup_proposals USING btree (entitlement_id) WHERE (state <> ALL (ARRAY['superseded'::text, 'rejected'::text]))",
  "index CREATE UNIQUE INDEX pickup_proposals_pkey ON public.pickup_proposals USING btree (id)",
  "index CREATE UNIQUE INDEX pickup_standing_approvals_one_in_force ON public.pickup_standing_approvals USING btree ((true)) WHERE (revoked_at IS NULL)",
  "index CREATE UNIQUE INDEX pickup_standing_approvals_pkey ON public.pickup_standing_approvals USING btree (id)",
  "index CREATE UNIQUE INDEX reader_nonces_pkey ON public.reader_nonces USING btree (nonce)",
  "index CREATE UNIQUE INDEX reader_run_items_pkey ON public.reader_run_items USING btree (run_id, amphora_order_id)",
  "index CREATE UNIQUE INDEX reader_runs_madrid_date_key ON public.reader_runs USING btree (madrid_date)",
  "index CREATE UNIQUE INDEX reader_runs_pkey ON public.reader_runs USING btree (id)",
];

/** drizzle/0016b as the catalog describes it (PostgreSQL 16 and 17 agree: tests/cutoverPreflight.test.ts). */
export const SCHEMA_0016B: readonly string[] = [
  "column legacy_terms_approvals.submission_id uuid not null",
  "column legacy_terms_approvals.productsorder_id integer not null",
  "column legacy_terms_approvals.return_id text not null",
  "column legacy_terms_approvals.returned_cents integer not null",
  "column legacy_terms_approvals.pay_cents integer not null",
  "column legacy_terms_approvals.stripe_funded_cents integer not null default 0",
  "column legacy_terms_approvals.stripe_sessions text[] not null default '{}'::text[]",
  "column legacy_terms_approvals.approved_by text not null",
  "column legacy_terms_approvals.evidence text not null",
  "column legacy_terms_approvals.approved_at timestamp with time zone not null default now()",
  "column legacy_terms_funding.submission_id uuid not null",
  "column legacy_terms_funding.productsorder_id integer not null",
  "column legacy_terms_funding.stripe_session_id text not null",
  "column legacy_terms_funding.session_amount_cents integer not null",
  "column legacy_terms_funding.funded_cents integer not null",
  "column legacy_terms_funding.approved_by text not null",
  "column legacy_terms_funding.evidence text not null",
  "column legacy_terms_funding.created_at timestamp with time zone not null default now()",
  "column submission_lines.carried_cents integer not null",
  "constraint legacy_terms_approvals.legacy_terms_approvals_approved_by_check CHECK ((length(TRIM(BOTH FROM approved_by)) > 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_check CHECK (((pay_cents >= 0) AND (pay_cents <= returned_cents)))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_evidence_check CHECK ((length(TRIM(BOTH FROM evidence)) > 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_line_fk FOREIGN KEY (submission_id, productsorder_id) REFERENCES submission_lines(submission_id, productsorder_id)",
  "constraint legacy_terms_approvals.legacy_terms_approvals_pkey PRIMARY KEY (submission_id, productsorder_id)",
  "constraint legacy_terms_approvals.legacy_terms_approvals_return_id_check CHECK ((length(TRIM(BOTH FROM return_id)) > 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_returned_cents_check CHECK ((returned_cents >= 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_stripe_funded_cents_check CHECK ((stripe_funded_cents >= 0))",
  "constraint legacy_terms_approvals.legacy_terms_approvals_submission_id_fkey FOREIGN KEY (submission_id) REFERENCES return_submissions(id)",
  "constraint legacy_terms_funding.legacy_terms_funding_approval_fk FOREIGN KEY (submission_id, productsorder_id) REFERENCES legacy_terms_approvals(submission_id, productsorder_id)",
  "constraint legacy_terms_funding.legacy_terms_funding_approved_by_check CHECK ((length(TRIM(BOTH FROM approved_by)) > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_evidence_check CHECK ((length(TRIM(BOTH FROM evidence)) > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_funded_cents_check CHECK ((funded_cents > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_session_amount_cents_check CHECK ((session_amount_cents > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_stripe_session_id_check CHECK ((length(TRIM(BOTH FROM stripe_session_id)) > 0))",
  "constraint legacy_terms_funding.legacy_terms_funding_unique UNIQUE (submission_id, productsorder_id, stripe_session_id)",
  "constraint submission_lines.submission_lines_carried_check CHECK (((carried_cents >= 0) AND (carried_cents <= returned_cents)))",
  "constraint submission_lines.submission_lines_pkey PRIMARY KEY (submission_id, productsorder_id)",
  "index CREATE INDEX legacy_terms_approvals_line_idx ON public.legacy_terms_approvals USING btree (productsorder_id)",
  "index CREATE UNIQUE INDEX legacy_terms_approvals_pkey ON public.legacy_terms_approvals USING btree (submission_id, productsorder_id)",
  "index CREATE INDEX legacy_terms_funding_session_idx ON public.legacy_terms_funding USING btree (stripe_session_id)",
  "index CREATE UNIQUE INDEX legacy_terms_funding_unique ON public.legacy_terms_funding USING btree (submission_id, productsorder_id, stripe_session_id)",
];

/** The comparison every schema check makes: the catalog's facts against the expected list, both ways. */
function schemaCheck(id: string, what: string, expected: readonly string[], rows: any[], label: string): PreflightCheck {
  const found = new Set(rows.map((r) => String(r.fact)));
  const want = new Set(expected);
  return {
    id,
    what,
    problems: [
      ...expected.filter((f) => !found.has(f)).map((f) => `missing: ${f}`),
      ...Array.from(found).filter((f) => !want.has(f)).sort().map((f) => `not ${label}'s: ${f}`),
    ],
  };
}

/** drizzle/0016c's tables (pickup-point notices). */
export const PICKUP_0016C_TABLES = [
  "outbound_orders",
  "outbound_carrier_refs",
  "reader_runs",
  "reader_run_items",
  "reader_nonces",
  "parcel_observations",
  "parcel_state",
  "pickup_entitlements",
  "pickup_standing_approvals",
  "pickup_proposals",
  "pickup_attempts",
  "pickup_policy",
  "parcel_reviews",
] as const;

/** Every column, constraint and valid index of whole tables, as catalog facts (the same fact shapes as 0016b's). */
const tableFacts = (tables: readonly string[]) => sql`
  WITH t AS (SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind = 'r'
                AND c.relname = ANY(${`{${tables.join(",")}}`}::text[]))
  SELECT 'column ' || t.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
         || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
         || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') AS fact
    FROM pg_attribute a JOIN t ON t.oid = a.attrelid
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint ' || t.relname || '.' || k.conname || ' ' || pg_get_constraintdef(k.oid)
         || CASE WHEN k.convalidated OR pg_get_constraintdef(k.oid) LIKE '%NOT VALID' THEN '' ELSE ' NOT VALID' END
    FROM pg_constraint k JOIN t ON t.oid = k.conrelid
   WHERE k.contype <> 'n'
  UNION ALL
  SELECT 'index ' || pg_get_indexdef(i.indexrelid)
    FROM pg_index i JOIN t ON t.oid = i.indrelid
   WHERE i.indisvalid`;

async function schema0016c(): Promise<PreflightCheck> {
  return schemaCheck(
    "0016c-schema",
    "drizzle/0016c's pickup tables — columns, validated constraints, keys, FKs and valid (partial) indexes — are in force, exactly",
    SCHEMA_0016C,
    rowsOf(await readQuery(tableFacts(PICKUP_0016C_TABLES))),
    "0016c"
  );
}

async function schema0016b(): Promise<PreflightCheck> {
  const rows = rowsOf(
    await readQuery(sql`
      WITH t AS (SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relkind = 'r'
                    AND c.relname IN ('submission_lines', 'legacy_terms_approvals', 'legacy_terms_funding'))
      SELECT 'column ' || t.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
             || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
             || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') AS fact
        FROM pg_attribute a JOIN t ON t.oid = a.attrelid
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attnum > 0 AND NOT a.attisdropped AND (t.relname <> 'submission_lines' OR a.attname = 'carried_cents')
      UNION ALL
      -- NOT NULL is the columns' fact above (PostgreSQL 18 also lists it as a constraint).
      SELECT 'constraint ' || t.relname || '.' || k.conname || ' ' || pg_get_constraintdef(k.oid)
             || CASE WHEN k.convalidated OR pg_get_constraintdef(k.oid) LIKE '%NOT VALID' THEN '' ELSE ' NOT VALID' END
        FROM pg_constraint k JOIN t ON t.oid = k.conrelid
       WHERE k.contype <> 'n'
         AND (t.relname <> 'submission_lines' OR k.contype = 'p' OR k.conname = 'submission_lines_carried_check')
      UNION ALL
      SELECT 'index ' || pg_get_indexdef(i.indexrelid)
        FROM pg_index i JOIN t ON t.oid = i.indrelid
       WHERE t.relname <> 'submission_lines' AND i.indisvalid`)
  );
  return schemaCheck("0016b-schema", "drizzle/0016b's columns, validated constraints, keys and indexes are in force, exactly", SCHEMA_0016B, rows, "0016b");
}

async function backfill0016b(): Promise<PreflightCheck> {
  const rows = rowsOf(
    await readQuery(sql`
      SELECT l.submission_id::text AS submission_id, l.productsorder_id AS po, l.carried_cents AS carried, l.returned_cents AS returned
        FROM submission_lines l
       WHERE l.carried_cents <> l.returned_cents
         AND NOT (l.carried_cents = l.returned_cents - l.pay_cents
                  AND (EXISTS (SELECT 1 FROM settlement_approvals a
                                WHERE a.submission_id = l.submission_id AND a.productsorder_id = l.productsorder_id)
                       OR EXISTS (SELECT 1 FROM legacy_terms_approvals t
                                   WHERE t.submission_id = l.submission_id AND t.productsorder_id = l.productsorder_id)))
       ORDER BY 1, 2`)
  );
  return {
    id: "0016b-backfill",
    what: "every line carries its returned value, or returned − pay under an approval of that line",
    problems: rows.map((r) => `submission ${r.submission_id} row ${r.po}: carries ${r.carried} of ${r.returned} returned`),
  };
}

async function noW4Approval(): Promise<PreflightCheck> {
  const what = "no legacy_terms_approvals row exists (Q5 = A: W4 is frozen; the cutover carries none)";
  const rows = rowsOf(await readQuery(w4Approvals()));
  return {
    id: "no-w4-approval",
    what,
    problems: rows.map((r) => `W4 approval on submission ${r.submission_id} row ${r.productsorder_id} (by ${r.approved_by}): Santi decides it before the cutover`),
  };
}

async function noCommandWithoutRequest(): Promise<PreflightCheck> {
  // As JSON: before drizzle/0017 the table has neither column, between 0017
  // and 0030 only the id — the same question is asked of every shape.
  const rows = rowsOf(
    await readQuery(sql`
      SELECT s.id::text AS id, s.j ->> 'command_id' AS command_id
        FROM (SELECT x.id, to_jsonb(x) AS j FROM return_submissions x) s
       WHERE s.j ->> 'command_id' IS NOT NULL AND s.j ->> 'command_payload' IS NULL
       ORDER BY s.id`)
  );
  return {
    id: "no-command-without-request",
    what: "every submission holding a submit command id also holds its canonical request (drizzle/0030 refuses any other)",
    problems: rows.map((r) => `submission ${r.id}: command ${r.command_id} has no stored request`),
  };
}

export async function preflight(): Promise<PreflightReport> {
  const schema = await schema0016b();
  const checks = [await f4NeverApplied(), schema, await schema0016c(), await noCommandWithoutRequest()];
  // The rows 0016b holds are read only from a database that has it: without
  // its schema the report already blocks, and there is nothing to read.
  if (schema.problems.length === 0) checks.push(await backfill0016b(), await noW4Approval());
  return { pass: checks.every((c) => c.problems.length === 0), checks };
}

export function renderPreflight(report: PreflightReport): string {
  const lines = [`preflight: ${report.pass ? "PASS" : "BLOCKED"}`];
  for (const c of report.checks) {
    lines.push(`  ${c.problems.length === 0 ? "ok  " : "FAIL"} ${c.id}: ${c.what}`);
    for (const p of c.problems) lines.push(`         - ${p}`);
  }
  return lines.join("\n");
}
