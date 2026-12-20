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
});
