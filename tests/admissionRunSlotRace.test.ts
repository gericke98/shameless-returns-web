import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { pg16Available, startPg16 } from "./support/pg16";
import { planFor, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { transactionsOver, type RunTransaction } from "@/db/transactions";

// R1-A2 (whole-branch review A2, required proof P0 #2): two PostgreSQL
// connections, an admission whose answer is lost BEFORE its commit is
// visible, a cap of one — exactly one admission ever commits.
//
// Admission A's transaction runs on its own connection and is PAUSED before
// COMMIT; its caller is told the connection failed. The read-back cannot see
// A (READ COMMITTED), so the outcome is unknown — never "not committed" — and
// A's slot stays spent. A second admission B of the same run that tries to
// spend a slot anyway is refused by the database itself: the same slot waits
// on A's in-flight unique entry and fails when A commits; the next slot is
// past the cap.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let env: Awaited<ReturnType<typeof startPg16>>;
const route = vi.hoisted(() => ({ transact: null as null | ((s: any[]) => Promise<any[][]>) }));
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => (route.transact ? route.transact(s) : env.transact(s)),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

const q = async (sql: string, params: any[] = []) => (await env.pool.query(sql, params)).rows;

/**
 * A transaction the server has run but not yet committed, whose caller lost
 * the answer: every statement executes on its own connection, then the
 * caller gets a connection error while COMMIT is still to come.
 */
function lostAnswerBeforeCommit() {
  let finish: (() => Promise<void>) | null = null;
  const run: RunTransaction = async (statements) => {
    const client = await env.pool.connect();
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    for (const s of statements) await client.query(s.sql, s.params as any[]);
    finish = async () => {
      await client.query("COMMIT");
      client.release();
    };
    throw new Error("connection terminated unexpectedly");
  };
  return { transact: transactionsOver(run).transact, commit: () => finish!() };
}

describe.skipIf(!pg16Available)("R1-A2 — run capacity under a lost, in-flight commit (PostgreSQL 16)", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
    route.transact = null;
  });

  async function prepared(orderId: string, po: number) {
    const seeded = await seedSubmission(env.pool as any, { orderId, lines: [line(po)] });
    const plan = planFor(seeded);
    return {
      kind: "ready" as const,
      submissionId: seeded.id,
      orderId,
      seenSeq: 0,
      rows: [po],
      admitted: [po],
      reservedOnly: [],
      ops: plan.ops,
      reverseFulfillment: plan.reverseFulfillment,
    };
  }

  it("cap 1: A's answer is lost before its commit is visible — unknown, slot spent; B can take no slot; exactly one admission commits", async () => {
    const { commitAdmission } = await import("@/lib/settlement/admission");
    const runId = randomUUID();
    const a = await prepared("100", 1);
    const b = await prepared("100", 2);

    const paused = lostAnswerBeforeCommit();
    route.transact = paused.transact;
    const outcomeA = await commitAdmission(sys, a as any, { admissionId: randomUUID(), runId, slot: { index: 1, cap: 1 } });
    route.transact = null;
    // The record is invisible while A is in flight: unknown, never "not committed".
    expect(outcomeA).toMatchObject({ kind: "commit-unknown", submissionId: a.submissionId });

    // B on the SAME slot: Postgres makes it wait for A's in-flight unique entry …
    const bSameSlot = commitAdmission(sys, b as any, { admissionId: randomUUID(), runId, slot: { index: 1, cap: 1 } });
    await new Promise((r) => setTimeout(r, 300));
    // … and A then commits (its answer was lost, not its transaction).
    await paused.commit();
    expect(await bSameSlot).toMatchObject({ kind: "refused", refusal: { kind: "cap-reached" } });

    // B on the next slot: past the cap — refused by the guard, and by the table's CHECK beneath it.
    expect(await commitAdmission(sys, b as any, { admissionId: randomUUID(), runId, slot: { index: 2, cap: 1 } })).toMatchObject({
      kind: "refused",
      refusal: { kind: "cap-reached" },
    });
    await expect(
      q(`INSERT INTO settlement_admissions (id, run_id, submission_id, admission_seq, members, operation_ids, run_slot, run_cap)
         VALUES (gen_random_uuid(), $1, $2, 1, '{2}', '{}', 2, 1)`, [runId, b.submissionId])
    ).rejects.toThrow(/settlement_admissions_run_slot_check/);

    expect(await q(`SELECT submission_id, run_slot FROM settlement_admissions WHERE run_id = $1`, [runId])).toEqual([
      { submission_id: a.submissionId, run_slot: 1 },
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations WHERE submission_id = $1`, [b.submissionId])).toEqual([{ n: 0 }]);
  });

  it("B racing A for the same slot while A is in flight and A ROLLS BACK: B takes the slot — capacity is released only by the database's own answer", async () => {
    const { commitAdmission } = await import("@/lib/settlement/admission");
    const runId = randomUUID();
    const a = await prepared("100", 1);
    const b = await prepared("100", 2);

    let rollback: (() => Promise<void>) | null = null;
    route.transact = transactionsOver(async (statements) => {
      const client = await env.pool.connect();
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      for (const s of statements) await client.query(s.sql, s.params as any[]);
      rollback = async () => {
        await client.query("ROLLBACK");
        client.release();
      };
      throw new Error("connection terminated unexpectedly");
    }).transact;
    expect(await commitAdmission(sys, a as any, { admissionId: randomUUID(), runId, slot: { index: 1, cap: 1 } })).toMatchObject({
      kind: "commit-unknown",
    });
    route.transact = null;

    const bSameSlot = commitAdmission(sys, b as any, { admissionId: randomUUID(), runId, slot: { index: 1, cap: 1 } });
    await new Promise((r) => setTimeout(r, 300));
    await rollback!();
    expect(await bSameSlot).toMatchObject({ kind: "admitted", runAdmissions: 1 });
    expect(await q(`SELECT submission_id FROM settlement_admissions WHERE run_id = $1`, [runId])).toEqual([{ submission_id: b.submissionId }]);
  });
});
