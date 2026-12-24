// Runbook step `verify-0016b` (lib/cutover/preflight.ts), run on the schema
// the step meets — main's merged baseline, through drizzle/0016c (pickup) —
// and then after F4's 0018,
// which it must refuse (Rev 7.1 change 1: 0018 is edited in place, so it may
// only run on a database that never applied it).
import { beforeAll, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { applyMigrations, settlementDatabase } from "./support/settlementDb";
import { PICKUP_0016C_TABLES, SCHEMA_0016C } from "@/lib/cutover/preflight";

const env = settlementDatabase({ through: "0016c" });
const active: any = { db: env.db, transact: env.transact, readQuery: env.readQuery };
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return active.db;
    },
    transact: (s: any) => active.transact(s),
    readQuery: (s: any) => active.readQuery(s),
  } as any)
);
/** 0016c back as it ships (its tables are empty here; the file is re-runnable once they are dropped). */
async function restorePickup() {
  await env.pg.exec(PICKUP_0016C_TABLES.map((t) => `DROP TABLE IF EXISTS ${t} CASCADE;`).join("\n"));
  await applyMigrations(env.pg, ["0016c_outbound_pickup.sql"]);
}
/** 0016b back as it ships (its tables are empty here; the file is re-runnable). */
async function restore() {
  await env.pg.exec(`DROP TABLE IF EXISTS legacy_terms_funding; DROP TABLE IF EXISTS legacy_terms_approvals;
    ALTER TABLE submission_lines DROP COLUMN IF EXISTS carried_cents CASCADE`);
  await applyMigrations(env.pg, ["0016b_legacy_terms_approvals.sql"]);
}

const preflight = async () => (await import("@/lib/cutover/preflight")).preflight();
const check = (r: Awaited<ReturnType<typeof preflight>>, id: string) => r.checks.find((c) => c.id === id)!;

