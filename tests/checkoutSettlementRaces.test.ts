import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { seedOrder, propose as proposeFixture } from "./support/lifecycleFixture";
import { vid } from "./support/verified";
import { transactionsOver, type Statement } from "@/db/transactions";

// F4-1 T9.2, layer "races": one holder per line under TWO real connections
// (PostgreSQL 16, local and throwaway — tests/support/pg16.ts).
//
// 1. The webhook accepting a PAID A races B's proposal (the real entry point,
//    proposeAgreement), each transaction held open while the other runs on a
//    second connection, in both orders. Whichever takes A's row first, the
//    paid A is accepted once and never loses X; B is refused.
// 2. The abandonment job and the webhook both apply the same completed
//    session: one acceptance, one duplicate — one shipment, X held once.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const started: string[] = [];
vi.mock("@/lib/lifecycle/run", () => ({
  startLifecycle: async (_job: string, submissionId: string) => {
    started.push(submissionId);
    return { runId: `run-${submissionId}`, recorded: true };
  },
}));
const alerts: Array<{ dedupeKey: string }> = [];
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async (a: any) => {
    alerts.push(a);
    return true;
  },
  enqueueOpsAlerts: async () => ({ failed: 0 }),
}));
const stripeSessions = new Map<string, any>();
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        retrieve: async (id: string) => stripeSessions.get(id),
        expire: async () => {
          throw new Error("Only Checkout Sessions with a status of open can be expired");
        },
      },
    },
  }),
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
const X = 1001;
/** The first write that takes A's row: an acceptance (submissionScope.ts recordIntent → processing) or a supersede. */
const TAKES_A = (s: Statement) => s.sql.includes("SET state = 'processing'") || s.sql.includes("SET state = 'superseded'");

