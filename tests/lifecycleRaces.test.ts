import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { processingSubmission } from "./support/lifecycleFixture";
import { vid } from "./support/verified";
import { transactionsOver, type Statement } from "@/db/transactions";

// F4-1 T8, layer "races": what only TWO real connections can show (PGlite is a
// single connection). PostgreSQL 16, local and throwaway (tests/support/pg16.ts).
//
// 1. The SELF reminder's claim (lock the shipment row, then the guarded
//    UPDATE — lib/lifecycle/effects.ts `claim`, guard `reminderClaimGuard`)
//    against a tracking-attempt writer that follows the producer contract
//    (lanes.ts: lock the same shipment row, then insert the attempt). Whoever
//    takes the shipment lock first is first: a writer that locked first is
//    always seen by the claim (withheld), and a claim that locked first commits
//    before the attempt can.
// 2. Two generations racing ONE effect's claim: exactly one dispatch.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));

const sent: Array<{ tag: string }> = [];
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      post: async (url: string, body: any) => {
        if (!url.includes("postmark")) throw new Error(`unexpected ${url}`);
        sent.push({ tag: String(body?.Tag) });
        return { status: 200, data: { ErrorCode: 0, MessageID: `pm-${sent.length}` } };
      },
    },
  };
});

/**
 * A pause inside a transaction, right after the statement that matches:
 * `reached` resolves when the transaction holds what that statement took,
 * and the transaction goes on (and commits) once `release()` is called.
 */
