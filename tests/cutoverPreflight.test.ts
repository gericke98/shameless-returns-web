// Runbook step `verify-0016b` (lib/cutover/preflight.ts), run on the schema
// the step meets — main's, through drizzle/0016b — and then after F4's 0018,
// which it must refuse (Rev 7.1 change 1: 0018 is edited in place, so it may
// only run on a database that never applied it).
import { beforeAll, describe, expect, it, vi } from "vitest";
import { applyMigrations, settlementDatabase } from "./support/settlementDb";

const env = settlementDatabase({ through: "0016b" });
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()
  )
);

const preflight = async () => (await import("@/lib/cutover/preflight")).preflight();
const check = (r: Awaited<ReturnType<typeof preflight>>, id: string) => r.checks.find((c) => c.id === id)!;

describe("cutover preflight (verify-0016b)", () => {
  beforeAll(async () => {
    await env.ready;
  });

  it("main's schema, F4 never applied: f4-never-applied passes", async () => {
    const r = await preflight();
    expect(check(r, "f4-never-applied").problems).toEqual([]);
  });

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

  it("after drizzle/0018 ran on the target: refused, naming every table it found", async () => {
    await applyMigrations(env.pg, ["0017_return_lifecycle.sql", "0018_parcel_registrations.sql"]);
    const r = await preflight();
    expect(r.pass).toBe(false);
    expect(check(r, "f4-never-applied").problems).toEqual([
      "table parcel_dispositions exists: drizzle/0018 was applied here",
      "table line_dispositions exists: drizzle/0018 was applied here",
      "table residual_census exists: drizzle/0018 was applied here",
      "table residual_census_runs exists: drizzle/0018 was applied here",
    ]);
  });

  it("a command id stored before its request existed (0017 on, 0030 not): refused, naming the submission", async () => {
    expect(check(await preflight(), "no-command-without-request").problems).toEqual([]);
    const command = "55555555-5555-4555-8555-000000000001";
    await env.pg.query(`UPDATE return_submissions SET command_id = $1 WHERE id = $2`, [command, W4]);
    expect(check(await preflight(), "no-command-without-request").problems).toEqual([`submission ${W4}: command ${command} has no stored request`]);
  });
});
