// The Postgres DRIVER of db/drizzle.ts, replaced for Workflow integration tests
// (tests/**/*.integration.test.ts).
//
// Under @workflow/vitest the steps run from the plugin's generated bundle, in
// which every project-local module (db/drizzle.ts included) is bundled inline:
// `vi.mock("@/db/drizzle")` cannot reach them. What CAN be replaced is an npm
// package those modules import, once the bundle loads through Vitest's module
// runner (vitest.config.mts, docs: testing § Mocking). So the test swaps the
// two driver packages db/drizzle.ts imports — and nothing else:
//   - `@neondatabase/serverless`'s `neon()`: the client whose
//     `sql.transaction([...], { isolationLevel, readOnly })` db/drizzle.ts's
//     `neonTransaction` calls — answered by ONE PGlite transaction in that mode;
//   - `drizzle-orm/neon-http`'s `drizzle()`: a drizzle handle over the same PGlite.
// Everything above the driver — `transactionsOver`, `transact`, `readQuery`,
// `writeDb`, the outbox writer — is production's own code, in the step bundle
// and in the test's own module graph alike, over ONE in-process database.
//
// `afterStatement` lets a test act at an exact point between two statements of
// the code under test (an interleaving), the way the pg16 race tests hold a
// second connection: it runs after the transaction containing a statement that
// matches commits.
import { drizzle } from "drizzle-orm/pglite";
import type { PGlite } from "@electric-sql/pglite";

type Env = { pg: PGlite };

type Query = { text: string; params: unknown[] };

export type StatementTap = { match: (text: string) => boolean; run: () => Promise<void> | void; once?: boolean };

export function neonOver(env: () => Env, taps: StatementTap[] = []) {
  const neon = () => {
    // @neondatabase/serverless 1.x: `sql` is a tagged template only, and a
    // parameterised statement is `sql.query(text, params)`. Calling `sql(text,
    // params)` as a function throws in the real driver, so it throws here too —
    // the shim must never accept a call form production can no longer make.
    const sql: any = () => {
      throw new Error("neon 1.x: call sql.query(text, params), not sql(text, params)");
    };
    sql.query = (text: string, params: unknown[] = []): Query => ({ text, params });
    sql.transaction = async (queries: Query[], opts: { isolationLevel?: string; readOnly?: boolean } = {}) => {
      if (opts.isolationLevel && opts.isolationLevel !== "ReadCommitted") {
        throw new Error(`unsupported isolation ${opts.isolationLevel}`);
      }
      const { pg } = env();
      const results = await pg.transaction(async (tx) => {
        await tx.exec(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED${opts.readOnly ? " READ ONLY" : ""}`);
        const out: Array<{ rows: any[] }> = [];
        for (const q of queries) out.push({ rows: (await tx.query<any>(q.text, q.params as any[])).rows });
        return out;
      });
      for (const tap of [...taps]) {
        if (!queries.some((q) => tap.match(q.text))) continue;
        if (tap.once !== false) taps.splice(taps.indexOf(tap), 1);
        await tap.run();
      }
      return results ?? [];
    };
    return sql;
  };
  return { neon };
}

/** `drizzle-orm/neon-http`'s `drizzle`, answering with a PGlite handle (resolved lazily, per call). */
export function neonHttpOver(env: () => Env) {
  let handle: ReturnType<typeof drizzle> | null = null;
  let schema: any;
  const current = () => (handle ??= drizzle(env().pg, { schema }));
  return {
    drizzle: (_client: unknown, options: { schema?: unknown } = {}) => {
      schema = options.schema;
      // db/drizzle.ts `Object.assign`s `transact` onto the handle: kept on the
      // proxy's own target, everything else is the PGlite handle's.
      return new Proxy({} as any, {
        get: (own, key) => {
          if (Reflect.has(own, key)) return own[key];
          const target: any = current();
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
}
