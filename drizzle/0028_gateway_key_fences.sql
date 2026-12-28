-- cm-plan G2 + G2 REV 2: gateway recovery — a command key's ABSENCE becomes a
-- stored fact.
--
-- A caller that lost the answer to a POST (timeout, 5xx) cannot tell "my
-- command was never decided" from "it was decided and I lost the answer" by
-- reading alone: a GET that finds nothing may be racing the decision. So the
-- key itself is a row:
--
--   command_keys (kind, id)   one row per command key, ever (immutable):
--     a CLAIM   (fenced_at NULL): written by the deciding transaction itself
--               (requestMethodChange, confirmCollection) as its FIRST
--               statement, before its locks; it commits with the decision or
--               not at all;
--     a FENCE   (fenced_at, fenced_by): written by POST …/fence when NO
--               decision exists under that id: the command "did not happen",
--               and never will — a later claim of the key asserts it is not
--               fenced (RG001 `fenced:<kind>:<id>`) and rolls back.
--
-- The primary key serialises a claim against a fence: the second inserter
-- waits for the first to commit or roll back, and READ COMMITTED gives the
-- next statement a fresh snapshot (Postgres uniqueness — the same mechanism
-- as the decisions' own `ON CONFLICT (id)` replay).
--
-- R2-1: every decision has an unfenced key, by construction. G2 ships in the
-- same cutover deploy as 0025–0027 (the decision tables do not exist on prod
-- before it), and the backfill below covers any database (a preview branch)
-- that already holds decisions. The fence's own INSERT also refuses over any
-- stored decision (lib/gateway/fence.ts).
--
-- Additive: one new table, its trigger, its backfill. Run as one transaction,
-- after 0027:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0028_gateway_key_fences.sql

CREATE TABLE IF NOT EXISTS "command_keys" (
  "kind" text NOT NULL CHECK ("kind" IN ('method-change', 'collection-confirmation')),
  "id" uuid NOT NULL,
  "fenced_at" timestamp with time zone,
  "fenced_by" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("kind", "id"),
  CONSTRAINT "command_keys_fence_check" CHECK (("fenced_at" IS NULL) = ("fenced_by" IS NULL)),
  CONSTRAINT "command_keys_fenced_by_check" CHECK ("fenced_by" IS NULL OR "fenced_by" ~ '[^[:space:]]')
);

-- A key is a fact: never changed, never removed.
CREATE OR REPLACE FUNCTION "command_keys_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'command_keys are immutable (% %)', OLD.kind, OLD.id;
END $$;
DROP TRIGGER IF EXISTS "command_keys_immutable" ON "command_keys";
CREATE TRIGGER "command_keys_immutable"
  BEFORE UPDATE OR DELETE ON "command_keys" FOR EACH ROW EXECUTE FUNCTION "command_keys_immutable"();

-- R2-1b: every stored decision gets its (unfenced) key.
INSERT INTO "command_keys" ("kind", "id")
SELECT 'method-change', "id" FROM "method_changes"
UNION ALL
SELECT 'collection-confirmation', "id" FROM "collection_confirmations"
ON CONFLICT DO NOTHING;
