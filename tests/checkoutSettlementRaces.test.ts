import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { seedOrder, propose as proposeFixture } from "./support/lifecycleFixture";
import { vid } from "./support/verified";
import { transactionsOver, type Statement } from "@/db/transactions";

// F4-1 T9.2, layer "races": one holder per line under TWO real connections
// (PostgreSQL 16, local and throwaway — tests/support/pg16.ts).
//
// 1. The webhook accepting A races B's proposal superseding A (the database
//    half: supersede by (id, session), then insert B with X). Whichever takes
//    A's row first wins; X is never held twice and a paid A never loses X.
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
const SUPERSEDES = (s: Statement) => /SET state = 'superseded'/.test(s.sql);

describe.skipIf(!pg16Available)("one holder per line under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

  beforeAll(async () => {
    env = await startPg16();
    target.db = env.db;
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
    await attachStripeSession(a, "cs_A");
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
  /** B's database half: supersede A by its id and session, then insert B with X. */
  async function proposeB(aId: string) {
    const { proposeSubmission } = await import("@/lib/server/submissionScope");
    const { buildAgreement } = await import("@/lib/agreement");
    return proposeSubmission(vid(ORDER), {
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
      supersede: { id: aId, stripeSessionId: "cs_A" },
    });
  }
  const stillWaiting = (p: Promise<unknown>, ms = 300) =>
    Promise.race([p.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);

  it("B supersedes A first: the webhook waits on A's row, then finds it superseded — X held once, by B", async () => {
    const { a, session } = await paidProposal();
    const { applyCheckoutPayment } = await import("@/lib/server/checkoutSettlement");
    const { submissionOf } = await import("@/lib/server/submissionScope");
    const sub = await submissionOf(vid(ORDER), a.id);

    const paused = gate(SUPERSEDES);
    const b = proposeB(a.id);
    await paused.reached; // B's transaction holds A's row (superseded, not committed)
    const webhook = applyCheckoutPayment(vid(ORDER), sub, session as any);
    expect(await stillWaiting(webhook)).toBe(true);

    paused.release();
    const proposed = await b;
    expect(proposed.ok).toBe(true);
    expect(await webhook).toEqual({ kind: "superseded", state: "superseded" });
    expect(alerts.map((x) => x.dedupeKey)).toEqual(["paid-unconfirmed:cs_A"]);
    expect(await holdersOfX()).toEqual([{ submission_id: (proposed as any).submission.id, submission_state: "awaiting_payment" }]);
    expect(started).toEqual([]);
  });

  it("the webhook accepts A first: B's supersede finds A no longer awaiting, and B conflicts — X held once, by A", async () => {
    const { a, session } = await paidProposal();
    const { applyCheckoutPayment } = await import("@/lib/server/checkoutSettlement");
    const { submissionOf } = await import("@/lib/server/submissionScope");
    const sub = await submissionOf(vid(ORDER), a.id);

    // The acceptance is one statement (acceptPaidSubmission); it commits before
    // B's transaction reads A, so B's compare-and-set supersedes nothing and
    // only the one-holder index stands between B and X.
    expect(await applyCheckoutPayment(vid(ORDER), sub, session as any)).toMatchObject({ kind: "accepted" });
    expect(await proposeB(a.id)).toEqual({ ok: false, conflict: true });
    expect(await holdersOfX()).toEqual([{ submission_id: a.id, submission_state: "processing" }]);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 1 }]);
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
