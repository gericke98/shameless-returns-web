import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { processingSubmission } from "./support/lifecycleFixture";
import { transactionsOver, type Statement } from "@/db/transactions";

// D5: `registration-ops release-failed` is a CAS (failed → cancelled) whose
// consequences — the shipment, the parcel, the freed lines — must belong to
// the release that won it. Two real PostgreSQL 16 connections: two operators
// releasing the same failed submission at once; and the loser released only
// AFTER the winner freed the lines and the customer started a new draft on
// them — the loser must write nothing, so the draft survives.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/lifecycle/run", () => ({ startLifecycle: async () => ({ runId: "run", recorded: true }) }));
vi.mock("@/lib/server/opsAlertOutbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/opsAlertOutbox")>()),
  enqueueOpsAlert: async () => true,
  enqueueOpsAlerts: async () => ({ failed: 0 }),
}));

type Gate = { match: (s: Statement) => boolean; reached: Promise<void>; release: () => void; arrive: () => Promise<void> };
const gates: Gate[] = [];
function gate(match: (s: Statement) => boolean): Gate {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  const released = new Promise<void>((r) => (release = r));
  const g: Gate = { match, reached, release, arrive: async () => (reach(), await released) };
  gates.push(g);
  return g;
}

const target: { db: any; transact: (s: any) => Promise<any>; readQuery: (s: any) => Promise<any> } = {
  db: null,
  transact: async () => [],
  readQuery: async () => ({ rows: [] }),
};
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({
  get default() {
    return target.db;
  },
  transact: (s: any) => target.transact(s),
  readQuery: (s: any) => target.readQuery(s),
}))()));

const ORDER = "300";
const ROWS = [Number(`${ORDER}1`), Number(`${ORDER}2`)];
/** The release's CAS statement (lib/parcels/ops.ts releaseFailed). */
const CAS = (s: Statement) => s.sql.includes("SET state = 'cancelled', cancelled_by");

describe.skipIf(!pg16Available)("release-failed under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

  beforeAll(async () => {
    env = await startPg16();
    target.readQuery = (s) => env.readQuery(s);
    target.transact = transactionsOver(async (statements, mode) => {
      const client = await env.pool.connect();
      try {
        await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED${mode.readOnly ? " READ ONLY" : ""}`);
        const out: any[][] = [];
        for (const s of statements) {
          out.push((await client.query(s.sql, s.params as any[])).rows);
          const g = gates.find((x) => x.match(s));
          if (g) {
            gates.splice(gates.indexOf(g), 1);
            await g.arrive();
          }
        }
        await client.query("COMMIT");
        return out;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }).transact;
    target.db = new Proxy(env.db, {
      get: (db, key) =>
        key === "execute" ? async (statement: any) => ({ rows: (await target.transact([statement]))[0] ?? [] }) : Reflect.get(db, key),
    });
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    gates.length = 0;
    await env.reset();
  });

  /** A CORREOS submission the lifecycle failed, its rows confirmed into its Shopify return. */
  async function failedSubmission() {
    const { sub } = await processingSubmission(q, ORDER, "CORREOS");
    await q(`UPDATE return_submissions SET state = 'failed', failed_at = now(), failed_reason = 'test' WHERE id = $1`, [sub.id]);
    await q(`UPDATE productsorder SET confirmed = true, return_id = 'gid://shopify/Return/OLD', action = 'DEVOLUCIÓN' WHERE id = ANY ($1)`, [ROWS]);
    return sub;
  }
  const release = async (subId: string, by: string) => {
    const { releaseFailed } = await import("@/lib/parcels/ops");
    const { systemTarget } = await import("@/lib/server/identity");
    return releaseFailed(systemTarget("registration-ops"), { submissionId: subId, by, evidence: `${by} decided` }, { write: true });
  };
  const stillWaiting = (p: Promise<unknown>, ms = 300) =>
    Promise.race([p.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);

  it("two operators at once: exactly one release wins, the other waits on the lock and is refused", async () => {
    for (let round = 0; round < 5; round += 1) {
      await env.reset();
      const sub = await failedSubmission();
      const held = gate(CAS);
      const first = release(sub.id, "ana");
      await held.reached; // ana's CAS is done, not committed; she holds the submission
      const second = release(sub.id, "bea");
      expect(await stillWaiting(second)).toBe(true);
      held.release();
      expect(await first).toMatch(/^released/);
      expect(await second).toMatch(/^refused: .* changed while it was being released/);
      expect(await q(`SELECT state, cancelled_by FROM return_submissions WHERE id = $1`, [sub.id])).toEqual([
        { state: "cancelled", cancelled_by: "ana" },
      ]);
      expect(await q(`SELECT count(*)::int AS live FROM parcel_registrations WHERE state = 'live'`)).toEqual([{ live: 0 }]);
    }
  });

  it("the loser writes NOTHING: a draft the customer started on the freed lines survives it", async () => {
    const sub = await failedSubmission();
    // ana wins and commits; bea's transaction was already waiting on the lock.
    const held = gate(CAS);
    const first = release(sub.id, "ana");
    await held.reached;
    const second = release(sub.id, "bea");
    expect(await stillWaiting(second)).toBe(true);
    // bea is stopped right after her own CAS statement, if it lets her go on.
    const loserAfterCas = gate(CAS);
    held.release();
    expect(await first).toMatch(/^released/);
    await Promise.race([loserAfterCas.reached, second.catch(() => undefined)]);

    // The lines are free: the customer picks them again in the wizard (a
    // draft write — orderScope's — on rows no submission holds).
    await q(`UPDATE productsorder SET action = 'CAMBIO', reason = 'size' WHERE id = $1`, [ROWS[0]]);
    loserAfterCas.release();

    expect(await second).toMatch(/^refused: .* changed while it was being released/);
    expect(await q(`SELECT action, reason FROM productsorder WHERE id = $1`, [ROWS[0]])).toEqual([{ action: "CAMBIO", reason: "size" }]);
    expect(await q(`SELECT state, cancelled_by FROM return_submissions WHERE id = $1`, [sub.id])).toEqual([
      { state: "cancelled", cancelled_by: "ana" },
    ]);
  });
});
