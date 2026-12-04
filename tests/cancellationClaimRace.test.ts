import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FatalError } from "workflow";
import { pg16Available, startPg16 } from "./support/pg16";
import { processingSubmission } from "./support/lifecycleFixture";
import { vid } from "./support/verified";
import { transactionsOver, type Statement } from "@/db/transactions";
import { confirmClaimedCancel } from "./support/cancelCommand";

// Gap a (F4-1 fix round, G2): no effect may be claimed while a customer
// cancellation holds the submission. The cancellation decides from our data
// what exists at Amphora (lib/server/amphoraReturnOf.ts: a SELF create still
// undispatched is "none"); a claim slipping in behind that read would create
// a return nobody cancels. Two real PostgreSQL 16 connections, each
// transaction held open while the other runs, in both orders.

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

const ORDER = "100";
/** The cancellation's hold (submissionScope.ts claimForCancellation). */
const TAKES_HOLD = (s: Statement) => s.sql.includes("SET holder = 'cancellation'");
/** The lifecycle's claim (effects.ts claim). */
const CLAIMS = (s: Statement) => s.sql.includes("SET state = 'dispatched'");

describe.skipIf(!pg16Available)("a cancellation hold and a lifecycle claim under two connections (PostgreSQL 16)", () => {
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
    // One-statement writes run as their own transaction, as Neon runs them.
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

  /** An accepted SELF submission whose amphora_create is still undispatched, and a stub provider for it. */
  async function acceptedSelf() {
    const { sub, generation, shipmentId } = await processingSubmission(q, ORDER, "SELF");
    await q(`UPDATE return_submissions SET state = 'accepted', accepted_at = now() WHERE id = $1`, [sub.id]);
    await q(`UPDATE submission_lines SET submission_state = 'accepted' WHERE submission_id = $1`, [sub.id]);
    const { systemTarget } = await import("@/lib/server/identity");
    const scope = { submissionId: sub.id, orderId: ORDER, generation, job: systemTarget(ORDER, "return-lifecycle") };
    const ref = { shipmentId, kind: "amphora_create" as const, commandKey: "" };
    const dispatch = vi.fn(async () => ({ kind: "ambiguous" as const, reason: "test: sent, answer lost" }));
    const runCreate = async () => {
      const { runEffect } = await import("@/lib/lifecycle/effects");
      return runEffect({ ref, scope, prepare: async () => ({ body: "frozen" }), dispatch } as any);
    };
    return { sub, runCreate, dispatch };
  }
  const createState = async () => (await q(`SELECT state FROM shipment_effects WHERE kind = 'amphora_create'`))[0].state;
  const stillWaiting = (p: Promise<unknown>, ms = 300) =>
    Promise.race([p.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);

  it("the hold first: the claim on the other connection waits, then refuses — nothing sent; the cancellation completes", async () => {
    const { sub, runCreate, dispatch } = await acceptedSelf();
    const { claimForCancellation, finishCancellation } = await import("@/lib/server/submissionScope");
    const { storedAmphoraReturns } = await import("@/lib/server/amphoraReturnOf");

    const held = gate(TAKES_HOLD);
    const hold = claimForCancellation(sub);
    await held.reached; // the cancellation's transaction holds the submission (not committed)
    const claim = runCreate();
    expect(await stillWaiting(claim)).toBe(true); // the claim waits on the shipment row the hold locked

    held.release();
    expect(await hold).toBe("claimed");
    // The claim saw the hold: it took nothing and sent nothing.
    await expect(claim).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    expect(dispatch).not.toHaveBeenCalled();
    expect(await createState()).toBe("undispatched");

    // The cancellation's read is the truth, and it finishes.
    expect((await storedAmphoraReturns(vid(ORDER), [sub.id])).get(sub.id)).toMatchObject({ kind: "none" });
    await finishCancellation(vid(ORDER), [sub], await confirmClaimedCancel(env.pool as any, sub.id));
    expect(await q(`SELECT state, holder FROM return_submissions WHERE id = $1`, [sub.id])).toEqual([{ state: "cancelled", holder: "cancellation" }]);
    // Cancelled: still nothing may be claimed.
    await expect(runCreate()).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("the claim first: the hold waits for it, then the cancellation sees the create in flight and is not told 'none'", async () => {
    const { sub, runCreate, dispatch } = await acceptedSelf();
    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    const { storedAmphoraReturns } = await import("@/lib/server/amphoraReturnOf");

    const held = gate(CLAIMS);
    const claim = runCreate();
    await held.reached; // the claim's transaction has the effect dispatched (not committed)
    const hold = claimForCancellation(sub);
    expect(await stillWaiting(hold)).toBe(true); // the hold waits on the shipment row the claim locked

    held.release();
    expect(await claim).toMatchObject({ status: "unknown" });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await hold).toBe("claimed");
    // The cancellation reads a create that may exist at Amphora: never "none".
    expect((await storedAmphoraReturns(vid(ORDER), [sub.id])).get(sub.id)).toMatchObject({ kind: "missing" });
  });
});
