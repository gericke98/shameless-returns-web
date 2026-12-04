import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { bindPaidSubmission, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { sys, vsub } from "./support/verified";
import { transactionsOver, type Statement } from "@/db/transactions";

// cm-plan Q2 under two real connections (PostgreSQL 16): reissue and the
// customer's cancel claim serialise on the parcel's locks, and whichever
// commits first decides — never both on the same parcel.
//   the claim first  → reissue's own transaction sees the cancellation's hold
//                      under the locks and refuses `held`;
//   reissue first    → the claim freezes the NEW parcel (the shipment's
//                      registration after the reissue committed): the command
//                      names the parcel its member travels in.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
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
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({
      get default() {
        return target.db;
      },
      transact: (s: any) => target.transact(s),
      readQuery: (s: any) => target.readQuery(s),
    }))()
  )
);

const TAKES_HOLD = (s: Statement) => s.sql.includes("SET holder = 'cancellation'");
const SUPERSEDES = (s: Statement) => s.sql.includes("SET state = 'superseded', superseded_by");

describe.skipIf(!pg16Available)("Q2: reissue and the customer's cancel claim under two connections (PostgreSQL 16)", () => {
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

  async function paid() {
    const s = await seedSubmission(env.pool as any, { lines: [line(1)], parcel: { received: "none" } });
    await bindPaidSubmission(env.pool as any, s.id, 500, "pi_1");
    return s;
  }
  const reissueInput = (registrationId: string) => ({ registrationId, labelId: null, locator: "NEW-PARCEL", carrier: "UPS", by: "santi", evidence: "x" });
  const stillWaiting = (p: Promise<unknown>, ms = 300) =>
    Promise.race([p.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);

  it("the claim first: reissue waits on the locks, then refuses held — the parcel stays live, the command names it", async () => {
    const sub = await paid();
    const { claimForCancellationWithPayments } = await import("@/lib/server/submissionScope");
    const ops = await import("@/lib/parcels/ops");

    const held = gate(TAKES_HOLD);
    const claim = claimForCancellationWithPayments(vsub("100", sub.id));
    await held.reached; // the hold is taken, not committed
    const reissue = ops.reissue(sys, reissueInput(sub.registrationId!), { write: true });
    expect(await stillWaiting(reissue)).toBe(true);
    held.release();

    const claimed = await claim;
    expect(claimed.outcome).toBe("claimed");
    expect(await reissue).toMatch(/^refused: held/);
    expect(await q(`SELECT id, state FROM parcel_registrations ORDER BY created_at`)).toEqual([{ id: sub.registrationId, state: "live" }]);
    expect(await q(`SELECT registration_id FROM registration_commands WHERE id = $1`, [claimed.commandId])).toEqual([
      { registration_id: sub.registrationId },
    ]);
  });

  it("reissue first: the claim waits, then freezes the NEW parcel — the command names the parcel its member travels in", async () => {
    const sub = await paid();
    const { claimForCancellationWithPayments } = await import("@/lib/server/submissionScope");
    const ops = await import("@/lib/parcels/ops");

    const held = gate(SUPERSEDES);
    const reissue = ops.reissue(sys, reissueInput(sub.registrationId!), { write: true });
    await held.reached; // the old parcel is superseded, not committed
    const claim = claimForCancellationWithPayments(vsub("100", sub.id));
    expect(await stillWaiting(claim)).toBe(true);
    held.release();

    expect(await reissue).toMatch(/^superseded/);
    const claimed = await claim;
    expect(claimed.outcome).toBe("claimed");
    const [cmd] = await q(`SELECT registration_id FROM registration_commands WHERE id = $1`, [claimed.commandId]);
    const [sh] = await q(`SELECT registration_id FROM return_shipments WHERE submission_id = $1`, [sub.id]);
    expect(cmd.registration_id).toBe(sh.registration_id);
    expect(cmd.registration_id).not.toBe(sub.registrationId);
  });
});
