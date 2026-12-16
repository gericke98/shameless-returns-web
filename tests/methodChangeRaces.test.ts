import { admissionIdentity } from "./support/settlementSeed";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";
import { vid, vsub } from "./support/verified";
import { transactionsOver, type Statement } from "@/db/transactions";

// Change-method B2 section 11 (C8, REV2 C8, R3-6, R3-7): the change's races
// on a real PostgreSQL 16, each writer on its own pooled connection, a
// transaction held open at a named statement while the other side runs.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
  startLifecycle: async () => ({ runId: "run", recorded: true }),
  wakeLifecycleForChange: async () => null,
}));
const stripe = vi.hoisted(() => ({ sessions: new Map<string, any>() }));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        create: async (args: any, options?: { idempotencyKey?: string }) => {
          const id = `cs_${options?.idempotencyKey}`;
          const s = stripe.sessions.get(id) ?? { id, url: `https://pay/${id}`, expires_at: args.expires_at, status: "open", amount_total: args.line_items[0].price_data.unit_amount, currency: "eur", payment_status: "unpaid", metadata: args.metadata };
          stripe.sessions.set(id, s);
          return s;
        },
        retrieve: async (id: string) => stripe.sessions.get(id),
      },
    },
  }),
}));
const amphora = vi.hoisted(() => ({ release: null as null | (() => void), entered: null as null | (() => void) }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  getAmphoraReturnsByIds: async () => [pendingRecord("700")],
  approveAmphoraReturn: async () => ({ ...pendingRecord("700"), internal_status: "APROVED" }),
  getAmphoraTickets: async () => (amphora.release ? [] : [{ gap: "order SHP 700 API", entity_id: "SHP 700", scope: "order", is_closed: false }]),
  createAmphoraTicket: async () => {
    // The sender, paused AFTER its claim committed, inside the provider call.
    await new Promise<void>((r) => {
      amphora.entered?.();
      const go = amphora.release!;
      amphora.release = () => (go?.(), r());
    });
    amphora.release = null;
    return { ticket_id: "order SHP 700 API", order_id: "SHP 700" };
  },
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
const C1 = "dddddddd-0000-4000-8000-000000000001";
const C2 = "dddddddd-0000-4000-8000-000000000002";
/** The first lock of the R3-5 prefix: the submission row. */
const LOCKS_SUBMISSION = (s: Statement) => /FROM return_submissions s\s+WHERE s\.id = [^]* FOR UPDATE/.test(s.sql) && !s.sql.includes("UPDATE return_submissions");

describe.skipIf(!pg16Available)("method change races under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
    process.env.AMPHORA_API_KEY = "amphora-key";
    process.env.AMPHORA_TENANT_ID = "Shameless";
    process.env.POSTMARK_SERVER_TOKEN = "pm-token";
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
    stripe.sessions.clear();
    amphora.release = null;
    await env.reset();
  });

  const request = async (changeId: string, submissionId: string, settlement: "deduct" | "pay-link") => {
    const { requestMethodChange } = await import("@/lib/methodChange/request");
    return requestMethodChange(
      vid,
      {
        changeId,
        submissionId,
        requestedBy: "gateway:a1",
        request: {
          method: "AMPHORA",
          pickupDate: weekdayIn(6),
          reason: "cannot reach a drop-off",
          expectedState: { method: "SELF", state: "accepted" },
          expected:
            settlement === "deduct"
              ? { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement, amountCents: 0 }
              : { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement, amountCents: 500 },
        },
      },
      // A pay link is attached by the production after-commit step (Stripe faked above).
      settlement === "pay-link" ? { readAmphora: async () => [pendingRecord(ORDER)] } : { readAmphora: async () => [pendingRecord(ORDER)], after: async () => {} }
    ) as Promise<any>;
  };

  it("two concurrent requests for one return: exactly one is live, the other refused and persisted", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const first = gate(LOCKS_SUBMISSION);
    const a = request(C1, submissionId, "deduct");
    await first.reached; // A holds the submission; B reads, then waits on the lock
    const b = request(C2, submissionId, "deduct");
    await new Promise((r) => setTimeout(r, 200));
    first.release();
    const [ra, rb] = await Promise.all([a, b]);
    const states = [ra.change.state, rb.change.state].sort();
    expect(states).toEqual(["committed", "refused"]);
    expect(await q(`SELECT state, refusal FROM method_changes ORDER BY state`)).toEqual([
      { state: "committed", refusal: null },
      { state: "refused", refusal: expect.stringMatching(/change-in-progress|held|state-changed|not-self|price-changed/) },
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM lifecycle_wakes`)).toEqual([{ n: 1 }]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE kind = 'amphora_approve' AND method_change_id IS NOT NULL`)).toEqual([{ n: 1 }]);
  });

  it("webhook and reconcile apply the same paid session concurrently: one application, one commit (R3-6)", async () => {
    const { submissionId } = await changeableSelf(q, ORDER, { paid: true });
    const out = await request(C1, submissionId, "pay-link");
    expect(out.change.state).toBe("awaiting_payment");
    const session = { ...stripe.sessions.get(`cs_method-change:${C1}`), status: "complete", payment_status: "paid", payment_intent: "pi_topup" };
    const { applyMethodChangePayment } = await import("@/lib/methodChange/payment");
    const held = gate(LOCKS_SUBMISSION);
    const webhook = applyMethodChangePayment(vid(ORDER), C1, session);
    await held.reached;
    const reconcile = applyMethodChangePayment(vid(ORDER), C1, session);
    await new Promise((r) => setTimeout(r, 200));
    held.release();
    const results = (await Promise.all([webhook, reconcile])).map((r: any) => r.kind).sort();
    expect(results).toEqual(["applied", "duplicate"]);
    expect(await q(`SELECT count(*)::int AS n FROM submission_payments WHERE role = 'method_change'`)).toEqual([{ n: 1 }]);
    expect(await q(`SELECT count(*)::int AS n FROM order_payments WHERE stripe_payment_intent = 'pi_topup'`)).toEqual([{ n: 1 }]);
    expect(await q(`SELECT state FROM method_changes`)).toEqual([{ state: "committed" }]);
    expect(await q(`SELECT count(*)::int AS n FROM payment_refunds`)).toEqual([{ n: 0 }]);
  });

  it("the pickup's sender paused after its claim: reissue, the customer's cancel and the registration cancel all refuse `held`; its outcome releases the hold", async () => {
    const { submissionId, registrationId } = await changeableSelf(q, ORDER);
    expect((await request(C1, submissionId, "deduct")).change.state).toBe("committed");
    const { dispatchEffect } = await import("@/lib/lifecycle/dispatch");
    const { systemTarget } = await import("@/lib/server/identity");
    const job = systemTarget(ORDER, "test");
    // cm-plan N1: the change's ask is its collection request's (the parcel's effect).
    const id = async (kind: string) =>
      String(
        (
          await q(
            `SELECT e.id FROM shipment_effects e LEFT JOIN collection_requests c ON c.id = e.collection_request_id
              WHERE (e.method_change_id = $1 OR c.method_change_id = $1) AND e.kind = $2`,
            [C1, kind]
          )
        )[0].id
      );
    expect(((await dispatchEffect(job, { effectId: await id("amphora_approve"), orderId: ORDER })) as any).status).toBe("confirmed");

    let release!: () => void;
    const entered = new Promise<void>((r) => (amphora.entered = r));
    amphora.release = () => undefined;
    const sender = dispatchEffect(job, { effectId: await id("amphora_pickup"), orderId: ORDER });
    await entered; // claimed (dispatched, committed) and inside Amphora
    release = amphora.release!;
    expect((await q(`SELECT state FROM shipment_effects WHERE kind = 'amphora_pickup'`))[0].state).toBe("dispatched");

    const ops = await import("@/lib/parcels/ops");
    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    const sys = systemTarget("test");
    const never = async () => {
      throw new Error("no provider while held");
    };
    const [reissue, cancel, registration] = await Promise.all([
      ops.reissue(sys, { registrationId, labelId: null, locator: null, carrier: null, by: "santi", evidence: "x" }, { write: true }),
      claimForCancellation(vsub(ORDER, submissionId)),
      ops.cancelRegistration(sys, { registrationId, by: "santi" }, { amphoraCancel: never, shopifyCancel: never, refundSender: never, finish: never } as any, { write: true }),
    ]);
    expect(reissue).toMatch(/^refused: held/);
    expect(cancel).toBe("held");
    expect(registration).toMatch(/held — a cancellation, a method change, a settlement hold or the collection ask holds a member/);
    expect(await q(`SELECT holder, holder_method_change FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([
      { holder: "method_change", holder_method_change: C1 },
    ]);

    release();
    expect(((await sender) as any).status).toBe("confirmed");
    expect(await q(`SELECT state, ticket_id FROM method_changes WHERE id = $1`, [C1])).toEqual([{ state: "ticket_sent", ticket_id: "order SHP 700 API" }]);
    expect(await q(`SELECT holder FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ holder: null }]);
    expect(await claimForCancellation(vsub(ORDER, submissionId))).not.toBe("held");
  });

  it("a settlement worker paused after loading the old money: the change's commit advances admission_seq, so the worker's CAS writes nothing; a fresh run is refused `held`", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const { loadSubmission, insertAdmission } = await import("@/lib/settlement/ledger");
    const { admit } = await import("@/lib/settlement/admission");
    const { systemTarget } = await import("@/lib/server/identity");
    const stale = (await loadSubmission(submissionId))!;
    const rows = stale.lines.map((l: any) => Number(l.productsorderId));

    // The change commits while the worker is paused between its load and its CAS.
    expect((await request(C1, submissionId, "deduct")).change.state).toBe("committed");
    expect((await q(`SELECT admission_seq FROM return_submissions WHERE id = $1`, [submissionId]))[0].admission_seq).toBe(stale.submission.admissionSeq + 1);

    const resumed = await insertAdmission(systemTarget("test"), { ...admissionIdentity(), submissionId, seenSeq: stale.submission.admissionSeq, rows, ops: [], reverseFulfillment: [] });
    expect(resumed.admitted).toBe(false);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT holder FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([{ holder: "method_change" }]);
    expect(await admit(systemTarget("test"), submissionId, rows)).toMatchObject({ ok: false, refusal: { kind: "method-change" }, held: "method-change" });
  });

  // cm-plan N1 R2-2: the parcel's UNIQUE is the one-ask guard — it holds even
  // between two planners that took no shared lock at all.
  const PLANS = (s: Statement) => s.sql.includes("INSERT INTO collection_requests");
  const collectibleParcel = async (registrationId: string) =>
    q(`UPDATE parcel_registrations SET status = 'APROVED', amphora_order_id = 'SHP 700' WHERE id = $1`, [registrationId]);
  const planned = async () => ({
    requests: await q(`SELECT owner FROM collection_requests`),
    asks: (await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE kind = 'amphora_pickup'`))[0].n,
    notices: (await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE command_key = 'milestone:collection'`))[0].n,
  });

  it("a normal ask's sender paused after its claim while admission runs: the admission CAS (under the locks) refuses `collection-ask` and writes nothing; the ask's outcome lets it through", async () => {
    const { submissionId, registrationId } = await changeableSelf(q, ORDER);
    await collectibleParcel(registrationId);
    const { sql } = await import("drizzle-orm");
    const { planCollectionStatement } = await import("@/lib/collection/plan");
    const [[plannedRow]] = await target.transact([planCollectionStatement({ owner: "normal", registration: sql`${registrationId}::uuid`, orderId: ORDER })]);
    const { loadSubmission, insertAdmission } = await import("@/lib/settlement/ledger");
    const { dispatchEffect } = await import("@/lib/lifecycle/dispatch");
    const { systemTarget } = await import("@/lib/server/identity");
    // The worker read the submission (and passed admission's early read) BEFORE the claim.
    const before = (await loadSubmission(submissionId))!;
    expect(before.submission.holder).toBeNull();

    const entered = new Promise<void>((r) => (amphora.entered = r));
    amphora.release = () => undefined;
    const sender = dispatchEffect(systemTarget(ORDER, "test"), { effectId: String(plannedRow.ask_id), orderId: ORDER });
    await entered; // claimed (dispatched, committed) and inside Amphora
    const release = amphora.release!;

    const rows = before.lines.map((l: any) => Number(l.productsorderId));
    const cas = await insertAdmission(systemTarget("test"), { ...admissionIdentity(), submissionId, seenSeq: before.submission.admissionSeq, rows, ops: [], reverseFulfillment: [] });
    expect(cas).toMatchObject({ admitted: false, guard: { kind: "collection-ask" } });
    expect(await q(`SELECT holder, admission_seq FROM return_submissions WHERE id = $1`, [submissionId])).toEqual([
      { holder: null, admission_seq: before.submission.admissionSeq },
    ]);

    release();
    expect(((await sender) as any).status).toBe("confirmed");
    expect(await q(`SELECT state FROM collection_requests`)).toEqual([{ state: "asked" }]);
    // Control: the same CAS, after the ask's recorded outcome, is no longer
    // held by the ask — the next predicate decides (the goods are not
    // received here; the guard names the predicate that refused, B3).
    const after = await insertAdmission(systemTarget("test"), { ...admissionIdentity(), submissionId, seenSeq: before.submission.admissionSeq, rows, ops: [], reverseFulfillment: [] });
    expect(after).toMatchObject({ admitted: false, guard: { kind: "receipt" } });
  });

  it("concurrent planners: two normal planners of one parcel — one request, one ask, one notice; the loser plans nothing and does not fail", async () => {
    const { registrationId } = await changeableSelf(q, ORDER);
    await collectibleParcel(registrationId);
    const { sql } = await import("drizzle-orm");
    const { planCollectionStatement } = await import("@/lib/collection/plan");
    const plan = () => planCollectionStatement({ owner: "normal", registration: sql`${registrationId}::uuid`, orderId: ORDER });
    const held = gate(PLANS);
    const first = target.transact([plan()]);
    await held.reached;
    let secondDone = false;
    const second = target.transact([plan()]).then((r: any) => ((secondDone = true), r));
    await new Promise((r) => setTimeout(r, 200));
    expect(secondDone).toBe(false); // waiting on the first's uncommitted request row
    held.release();
    const [[a], [b]] = await Promise.all([first, second]);
    const outs = [a[0], b[0]];
    expect(outs.filter((o: any) => o.request_id !== null)).toHaveLength(1);
    expect(outs.find((o: any) => o.request_id === null)).toEqual({ request_id: null, ask_id: null, notice_id: null });
    expect(await planned()).toEqual({ requests: [{ owner: "normal" }], asks: 1, notices: 1 });
  });

  it("concurrent planners: a change's commit holding its new request vs a normal planner — the change's request is the one", async () => {
    const { submissionId, registrationId } = await changeableSelf(q, ORDER);
    const { sql } = await import("drizzle-orm");
    const { planCollectionStatement } = await import("@/lib/collection/plan");
    await collectibleParcel(registrationId); // a parcel the normal planner would plan for
    const held = gate(PLANS);
    const change = request(C1, submissionId, "deduct");
    await held.reached;
    let normalDone = false;
    const normal = target
      .transact([planCollectionStatement({ owner: "normal", registration: sql`${registrationId}::uuid`, orderId: ORDER })])
      .then((r: any) => ((normalDone = true), r));
    await new Promise((r) => setTimeout(r, 200));
    expect(normalDone).toBe(false);
    held.release();
    expect((await change).change.state).toBe("committed");
    expect((await normal)[0][0]).toEqual({ request_id: null, ask_id: null, notice_id: null });
    expect(await planned()).toEqual({ requests: [{ owner: "method_change" }], asks: 1, notices: 1 });
  });
});
