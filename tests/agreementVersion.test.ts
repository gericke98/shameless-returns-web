import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { pg16Available, startPg16 } from "./support/pg16";
import { planFor, seedSubmission, admissionIdentity } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import type { Agreement } from "@/lib/agreement";

// R2-1 (change-method plan rev 2): every agreement change after acceptance
// advances `admission_seq` in the SAME statement as the money, so a settlement
// worker that loaded the old money loses its admission CAS and writes nothing.
//
// The worker is settlement's own two phases (lib/settlement/admission.ts):
// `loadSubmission` (no lock — the snapshot) … `insertAdmission` with the
// sequence it loaded. It is paused between them while the agreement changes,
// on a real PostgreSQL 16 with each call on its own pooled connection.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let env: Awaited<ReturnType<typeof startPg16>>;
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({
  get default() {
    return env.db;
  },
  transact: (s: any) => env.transact(s),
  readQuery: (s: any) => env.readQuery(s),
}))()));

const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

/** The agreement after a fee rise of `feeCents`: what we owe shrinks by it. */
const cheaper = (owed: number, feeCents: number, po: number): Agreement => ({
  tender: "refund",
  returnLegCents: feeCents,
  outboundLegCents: 0,
  chargedFeeCents: feeCents,
  returnedValueCents: owed,
  replacementValueCents: 0,
  netCents: owed - feeCents,
  stripeChargeCents: 0,
  waivedCents: 0,
  owedCents: owed - feeCents,
  residualCents: 0,
  lines: [{ id: po, quantity: 1, action: "DEVOLUCIÓN", returnedCents: 5000, replacementCents: 0, payCents: owed - feeCents, stripeFundedCents: 0 } as any],
});

async function rewrite(sub: { id: string; orderId: string }, a: Agreement) {
  const { rewriteAgreementStatement } = await import("@/lib/settlement/agreementVersion");
  return env.transact([rewriteAgreementStatement(sub, a)]);
}

describe.skipIf(!pg16Available)("R2-1: the agreement version fences settlement (PostgreSQL 16)", () => {
  beforeAll(async () => {
    env = await startPg16();
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    await env.reset();
  });

  it("a worker paused after loading the old money is refused; the next run pays the new pay_cents", async () => {
    const { loadSubmission, insertAdmission } = await import("@/lib/settlement/ledger");
    const seeded = await seedSubmission(env.pool as any, { lines: [line(1, { payCents: 4500 })] });

    // The worker loads (no lock) and plans from what it read: 4500.
    const stale = (await loadSubmission(seeded.id))!;
    const stalePlan = planFor({ ...seeded, lines: stale.lines });
    expect(stalePlan.ops.find((o) => o.kind === "process_refund")?.amount_cents).toBe(4500);

    // While it is paused, the agreement changes: an €11 fee rise.
    await rewrite(seeded, cheaper(4500, 1100, 1));

    // The worker resumes with the sequence it loaded: refused, nothing written.
    const resumed = await insertAdmission(sys, { ...admissionIdentity(),
      submissionId: seeded.id,
      seenSeq: stale.submission.admissionSeq,
      rows: [1],
      ops: stalePlan.ops,
      reverseFulfillment: stalePlan.reverseFulfillment,
    });
    expect(resumed.admitted).toBe(false);
    expect(await q(`SELECT id FROM settlement_operations`)).toEqual([]);
    expect((await q(`SELECT holder FROM return_submissions WHERE id = $1`, [seeded.id]))[0].holder).toBeNull();

    // The next run reads the new agreement and pays it.
    const fresh = (await loadSubmission(seeded.id))!;
    expect(fresh.lines[0].payCents).toBe(3400);
    const plan = planFor({ ...seeded, lines: fresh.lines });
    const admitted = await insertAdmission(sys, { ...admissionIdentity(),
      submissionId: seeded.id,
      seenSeq: fresh.submission.admissionSeq,
      rows: [1],
      ops: plan.ops,
      reverseFulfillment: plan.reverseFulfillment,
    });
    expect(admitted.admitted).toBe(true);
    expect(await q(`SELECT kind, amount_cents FROM settlement_operations WHERE kind = 'process_refund'`)).toEqual([
      { kind: "process_refund", amount_cents: 3400 },
    ]);
  });

  it("the totals, the line shares and the residual move together with the sequence", async () => {
    const seeded = await seedSubmission(env.pool as any, { lines: [line(1, { payCents: 4500 })] });
    await rewrite(seeded, { ...cheaper(4500, 1100, 1), residualCents: 0 });
    expect(await q(`SELECT admission_seq, owed_cents, net_cents, charged_fee_cents, return_leg_cents, residual_cents
                      FROM return_submissions WHERE id = $1`, [seeded.id])).toEqual([
      { admission_seq: 1, owed_cents: 3400, net_cents: 3400, charged_fee_cents: 1100, return_leg_cents: 1100, residual_cents: 0 },
    ]);
    expect(await q(`SELECT pay_cents, stripe_funded_cents FROM submission_lines WHERE submission_id = $1`, [seeded.id])).toEqual([
      { pay_cents: 3400, stripe_funded_cents: 0 },
    ]);
  });

  it("refuses, writing nothing, once settlement admitted money, for another tender, or for another basket", async () => {
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    const seeded = await seedSubmission(env.pool as any, { lines: [line(1, { payCents: 4500 })] });
    const before = await q(`SELECT admission_seq, owed_cents FROM return_submissions WHERE id = $1`, [seeded.id]);

    await expect(rewrite(seeded, { ...cheaper(4500, 1100, 1), tender: "credit" })).rejects.toThrow(/agreement-rewrite-refused:submission/);
    await expect(rewrite(seeded, cheaper(4500, 1100, 2))).rejects.toThrow(/agreement-rewrite-refused:lines/);
    const other = cheaper(4500, 1100, 1);
    await expect(rewrite(seeded, { ...other, lines: [{ ...other.lines[0], returnedCents: 4000 }] })).rejects.toThrow(/agreement-rewrite-refused:lines/);
    expect(await q(`SELECT admission_seq, owed_cents FROM return_submissions WHERE id = $1`, [seeded.id])).toEqual(before);

    const plan = planFor(seeded);
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: seeded.id, seenSeq: 0, rows: [1], ops: plan.ops, reverseFulfillment: [] });
    await expect(rewrite(seeded, cheaper(4500, 1100, 1))).rejects.toThrow(/agreement-rewrite-refused:submission/);
    expect((await q(`SELECT pay_cents FROM submission_lines WHERE submission_id = $1`, [seeded.id]))[0].pay_cents).toBe(4500);
  });
});
