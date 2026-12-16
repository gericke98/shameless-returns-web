import { describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { sys, vid } from "./support/verified";
import { aCommand } from "./support/submitCommand";

// db/drizzle.ts against the REAL @neondatabase/serverless (>= 1.0), with only
// the network replaced: `neonConfig.fetchFunction` answers the HTTP request
// in-process. It pins what production sends Neon's /sql endpoint for
// `transact` / `readQuery` — the parameterised statements (`sql.query`), the
// isolation level and READ ONLY — and that the driver's full results come back
// as each statement's rows. readQuery.test.ts covers the SQL semantics on a
// real PostgreSQL 16; this covers the driver call it cannot (it stubs the
// driver module).

const requests: Array<{ body: any; headers: Record<string, string> }> = [];
/** When set, the endpoint answers the next request with this Postgres error (Neon's HTTP 400 body). */
const failNext: { error: { message: string; code: string } | null } = { error: null };

vi.mock("@neondatabase/serverless", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@neondatabase/serverless")>();
  actual.neonConfig.fetchFunction = async (_url: string, init: any) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = JSON.parse(init.body);
    requests.push({ body, headers });
    if (failNext.error) {
      const error = failNext.error;
      failNext.error = null;
      return new Response(JSON.stringify(error), { status: 400, headers: { "content-type": "application/json" } });
    }
    // Neon's wire format: the driver always asks for array mode
    // (`Neon-Array-Mode: true`) and builds the row objects itself.
    const one = (params: unknown[]) => ({
      command: "SELECT",
      rowCount: 1,
      fields: [{ name: "echo", dataTypeID: 25 }],
      rows: [[String(params?.[0] ?? "none")]],
    });
    const payload = Array.isArray(body.queries) ? { results: body.queries.map((q: any) => one(q.params)) } : one(body.params);
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  };
  return actual;
});
process.env.DATABASE_URL ??= "postgresql://user:pass@ep-placeholder.eu-central-1.aws.neon.tech/none";

describe("db/drizzle on the real Neon driver (network stubbed)", () => {
  it("readQuery sends one parameterised statement in a READ ONLY, READ COMMITTED transaction", async () => {
    const { readQuery } = await import("@/db/drizzle");
    requests.length = 0;
    expect(await readQuery(sql`SELECT ${"a"}::text AS echo`)).toEqual({ rows: [{ echo: "a" }] });
    expect(requests).toHaveLength(1);
    expect(requests[0].body.queries).toEqual([{ query: "SELECT $1::text AS echo", params: ["a"] }]);
    expect(requests[0].headers["neon-batch-isolation-level"]).toBe("ReadCommitted");
    expect(requests[0].headers["neon-batch-read-only"]).toBe("true");
  });

  it("transact sends every statement in one writable transaction and returns each one's rows", async () => {
    const { writeDb } = await import("@/db/drizzle");
    requests.length = 0;
    const out = await writeDb(sys).transact([sql`SELECT ${"x"}::text AS echo`, sql`SELECT ${"y"}::text AS echo`]);
    expect(out).toEqual([[{ echo: "x" }], [{ echo: "y" }]]);
    expect(requests).toHaveLength(1);
    expect(requests[0].body.queries.map((q: any) => q.params)).toEqual([["x"], ["y"]]);
    expect(requests[0].headers["neon-batch-isolation-level"]).toBe("ReadCommitted");
    expect(requests[0].headers["neon-batch-read-only"]).toBe("false");
  });

  it("drizzle's execute returns { rows }, the shape every rowsOf helper reads", async () => {
    const { writeDb } = await import("@/db/drizzle");
    const result: any = await writeDb(sys).execute(sql`SELECT ${"z"}::text AS echo`);
    expect(result.rows).toEqual([{ echo: "z" }]);
  });

  // proposeSubmission runs through `transact` (F4-1 T9.1: two statements, one
  // transaction), which is the driver's own transaction call: the driver's
  // error arrives as itself, with its Postgres code (drizzle's `execute` path
  // would wrap it in DrizzleQueryError with the code on `.cause`;
  // isUniqueViolation reads both).
  it("a unique violation still reads as proposeSubmission's conflict", async () => {
    const { proposeSubmission } = await import("@/lib/server/submissionScope");
    const { buildAgreement } = await import("@/lib/agreement");
    const lines = [{ id: 1, action: "DEVOLUCIÓN" as const, quantity: 1, returnedCents: 5000, replacementCents: 0, degraded: false }];
    const input = {
      returnMethod: "CORREOS",
      agreement: buildAgreement({ lines, returnLegCents: 500, outboundLegCents: 0, feeCents: 500, selfBooked: false, tender: "refund" }),
      lines: [{ productsorderId: 1, shopifyLineItemId: "li-1", fulfillmentLineItemId: "fli-1", newVariantId: null, newVariantTitle: null, reason: "size", notes: null }],
      prior: null,
      command: aCommand(),
    };

    failNext.error = { message: "duplicate key value violates unique constraint", code: "23505" };
    expect(await proposeSubmission(vid("o1"), input)).toEqual({ ok: false, conflict: true });

    failNext.error = { message: "deadlock detected", code: "40P01" };
    await expect(proposeSubmission(vid("o1"), input)).rejects.toMatchObject({ code: "40P01" });
  });
});
