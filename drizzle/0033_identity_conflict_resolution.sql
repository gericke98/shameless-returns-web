-- F4 cutover B6: an operator's decision on ONE provider identity conflict
-- (drizzle/0032 provider_identity_conflicts; lib/server/identityConflicts.ts,
-- scripts/resolve-identity-conflict.ts).
--
-- A conflict row is evidence and stays (never deleted). Its decision is
-- recorded ON the row, once, with who, the evidence and when:
--
--   binding-stands   the owner's binding as it was when the conflict was seen
--                    (bound_id, or unbound) is right; the contradicting
--                    Amphora ids are not this owner's.
--   bound            the owner was unbound and the operator names which of the
--                    observed ids is its own (`resolution_bound_id`, one of
--                    `observed_ids`); the same statement binds it.
--
-- Only an UNRESOLVED conflict blocks its owner (lib/server/amphoraIdentity.ts
-- holdUncontested / registrationUncontested). A repeat sighting of the SAME
-- evidence (owner, kind, bound id, observed ids) only moves last_seen_at, so a
-- decided conflict stays decided; different evidence is a new row and blocks
-- again.
--
-- Additive: nullable columns, CHECKs every existing row passes (all NULL), one
-- trigger. Old code never reads them. Run as one transaction, after 0032:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0033_identity_conflict_resolution.sql

ALTER TABLE "provider_identity_conflicts" ADD COLUMN IF NOT EXISTS "resolution" text;
ALTER TABLE "provider_identity_conflicts" ADD COLUMN IF NOT EXISTS "resolution_bound_id" text;
ALTER TABLE "provider_identity_conflicts" ADD COLUMN IF NOT EXISTS "resolved_by" text;
ALTER TABLE "provider_identity_conflicts" ADD COLUMN IF NOT EXISTS "resolution_evidence" text;
ALTER TABLE "provider_identity_conflicts" ADD COLUMN IF NOT EXISTS "resolved_at" timestamp with time zone;

ALTER TABLE "provider_identity_conflicts" DROP CONSTRAINT IF EXISTS "provider_identity_conflicts_resolution_check";
ALTER TABLE "provider_identity_conflicts" ADD CONSTRAINT "provider_identity_conflicts_resolution_check"
  CHECK (
    ("resolution" IS NULL AND "resolution_bound_id" IS NULL AND "resolved_by" IS NULL
     AND "resolution_evidence" IS NULL AND "resolved_at" IS NULL)
    OR ("resolution" IN ('binding-stands', 'bound')
        AND "resolved_by" IS NOT NULL AND "resolved_by" ~ '[^[:space:]]'
        AND "resolution_evidence" IS NOT NULL AND "resolution_evidence" ~ '[^[:space:]]'
        AND "resolved_at" IS NOT NULL
        AND (("resolution" = 'bound') = ("resolution_bound_id" IS NOT NULL))
        AND ("resolution_bound_id" IS NULL OR "resolution_bound_id" = ANY ("observed_ids")))
  );

-- Decided once: a decision is never changed or withdrawn; the evidence it
-- decided (owner, kind, bound id, observed ids) never changes either.
CREATE OR REPLACE FUNCTION "identity_conflict_decided_once"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."stock_hold_id" IS DISTINCT FROM OLD."stock_hold_id"
     OR NEW."registration_id" IS DISTINCT FROM OLD."registration_id"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."bound_id" IS DISTINCT FROM OLD."bound_id"
     OR NEW."observed_ids" IS DISTINCT FROM OLD."observed_ids" THEN
    RAISE EXCEPTION 'provider_identity_conflicts: the evidence of % is immutable', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."resolved_at" IS NOT NULL
     AND (NEW."resolution" IS DISTINCT FROM OLD."resolution"
          OR NEW."resolution_bound_id" IS DISTINCT FROM OLD."resolution_bound_id"
          OR NEW."resolved_by" IS DISTINCT FROM OLD."resolved_by"
          OR NEW."resolution_evidence" IS DISTINCT FROM OLD."resolution_evidence"
          OR NEW."resolved_at" IS DISTINCT FROM OLD."resolved_at") THEN
    RAISE EXCEPTION 'provider_identity_conflicts: % is decided once', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS "provider_identity_conflicts_decided_once" ON "provider_identity_conflicts";
CREATE TRIGGER "provider_identity_conflicts_decided_once"
  BEFORE UPDATE ON "provider_identity_conflicts"
  FOR EACH ROW EXECUTE FUNCTION "identity_conflict_decided_once"();
CREATE INDEX IF NOT EXISTS "provider_identity_conflicts_unresolved_idx"
  ON "provider_identity_conflicts" ((COALESCE("stock_hold_id", "registration_id"))) WHERE "resolved_at" IS NULL;