type Gate = { match: (s: Statement) => boolean; reached: Promise<void>; release: () => void };
const gates: Gate[] = [];
/** Commit order across connections: the claim transaction logs itself here once COMMIT returned. */
const commits: string[] = [];
const IS_CLAIM = (s: Statement) => /SET state = 'dispatched'/.test(s.sql);
function gate(match: (s: Statement) => boolean): Gate {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  const released = new Promise<void>((r) => (release = r));
  const g: Gate = { match, reached, release };
  (g as any).arrive = async () => {
    reach();
    await released;
  };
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

process.env.POSTMARK_SERVER_TOKEN = "pm-token";
process.env.NEXT_PUBLIC_APP_URL = "https://returns.example";

const ORDER = "100";
const job = vid(ORDER);
/** The claim's shipment lock (after the submission lock, R3-5); matched without its FOR UPDATE so a revert still pauses there. */
const LOCKS_SHIPMENT = (s: Statement) => /^\s*SELECT sh\.id FROM return_shipments sh/.test(s.sql);

describe.skipIf(!pg16Available)("lifecycle claims under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

  beforeAll(async () => {
    env = await startPg16();
    target.db = env.db;
    target.readQuery = (s) => env.readQuery(s);
    // Production's transactionsOver over a real connection, with a gate check
    // after every statement (tests/support/pg16.ts, plus the pause).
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
            await (g as any).arrive();
          }
        }
        await client.query("COMMIT");
        const claimAt = statements.findIndex(IS_CLAIM);
        if (claimAt >= 0) commits.push(out[claimAt]?.length ? "claim" : "claim-lost-or-withheld");
        return out;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }).transact;
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  /** Writer connections a failing test left open: rolled back so the next test's reset is not blocked. */
  const open: Array<{ query: (q: string) => Promise<unknown>; release: () => void }> = [];
  afterEach(async () => {
    for (const c of open.splice(0)) {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
  });
  beforeEach(async () => {
    gates.length = 0;
    commits.length = 0;
    sent.length = 0;
    await env.reset();
  });

  /** The F4-2 producer contract on its own connection: lock the shipment, insert the attempt — then wait to commit. */
  async function attemptWriter(shipmentId: string) {
    const client = await env.pool.connect();
    open.push(client);
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const locked = client.query(`SELECT id FROM return_shipments WHERE id = $1 FOR UPDATE`, [shipmentId]).then(() =>
      client.query(
        `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url) VALUES ($1, 'NX9', 'NACEX', '') RETURNING id`,
        [shipmentId]
      )
    );
    return {
      locked,
      async commit() {
        await locked;
        await client.query("COMMIT");
        open.splice(open.indexOf(client), 1);
        client.release();
      },
    };
  }

  /** True while `p` has not settled after `ms` (it is waiting on a lock). */
  const stillWaiting = (p: Promise<unknown>, ms = 300) =>
    Promise.race([p.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);

  const reminder = async () => (await q(`SELECT state, last_error FROM shipment_effects WHERE command_key = 'reminder'`))[0];

  async function selfShipment() {
    const { sub, generation, shipmentId } = await processingSubmission(q, ORDER, "SELF");
    const input = { submissionId: sub.id, orderId: ORDER, generation };
    return { sub, generation, shipmentId, input };
  }

  it("the writer locks first: the reminder's claim waits for it, then sees the attempt and is withheld — nothing sent", async () => {
    const { shipmentId, input } = await selfShipment();
    const { selfNudge } = await import("@/lib/lifecycle/steps");

    // The reminder's effect row exists already: only the CLAIM meets the writer.
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, 'notify', 'reminder')`, [shipmentId]);
    const writer = await attemptWriter(shipmentId);
    await writer.locked; // holds the shipment row, attempt inserted, not committed
    const nudge = selfNudge(job, input, shipmentId, "reminder");
    expect(await stillWaiting(nudge)).toBe(true); // blocked on the shipment lock

    await writer.commit();
    await nudge;
    expect(await reminder()).toMatchObject({ state: "refused", last_error: "withheld: the customer has already given a tracking number, or the return is no longer self-shipped" });
    expect(sent).toEqual([]);
  });

  it("the claim locks first: the writer waits for the claim to commit, so the attempt commits after it", async () => {
    const { shipmentId, input } = await selfShipment();
    const { selfNudge } = await import("@/lib/lifecycle/steps");
    const paused = gate(LOCKS_SHIPMENT);
    const nudge = selfNudge(job, input, shipmentId, "reminder");
    await paused.reached; // the claim holds the shipment row, its UPDATE not yet run

    const writer = await attemptWriter(shipmentId);
    const committed = writer.commit().then(() => commits.push("attempt"));
    expect(await stillWaiting(writer.locked)).toBe(true); // the producer waits for the claim

    paused.release();
    await nudge;
    await committed;

    // The claim committed (as a claim) before the attempt could.
    expect(commits).toEqual(["claim", "attempt"]);
    expect(await reminder()).toMatchObject({ state: "confirmed" });
    expect(sent).toEqual([{ tag: "reminder" }]);
    expect(await q(`SELECT state FROM tracking_attempts`)).toEqual([{ state: "submitted" }]);
  });

  // F4-4a R3-5: the claim takes the SUBMISSION lock first (effects.ts
  // lifecycleLockPrefix), and installing a generation updates that row — so
  // the install now waits for a claim in flight instead of overtaking it. The
  // old generation's claim commits and sends; the install then proceeds, and
  // the new generation finds the effect confirmed. Still exactly one dispatch.
  it("two generations race one effect's claim: the install waits for the old claim holding the submission lock — exactly one dispatch", async () => {
    const { sub, generation, shipmentId, input } = await selfShipment();
    const { runEffect } = await import("@/lib/lifecycle/effects");
    const { advanceGeneration } = await import("@/lib/lifecycle/run");
    const [effect] = await q(`SELECT id FROM shipment_effects WHERE kind = 'notify' AND shipment_id = $1`, [shipmentId]);
    const dispatched: number[] = [];
    const spec = (g: number) => ({
      ref: { shipmentId, kind: "notify" as const, commandKey: "instructions" },
      scope: { job, submissionId: sub.id, orderId: ORDER, generation: g },
      prepare: async () => ({ g }),
      dispatch: async (req: { g: number }) => {
        dispatched.push(req.g);
        return { kind: "confirmed" as const, externalId: `msg-${req.g}`, evidence: null };
      },
    });

    const paused = gate(LOCKS_SHIPMENT);
    const old = runEffect(spec(generation));
    await paused.reached; // the claim holds the submission AND shipment rows
    const install = advanceGeneration(job, sub.id, generation);
    expect(await stillWaiting(install)).toBe(true); // the install waits on the submission lock
    paused.release();

    expect(await old).toMatchObject({ status: "confirmed", externalId: `msg-${generation}` });
    expect(await install).toBe(generation + 1);
    expect(await runEffect(spec(generation + 1))).toMatchObject({ status: "confirmed", externalId: `msg-${generation}` });
    expect(dispatched).toEqual([generation]);
    expect(await q(`SELECT state FROM shipment_effects WHERE id = $1`, [effect.id])).toEqual([{ state: "confirmed" }]);
    void input;
  });

  it("two senders of the SAME generation (a redelivered step) both pass the pre-read: the second claim waits, then finds it dispatched — one dispatch", async () => {
    const { sub, generation, shipmentId } = await selfShipment();
    const { runEffect } = await import("@/lib/lifecycle/effects");
    const dispatched: string[] = [];
    const spec = (who: string) => ({
      ref: { shipmentId, kind: "notify" as const, commandKey: "instructions" },
      scope: { job, submissionId: sub.id, orderId: ORDER, generation },
      prepare: async () => ({ who }),
      dispatch: async (req: { who: string }) => {
        dispatched.push(req.who);
        return { kind: "confirmed" as const, externalId: `msg-${req.who}`, evidence: null };
      },
    });

    const paused = gate(LOCKS_SHIPMENT);
    const first = runEffect(spec("first"));
    await paused.reached; // first holds the shipment lock, its UPDATE not yet run
    const second = runEffect(spec("second")); // its pre-read still sees `undispatched`
    expect(await stillWaiting(second)).toBe(true);
    paused.release();

    expect(await first).toMatchObject({ status: "confirmed", externalId: "msg-first" });
    expect(await second).toMatchObject({ status: "confirmed", externalId: "msg-first" });
    expect(dispatched).toEqual(["first"]);
  });
});