describe("cutover preflight (verify-0016b)", () => {
  beforeAll(async () => {
    await env.ready;
  });

  it("main's merged schema (0016b and 0016c), F4 never applied, nothing stored against the rules: every check passes", async () => {
    const r = await preflight();
    expect(r).toMatchObject({ pass: true });
    expect(r.checks.map((c) => [c.id, c.problems])).toEqual([
      ["f4-never-applied", []], ["0016b-schema", []], ["0016c-schema", []], ["no-command-without-request", []], ["0016b-backfill", []], ["no-w4-approval", []],
    ]);
  });

  it.each<[string, string, string[]]>([
    ["nullable carried", `ALTER TABLE submission_lines ALTER COLUMN carried_cents DROP NOT NULL`,
      ["missing: column submission_lines.carried_cents integer not null", "not 0016b's: column submission_lines.carried_cents integer"]],
    ["a default on carried", `ALTER TABLE submission_lines ALTER COLUMN carried_cents SET DEFAULT 0`,
      ["missing: column submission_lines.carried_cents integer not null", "not 0016b's: column submission_lines.carried_cents integer not null default 0"]],
    ["bigint carried", `ALTER TABLE submission_lines ALTER COLUMN carried_cents TYPE bigint`,
      ["missing: column submission_lines.carried_cents integer not null", "not 0016b's: column submission_lines.carried_cents bigint not null"]],
    ["an unvalidated range check", `ALTER TABLE submission_lines DROP CONSTRAINT submission_lines_carried_check;
       ALTER TABLE submission_lines ADD CONSTRAINT submission_lines_carried_check CHECK (carried_cents >= 0 AND carried_cents <= returned_cents) NOT VALID`,
      ["missing: constraint submission_lines.submission_lines_carried_check CHECK (((carried_cents >= 0) AND (carried_cents <= returned_cents)))",
       "not 0016b's: constraint submission_lines.submission_lines_carried_check CHECK (((carried_cents >= 0) AND (carried_cents <= returned_cents))) NOT VALID"]],
    ["no ownership FK", `ALTER TABLE legacy_terms_approvals DROP CONSTRAINT legacy_terms_approvals_line_fk`,
      ["missing: constraint legacy_terms_approvals.legacy_terms_approvals_line_fk FOREIGN KEY (submission_id, productsorder_id) REFERENCES submission_lines(submission_id, productsorder_id)"]],
    ["no funding uniqueness", `ALTER TABLE legacy_terms_funding DROP CONSTRAINT legacy_terms_funding_unique`,
      ["missing: constraint legacy_terms_funding.legacy_terms_funding_unique UNIQUE (submission_id, productsorder_id, stripe_session_id)",
       "missing: index CREATE UNIQUE INDEX legacy_terms_funding_unique ON public.legacy_terms_funding USING btree (submission_id, productsorder_id, stripe_session_id)"]],
  ])("0016b-schema: %s is found", async (_l, ddl, problems) => {
    await env.pg.exec(ddl);
    try {
      const r = await preflight();
      expect(r.pass).toBe(false);
      expect(check(r, "0016b-schema").problems).toEqual(problems);
    } finally {
      await restore();
    }
  });

  it.each<[string, string, string[]]>([
    ["a missing pickup table", `DROP TABLE pickup_policy`, [
      "missing: column pickup_policy.id integer not null",
      "missing: column pickup_policy.open_from timestamp with time zone not null",
      "missing: column pickup_policy.set_at timestamp with time zone not null default now()",
      "missing: column pickup_policy.set_by text not null",
      "missing: constraint pickup_policy.pickup_policy_id_check CHECK ((id = 1))",
      "missing: constraint pickup_policy.pickup_policy_pkey PRIMARY KEY (id)",
      "missing: index CREATE UNIQUE INDEX pickup_policy_pkey ON public.pickup_policy USING btree (id)",
    ]],
    ["an altered proposal-state constraint", `ALTER TABLE pickup_proposals DROP CONSTRAINT pickup_proposals_state_check;
       ALTER TABLE pickup_proposals ADD CONSTRAINT pickup_proposals_state_check CHECK (state IN ('proposed', 'approved', 'claimed', 'dispatched', 'accepted', 'rejected', 'uncertain'))`, [
      "missing: constraint pickup_proposals.pickup_proposals_state_check CHECK ((state = ANY (ARRAY['proposed'::text, 'approved'::text, 'claimed'::text, 'dispatched'::text, 'accepted'::text, 'rejected'::text, 'uncertain'::text, 'superseded'::text])))",
      "not 0016c's: constraint pickup_proposals.pickup_proposals_state_check CHECK ((state = ANY (ARRAY['proposed'::text, 'approved'::text, 'claimed'::text, 'dispatched'::text, 'accepted'::text, 'rejected'::text, 'uncertain'::text])))",
    ]],
    ["no live-proposal partial index", `DROP INDEX pickup_proposals_one_live`, [
      "missing: index CREATE UNIQUE INDEX pickup_proposals_one_live ON public.pickup_proposals USING btree (entitlement_id) WHERE (state <> ALL (ARRAY['superseded'::text, 'rejected'::text]))",
    ]],
    ["a live-proposal index with another predicate", `DROP INDEX pickup_proposals_one_live;
       CREATE UNIQUE INDEX pickup_proposals_one_live ON pickup_proposals (entitlement_id) WHERE state NOT IN ('superseded')`, [
      "missing: index CREATE UNIQUE INDEX pickup_proposals_one_live ON public.pickup_proposals USING btree (entitlement_id) WHERE (state <> ALL (ARRAY['superseded'::text, 'rejected'::text]))",
      "not 0016c's: index CREATE UNIQUE INDEX pickup_proposals_one_live ON public.pickup_proposals USING btree (entitlement_id) WHERE (state <> 'superseded'::text)",
    ]],
    ["no standing-approval uniqueness", `DROP INDEX pickup_standing_approvals_one_in_force`, [
      "missing: index CREATE UNIQUE INDEX pickup_standing_approvals_one_in_force ON public.pickup_standing_approvals USING btree ((true)) WHERE (revoked_at IS NULL)",
    ]],
    ["an unvalidated foreign key", `ALTER TABLE pickup_attempts DROP CONSTRAINT pickup_attempts_proposal_id_fkey;
       ALTER TABLE pickup_attempts ADD CONSTRAINT pickup_attempts_proposal_id_fkey FOREIGN KEY (proposal_id) REFERENCES pickup_proposals(id) NOT VALID`, [
      "missing: constraint pickup_attempts.pickup_attempts_proposal_id_fkey FOREIGN KEY (proposal_id) REFERENCES pickup_proposals(id)",
      "not 0016c's: constraint pickup_attempts.pickup_attempts_proposal_id_fkey FOREIGN KEY (proposal_id) REFERENCES pickup_proposals(id) NOT VALID",
    ]],
  ])("0016c-schema: %s is found", async (_l, ddl, problems) => {
    await env.pg.exec(ddl);
    try {
      const r = await preflight();
      expect(r.pass).toBe(false);
      expect(check(r, "0016c-schema").problems).toEqual(problems);
    } finally {
      await restorePickup();
    }
  });

  it("main's baseline without 0016c is blocked by name, never an SQL error", async () => {
    await env.pg.exec(PICKUP_0016C_TABLES.map((t) => `DROP TABLE ${t} CASCADE;`).join("\n"));
    try {
      const r = await preflight();
      expect(r.pass).toBe(false);
      expect(check(r, "0016c-schema").problems).toHaveLength(SCHEMA_0016C.length);
      expect(check(r, "0016c-schema").problems.every((p) => p.startsWith("missing: "))).toBe(true);
      expect(check(r, "0016b-schema").problems).toEqual([]);
    } finally {
      await restorePickup();
    }
  });

  it("a database without 0016b is blocked by name, never an SQL error", async () => {
    await env.pg.exec(`DROP TABLE legacy_terms_funding; DROP TABLE legacy_terms_approvals; ALTER TABLE submission_lines DROP COLUMN carried_cents`);
    try {
      const r = await preflight();
      expect(r.pass).toBe(false);
      expect(check(r, "0016b-schema").problems).toContain("missing: column submission_lines.carried_cents integer not null");
      expect(r.checks.map((c) => c.id)).not.toContain("no-w4-approval");
    } finally {
      await restore();
    }
  });

  it.skipIf(!pg16Available)("PostgreSQL 16 describes 0016b with the same facts", async () => {
    const pg16 = await startPg16();
    const lite = { ...active };
    try {
      Object.assign(active, { db: pg16.db, transact: pg16.transact, readQuery: pg16.readQuery });
      const r = await preflight();
      expect(check(r, "0016b-schema").problems).toEqual([]);
      expect(check(r, "0016c-schema").problems).toEqual([]);
    } finally {
      Object.assign(active, lite);
      await pg16.stop();
    }
  }, 60_000);

  /** One accepted legacy submission with one line, on main's schema. */
  const W4 = "44444444-4444-4444-8444-0000000000a1";
  const seedW4 = async () => {
    await env.pg.query(`INSERT INTO orders (id, order_number) VALUES ('900', '#900') ON CONFLICT DO NOTHING`);
    await env.pg.query(
      `INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents, charged_fee_cents,
         returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
       VALUES ($1, '900', 'accepted', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 5000, 0, 5000, 0, 0, 5000, 0, now())`, [W4]);
    await env.pg.query(
      `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action, returned_cents, carried_cents, replacement_cents, pay_cents, stripe_funded_cents)
       VALUES ($1, 91, '911', 1, 'DEVOLUCIÓN', 5000, 5000, 0, 5000, 0)`, [W4]);
  };

  it("Q5 = A: one legacy_terms_approvals row blocks, naming it; none passes", async () => {
    expect(check(await preflight(), "no-w4-approval").problems).toEqual([]);
    await seedW4();
    await env.pg.query(
      `INSERT INTO legacy_terms_approvals (submission_id, productsorder_id, return_id, returned_cents, pay_cents, approved_by, evidence)
       VALUES ($1, 91, 'gid://shopify/Return/9', 5000, 5000, 'santi', 'stated')`, [W4]);
    const r = await preflight();
    expect(r.pass).toBe(false);
    expect(check(r, "no-w4-approval").problems).toEqual([`W4 approval on submission ${W4} row 91 (by santi): Santi decides it before the cutover`]);
    await env.pg.query(`DELETE FROM legacy_terms_approvals`);
  });

  it("0016b-backfill: a line carrying less than it returned is refused; returned − pay is right only under that line's approval", async () => {
    const carry = (cents: number) => env.pg.query(`UPDATE submission_lines SET carried_cents = $1, pay_cents = 1000 WHERE submission_id = $2`, [cents, W4]);
    const problems = async () => check(await preflight(), "0016b-backfill").problems;
    expect(await problems()).toEqual([]);
    await carry(4000);
    expect(await problems()).toEqual([`submission ${W4} row 91: carries 4000 of 5000 returned`]);
    await env.pg.query(`INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by) VALUES (91, $1, 'unpaid', 1000, 5000, 'santi')`, [W4]);
    expect(await problems()).toEqual([]); // approved terms: returned − pay
    await carry(3999);
    expect(await problems()).toEqual([`submission ${W4} row 91: carries 3999 of 5000 returned`]);
    await env.pg.query(`DELETE FROM settlement_approvals`);
    await carry(5000);
  });

  it("after drizzle/0018 ran on the target: refused, naming every table it found", async () => {
    await applyMigrations(env.pg, ["0017_return_lifecycle.sql", "0018_parcel_registrations.sql"]);
    const r = await preflight();
    expect(r.pass).toBe(false);
    expect(check(r, "f4-never-applied").problems).toEqual([
      "table parcel_dispositions exists: drizzle/0018 was applied here",
      "table line_dispositions exists: drizzle/0018 was applied here",
      "table residual_census exists: drizzle/0018 was applied here",
      "table residual_census_runs exists: drizzle/0018 was applied here",
      "table carrier_observations exists: drizzle/0018 was applied here",
    ]);
  });

  it("a command id stored before its request existed (0017 on, 0030 not): refused, naming the submission", async () => {
    expect(check(await preflight(), "no-command-without-request").problems).toEqual([]);
    const command = "55555555-5555-4555-8555-000000000001";
    await env.pg.query(`UPDATE return_submissions SET command_id = $1 WHERE id = $2`, [command, W4]);
    expect(check(await preflight(), "no-command-without-request").problems).toEqual([`submission ${W4}: command ${command} has no stored request`]);
  });
});
