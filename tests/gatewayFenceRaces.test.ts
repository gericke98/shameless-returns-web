import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { AMPHORA_ORDER, changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";
import { sys, vid } from "./support/verified";
import { transactionsOver, type Statement } from "@/db/transactions";

// cm-plan G2-2 + REV 2 R2-5 on a real PostgreSQL 16, each writer on its own
// pooled connection, a transaction held open at a named statement while the
// other side runs:
//   - a fence and a POST racing for one key, in both orders: exactly one wins,
//     and both answers agree (the claim's primary key serialises them; the
//     claim's separate assertion sees the committed fence);
//   - two POSTs with the SAME key racing: one decision, one agreement-version
//     increment, one wake, one effect set (commit.ts commitPending's wake guard).

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
  startLifecycle: async () => ({ runId: "run", recorded: true }),
  wakeLifecycleForChange: async () => null,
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

const ORDER = "700";
const KEY = "dddddddd-0000-4000-8000-000000000001";
const ATTEMPT = "eeeeeeee-0000-4000-8000-000000000001";
const TICKET = `order ${AMPHORA_ORDER(ORDER)} API`;
const STAMP = "2026-12-04T10:15:00.123Z";
/** The claim: the deciding transaction's first statement. */
const CLAIM = (s: Statement) => s.sql.startsWith("INSERT INTO command_keys (kind, id) VALUES");
/** The fence's one statement. */
const FENCE = (s: Statement) => s.sql.includes("INSERT INTO command_keys (kind, id, fenced_at, fenced_by)");
const pause = () => new Promise((r) => setTimeout(r, 250));

describe.skipIf(!pg16Available)("key fence races under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
    process.env.AMPHORA_API_KEY = "amphora-key";
    process.env.AMPHORA_TENANT_ID = "Shameless";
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
    target.db = env.db;
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    gates.length = 0;
    await env.reset();
  });

  const request = async (submissionId: string) => {
    const { requestMethodChange } = await import("@/lib/methodChange/request");
    return requestMethodChange(
      vid,
      {
        changeId: KEY,
        submissionId,
        requestedBy: `gateway:${KEY}`,
        request: {
          method: "AMPHORA",
          pickupDate: weekdayIn(6),
          reason: "cannot reach a drop-off",
          expectedState: { method: "SELF", state: "accepted" },
          expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0 },
        },
      },
      { readAmphora: async () => [pendingRecord(ORDER)], after: async () => {} }
    ) as Promise<any>;
  };
  const fence = async (kind: "method-change" | "collection-confirmation", id: string) => {
    const { fenceKey } = await import("@/lib/gateway/fence");
    return fenceKey(sys, kind, id, "shameless-agent");
  };
  const confirm = async (requestId: string) => {
    const { confirmCollection } = await import("@/lib/collection/confirm");
    return confirmCollection(
      vid,
      { confirmationId: ATTEMPT, requestId, request: { date: weekdayIn(7), ticketId: TICKET, messageStamp: STAMP, by: "shameless-agent" } },
      {
        readTickets: async () => [
          { gap: TICKET, entity_id: AMPHORA_ORDER(ORDER), scope: "order", is_closed: false, messages: [{ date: STAMP, side: "amphora", user: "ops", message: "ok" }] } as any,
        ],
        start: async () => undefined,
      }
    );
  };
  /** A committed change whose ask was sent: its request waits for a date. */
  const asked = async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect((await request(submissionId)).change.state).toBe("committed");
    await q(`UPDATE method_changes SET state = 'approved' WHERE id = $1`, [KEY]);
    await q(`UPDATE method_changes SET state = 'ticket_sent', ticket_id = $2 WHERE id = $1`, [KEY, TICKET]);
    await q(`UPDATE return_submissions SET holder = NULL, holder_since = NULL, holder_method_change = NULL WHERE id = $1`, [submissionId]);
    const [req] = await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [KEY]);
    await q(
      `UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now(), request = '{}'::jsonb, outcome_at = now()
        WHERE collection_request_id = $1 AND kind = 'amphora_pickup'`,
      [req.id]
    );
    await q(`UPDATE collection_requests SET state = 'asked', ticket_id = $2, asked_at = now() WHERE id = $1`, [req.id, TICKET]);
    return String(req.id);
  };
  const changeFootprint = async () => ({
    changes: (await q(`SELECT count(*)::int AS n FROM method_changes`))[0].n,
    payments: (await q(`SELECT count(*)::int AS n FROM submission_payments WHERE method_change_id IS NOT NULL`))[0].n,
    effects: (await q(`SELECT count(*)::int AS n FROM shipment_effects`))[0].n,
    requests: (await q(`SELECT count(*)::int AS n FROM collection_requests`))[0].n,
    wakes: (await q(`SELECT count(*)::int AS n FROM lifecycle_wakes`))[0].n,
    seq: (await q(`SELECT admission_seq FROM return_submissions`)).map((r: any) => r.admission_seq),
  });

  it("method change — the POST holds its claim, the fence arrives: the fence waits, then answers the committed command the POST answered", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const held = gate(CLAIM);
    const post = request(submissionId);
    await held.reached; // the claim inserted, uncommitted
    let fenceDone = false;
    const fenced = fence("method-change", KEY).then((r) => ((fenceDone = true), r));
    await pause();
    expect(fenceDone).toBe(false); // waiting on the claim's primary key
    held.release();
    const [p, f] = await Promise.all([post, fenced]);
    expect(p).toMatchObject({ kind: "answered", change: { id: KEY, state: "committed" } });
    expect(f).toMatchObject({ kind: "answered", answer: { fenced: false, command: { commandId: KEY, state: p.change.state, submissionId } } });
    expect(await q(`SELECT kind, fenced_at IS NOT NULL AS fenced FROM command_keys`)).toEqual([{ kind: "method-change", fenced: false }]);
  });

  it("method change — the fence holds its row, the POST arrives (past its pre-check): the claim waits, then refuses `fenced`; nothing decided", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const before = await changeFootprint();
    const held = gate(FENCE);
    const fenced = fence("method-change", KEY);
    await held.reached; // the fence inserted, uncommitted: the POST's pre-check cannot see it
    let postDone = false;
    const post = request(submissionId).then((r) => ((postDone = true), r));
    await pause();
    expect(postDone).toBe(false); // its claim is waiting on the fence's primary key
    held.release();
    const [f, p] = await Promise.all([fenced, post]);
    expect(f).toMatchObject({ kind: "answered", answer: { fenced: true, fencedAt: expect.any(String) } });
    expect(p).toEqual({ kind: "fenced", changeId: KEY });
    expect(await changeFootprint()).toEqual(before);
    expect(before.changes + before.payments + before.requests + before.wakes).toBe(0);
  });

  it("confirm — the POST holds its claim, the fence arrives: the fence waits, then answers the attempt the POST decided", async () => {
    const requestId = await asked();
    const held = gate(CLAIM);
    const post = confirm(requestId);
    await held.reached;
    let fenceDone = false;
    const fenced = fence("collection-confirmation", ATTEMPT).then((r) => ((fenceDone = true), r));
    await pause();
    expect(fenceDone).toBe(false);
    held.release();
    const [p, f] = await Promise.all([post, fenced]);
    expect(p).toMatchObject({ kind: "answered", confirmationId: ATTEMPT, state: "confirmed" });
    expect(f).toMatchObject({ kind: "answered", answer: { fenced: false, attempt: { confirmationId: ATTEMPT, requestId, outcome: "confirmed" } } });
  });

  it("confirm — the fence holds its row, the POST arrives: the claim waits, then refuses `fenced`; no attempt, observation or confirmation", async () => {
    const requestId = await asked();
    const held = gate(FENCE);
    const fenced = fence("collection-confirmation", ATTEMPT);
    await held.reached;
    let postDone = false;
    const post = confirm(requestId).then((r) => ((postDone = true), r));
    await pause();
    expect(postDone).toBe(false);
    held.release();
    const [f, p] = await Promise.all([fenced, post]);
    expect(f).toMatchObject({ kind: "answered", answer: { fenced: true } });
    expect(p).toEqual({ kind: "fenced", confirmationId: ATTEMPT });
    expect(await q(`SELECT count(*)::int AS n FROM collection_confirmations`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM collection_observations`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT state, confirmation_id FROM collection_requests WHERE id = $1`, [requestId])).toEqual([{ state: "asked", confirmation_id: null }]);
  });

  it("R2-5: two POSTs with the SAME key race — one command, one agreement-version increment, one wake, one effect set; both answer it", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const before = await changeFootprint();
    const held = gate(CLAIM);
    const first = request(submissionId);
    await held.reached; // the first holds its claim; the second reads, then waits on it
    let secondDone = false;
    const second = request(submissionId).then((r) => ((secondDone = true), r));
    await pause();
    expect(secondDone).toBe(false);
    held.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toMatchObject({ kind: "answered", change: { id: KEY, state: "committed" } });
    expect(b).toMatchObject({ kind: "answered", change: { id: KEY, state: "committed" } });
    const after = await changeFootprint();
    expect(after.changes).toBe(1);
    expect(after.seq).toEqual(before.seq.map((s: number) => s + 1));
    expect(after.wakes).toBe(1);
    expect(after.requests).toBe(1);
    expect(await q(`SELECT kind, count(*)::int AS n FROM shipment_effects WHERE method_change_id = $1 GROUP BY kind ORDER BY kind`, [KEY])).toEqual([
      { kind: "amphora_approve", n: 1 },
      { kind: "notify", n: 1 },
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects e JOIN collection_requests c ON c.id = e.collection_request_id WHERE c.method_change_id = $1`, [KEY])).toEqual([
      { n: 2 }, // the ask and the parcel's one booked notice
    ]);
  });
});
