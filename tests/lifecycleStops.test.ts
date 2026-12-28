import { beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { PGlite } from "@electric-sql/pglite";
import { PgDialect } from "drizzle-orm/pg-core";
import { EFFECT_STATES, type EffectKind } from "@/lib/lifecycle/effects";
import { stopsLifecycle, stopsLifecycleSql, type StopInput } from "@/lib/lifecycle/lanes";

// The engine module is read for its constants only; no database here.
vi.mock("@/db/drizzle", () => ({ readQuery: vi.fn(), writeDb: vi.fn() }));

// T7 §2 + N2: ONE rule for what stops a lifecycle — the run reads it in TS
// (lanes.ts `stopsLifecycle`), recovery in SQL (`stopsLifecycleSql`). They
// must agree over every (kind × planned × state × resolution), or the run and
// recovery disagree about whether a return is finished.

const KINDS: EffectKind[] = ["shopify_return", "correos_label", "amphora_create", "amphora_approve", "notify"];
const RESOLUTIONS = [null, "confirmed", "rejected", "redispatch"] as const;

const cases: StopInput[] = KINDS.flatMap((kind) =>
  [true, false].flatMap((planned) =>
    EFFECT_STATES.flatMap((state) => RESOLUTIONS.map((resolution) => ({ kind, planned, state, resolution })))
  )
);

describe("stopsLifecycle ≡ stopsLifecycleSql", () => {
  const pg = new PGlite();
  beforeAll(async () => {
    await pg.waitReady;
  });

  it("agree on every combination", async () => {
    const rows = cases.map(
      (c, i) => sql`(${i}::int, ${c.kind}::text, ${c.planned ? 1 : null}::smallint, ${c.state}::text, ${c.resolution}::text)`
    );
    const query = new PgDialect().sqlToQuery(sql`
      SELECT i, ${stopsLifecycleSql(sql`e`)} AS stops
        FROM (VALUES ${sql.join(rows, sql`, `)}) AS e(i, kind, seq, state, resolution)
       ORDER BY i`);
    const result = await pg.query<{ i: number; stops: boolean }>(query.sql, query.params as any[]);
    expect(result.rows).toHaveLength(cases.length);
    const disagreements = result.rows
      .map((r) => ({ ...cases[r.i], sql: r.stops, ts: stopsLifecycle(cases[r.i]) }))
      .filter((r) => r.sql !== r.ts);
    expect(disagreements).toEqual([]);
  });

  it("the rule itself (§2, N2)", () => {
    const stops = (over: Partial<StopInput>) =>
      stopsLifecycle({ kind: "correos_label", planned: true, state: "confirmed", resolution: null, ...over });
    expect(stops({ state: "unknown" })).toBe(true);
    expect(stops({ state: "refused" })).toBe(true);
    expect(stops({ state: "rejected" })).toBe(true);
    expect(stops({ state: "resolved", resolution: "rejected" })).toBe(true);
    expect(stops({ state: "resolved", resolution: "confirmed" })).toBe(false);
    expect(stops({ state: "undispatched" })).toBe(false);
    expect(stops({ state: "dispatched" })).toBe(false);
    // A provider's "no" to an email continues (B11); OUR refusal of it stops (N2).
    expect(stops({ kind: "notify", state: "rejected" })).toBe(false);
    expect(stops({ kind: "notify", state: "resolved", resolution: "rejected" })).toBe(false);
    expect(stops({ kind: "notify", state: "refused" })).toBe(true);
    expect(stops({ kind: "notify", state: "unknown" })).toBe(true);
    // An unplanned reminder never stops anything; an approval always counts.
    expect(stops({ kind: "notify", planned: false, state: "unknown" })).toBe(false);
    expect(stops({ kind: "notify", planned: false, state: "refused" })).toBe(false);
    expect(stops({ kind: "amphora_approve", planned: false, state: "unknown" })).toBe(true);
    expect(stops({ kind: "amphora_approve", planned: false, state: "rejected" })).toBe(true);
  });
});