describe.skipIf(!pg16Available)("one holder per line under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

  beforeAll(async () => {
    env = await startPg16();
    // A one-statement write (`writeDb(..).execute`, e.g. the acceptance) runs
    // as its own transaction on its own connection, as Neon runs it — here
    // through the same gated BEGIN … COMMIT, so a race can hold it open.
    target.db = new Proxy(env.db, {
      get: (db, key) =>
        key === "execute" ? async (statement: any) => ({ rows: (await target.transact([statement]))[0] ?? [] }) : Reflect.get(db, key),
    });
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
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    gates.length = 0;
    started.length = 0;
    alerts.length = 0;
    stripeSessions.clear();
    await env.reset();
    await seedOrder(q, ORDER);
  });

  const holdersOfX = () =>
    q(`SELECT submission_id, submission_state FROM submission_lines
        WHERE productsorder_id = $1 AND submission_state IN ('awaiting_payment', 'processing', 'accepted', 'failed')`, [X]);

  /** A, awaiting payment for X with session cs_A, and the session as Stripe reports it once paid. */
  async function paidProposal() {
    const { attachStripeSession } = await import("@/lib/server/submissionScope");
    const a = await proposeFixture(ORDER, "CORREOS", true);
    const [row] = await q(`SELECT stripe_charge_cents FROM return_submissions WHERE id = $1`, [a.id]);
    await attachStripeSession(a, "cs_A", null);
    const session = {
      id: "cs_A",
      status: "complete",
      amount_total: row.stripe_charge_cents,
      currency: "eur",
      payment_status: "paid",
      payment_intent: "pi_A",
    };
    stripeSessions.set("cs_A", session);
    return { a, session };
  }
  const stillWaiting = (p: Promise<unknown>, ms = 300) =>
    Promise.race([p.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);

  /** B, proposed through the real entry point: A's session is settled on Stripe's evidence first. */
  async function proposeAgreementB() {
    const { proposeAgreement } = await import("@/lib/server/checkoutSettlement");
    const { buildAgreement } = await import("@/lib/agreement");
    return proposeAgreement(vid(ORDER), {
      commandId: crypto.randomUUID(),
      returnMethod: "CORREOS",
      agreement: buildAgreement({
        lines: [{ id: X, action: "DEVOLUCIÓN", quantity: 1, returnedCents: 3000, replacementCents: 0, degraded: false }],
        returnLegCents: 500,
        outboundLegCents: 0,
        feeCents: 500,
        selfBooked: false,
        tender: "refund",
      }),
      lines: [{ productsorderId: X, shopifyLineItemId: "L1", fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/1", newVariantId: null, newVariantTitle: null, reason: "size", notes: null }],
    });
  }
  /** After either order: the paid A is accepted once and still holds X; B was refused and exists nowhere. */
  async function paidAKeepsItsLines(aId: string) {
    expect(await q(`SELECT state FROM return_submissions WHERE id = $1`, [aId])).toEqual([{ state: "processing" }]);
    expect(await holdersOfX()).toEqual([{ submission_id: aId, submission_state: "processing" }]);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 1 }]);
    expect(await q(`SELECT count(*)::int AS n FROM return_shipments`)).toEqual([{ n: 1 }]);
    expect(alerts).toEqual([]);
  }

  it("the webhook's acceptance of A is held open while B proposes: B waits on A's row, then is refused — A keeps X", async () => {
    const { a, session } = await paidProposal();
    const { applyCheckoutPayment } = await import("@/lib/server/checkoutSettlement");
    const { submissionOf } = await import("@/lib/server/submissionScope");
    const sub = await submissionOf(vid(ORDER), a.id);

    const held = gate(TAKES_A);
    const webhook = applyCheckoutPayment(vid(ORDER), sub, session as any);
    await held.reached; // the webhook's transaction has A's row (processing, not committed)
    const b = proposeAgreementB();
    expect(await stillWaiting(b)).toBe(true); // B's connection waits on A's row

    held.release();
    expect(await webhook).toMatchObject({ kind: "accepted" });
    expect(await b).toEqual({ ok: false, reason: "submission-in-progress" });
    await paidAKeepsItsLines(a.id);
  });

  // F5b (round-2 decision): B's locked write supersedes A BEFORE Stripe is
  // asked. B reaching A's row first therefore wins; the webhook waits on A's
  // row, then finds A superseded — never accepted (a human refunds or
  // honours that payment). Before F5b, B settled A on Stripe first and lost.
  it("F5b: B's locked write reaches A's row first: the webhook waits, B stands, A is superseded and its payment is not accepted", async () => {
    const { a, session } = await paidProposal();
    const { applyCheckoutPayment } = await import("@/lib/server/checkoutSettlement");
    const { submissionOf } = await import("@/lib/server/submissionScope");
    const sub = await submissionOf(vid(ORDER), a.id);

    const held = gate(TAKES_A); // B's supersession of A is held open
    const b = proposeAgreementB();
    await held.reached;
    const webhook = applyCheckoutPayment(vid(ORDER), sub, session as any);
    expect(await stillWaiting(webhook)).toBe(true); // the webhook's connection waits on A's row

    held.release();
    const proposed = await b;
    expect(proposed.ok).toBe(true);
    expect(await webhook).toMatchObject({ kind: "superseded" });
    expect(await q(`SELECT state FROM return_submissions WHERE id = $1`, [a.id])).toEqual([{ state: "superseded" }]);
    expect(await holdersOfX()).toEqual([{ submission_id: (proposed as any).submission.id, submission_state: "awaiting_payment" }]);
    expect(await q(`SELECT count(*)::int AS n FROM return_shipments`)).toEqual([{ n: 0 }]);
  });

  it("the abandonment job and the webhook apply one completed session together: one acceptance, one duplicate", async () => {
    const { applyCheckoutPayment, settleStaleProposals } = await import("@/lib/server/checkoutSettlement");
    const { submissionOf } = await import("@/lib/server/submissionScope");
    for (let round = 0; round < 5; round++) {
      await env.reset();
      await seedOrder(q, ORDER);
      const { a, session } = await paidProposal();
      await q(`UPDATE return_submissions SET created_at = now() - interval '26 hours' WHERE id = $1`, [a.id]);
      const sub = await submissionOf(vid(ORDER), a.id);

      const [job, webhook] = await Promise.all([
        settleStaleProposals((id) => vid(id), { deadline: Date.now() + 30_000 }),
        applyCheckoutPayment(vid(ORDER), sub, session as any),
      ]);
      // The job applied Stripe's `complete` through the same acceptance path;
      // the webhook either accepted first or found the job's acceptance.
      expect(job).toMatchObject({ released: [], paid: [a.id], unsettled: [], failed: [] });
      expect(["accepted", "duplicate"]).toContain(webhook.kind);
      // One acceptance only: one intent (one shipment), A processing, X held once.
      expect(await q(`SELECT state FROM return_submissions WHERE id = $1`, [a.id])).toEqual([{ state: "processing" }]);
      expect(await q(`SELECT count(*)::int AS n FROM return_shipments`)).toEqual([{ n: 1 }]);
      expect(await holdersOfX()).toEqual([{ submission_id: a.id, submission_state: "processing" }]);
      expect(alerts).toEqual([]);
    }
  });
});
