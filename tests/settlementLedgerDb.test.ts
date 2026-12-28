import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { vid, vsub, sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { insertFrozenReleaseHold, planFor, seedSubmission, admissionIdentity } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { giftCardObject, orderObject, refundObject, returnObject } from "./support/shopifyEvidence";
import { configureShopify } from "./support/serviceEnv";
import { confirmClaimedCancel } from "./support/cancelCommand";
import { cancelRecoveryForTests } from "./support/cancelRecovery";

// Settlement refuses before the claim without Shopify keys (F2a).
configureShopify();

// The ledger's SQL, run for real against migrations 0004/0006/0007 in PGlite:
// admission, the claim → dispatch → record fences, finalization, the
// unresolved state + its alert, replacement funding, and recovery. Shopify is
// the only thing mocked — at the transport (lib/settlement/shopify.ts).

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()));

/** Operation name → what Shopify answers. Unlisted = no answer. */
const answers: Record<string, (variables: any) => any> = {};
const sent: Array<{ name: string; variables: any }> = [];
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string, variables: any) => {
      const name = /(?:query|mutation) (\w+)/.exec(query)![1];
      sent.push({ name, variables });
      const answer = answers[name];
      return answer ? { kind: "answer", body: answer(variables) } : { kind: "no-answer", error: "timeout" };
    },
  };
});
const queuedAlerts = vi.hoisted(() => [] as Array<{ dedupeKey: string; subject: string; body: string }>);
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlerts: async (alerts: any[]) => {
    queuedAlerts.push(...alerts);
    return { failed: 0 };
  },
}));
// Amphora covers every replacement here (A1 reads it before every orderCreate).
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as import("@/lib/stockCoverage").StockFailure | null, reads: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));

const ledger = () => import("@/lib/settlement/ledger");
const runner = () => import("@/lib/settlement/run");

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const opState = async (id: string) => (await q("SELECT * FROM settlement_operations WHERE id=$1", [id]))[0];

async function admitted(seedOpts: Parameters<typeof seedSubmission>[1] = {}, planOver: any = {}) {
  const seeded = await seedSubmission(env.pg, seedOpts);
  const plan = planFor(seeded, planOver);
  const { insertAdmission } = await ledger();
  const result = await insertAdmission(sys, { ...admissionIdentity(),
    submissionId: seeded.id,
    rows: seeded.lines.map((l: any) => l.productsorderId),
    seenSeq: 0,
    ops: plan.ops,
    reverseFulfillment: plan.reverseFulfillment,
  });
  return { seeded, plan, result };
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  for (const k of Object.keys(answers)) delete answers[k];
  sent.length = 0;
  queuedAlerts.length = 0;
  (await import("./support/amphoraStockMock")).resetStock(stock);
});

describe("admission — one statement", () => {
  it("takes the submission for settlement and writes every operation", async () => {
    const { seeded, plan, result } = await admitted();
    expect(result).toMatchObject({ admitted: true, admissionSeq: 1, releases: [], runAdmissions: 1 });
    expect((result as any).operationIds).toHaveLength(plan.ops.length);
    // D2-A: the admission's own record, written by the same statement.
    expect(await q("SELECT submission_id, admission_seq, members, cardinality(operation_ids)::int AS n FROM settlement_admissions")).toEqual([
      { submission_id: seeded.id, admission_seq: 1, members: [1], n: plan.ops.length },
    ]);
    const s = (await q("SELECT * FROM return_submissions WHERE id=$1", [seeded.id]))[0];
    expect(s.holder).toBe("settlement");
    expect(s.admission_seq).toBe(1);
    const ops = await q("SELECT kind, members, state FROM settlement_operations");
    expect(ops).toEqual([{ kind: "process_refund", members: [1], state: "pending" }]);
  });

  it("freezes the reverse-fulfillment line on the submission line", async () => {
    const { seeded } = await admitted();
    const sl = (await q("SELECT * FROM submission_lines WHERE submission_id=$1", [seeded.id]))[0];
    expect(sl.reverse_fulfillment_line_item_id).toBe("gid://shopify/ReverseFulfillmentOrderLineItem/1");
  });

  it("writes nothing on a stale admission_seq — a concurrent admission won", async () => {
    const { seeded, plan } = await admitted();
    const { insertAdmission } = await ledger();
    const again = await insertAdmission(sys, { ...admissionIdentity(),
      submissionId: seeded.id,
      rows: seeded.lines.map((l: any) => l.productsorderId),
      seenSeq: 0,
      ops: plan.ops.map((o) => ({ ...o, id: randomUUID(), scope_key: `${o.scope_key}:x` })),
      reverseFulfillment: [],
    });
    // The fence alone moved: typed contention, no second attempt.
    expect(again).toEqual({ admitted: false, guard: { kind: "contention" }, runAdmissions: 0 });
    expect(await q("SELECT id FROM settlement_operations")).toHaveLength(1);
    expect(await q("SELECT id FROM settlement_admissions")).toHaveLength(1);
  });

  it("never writes an effect twice: the scope key is unique", async () => {
    const { seeded, plan } = await admitted();
    const { insertAdmission } = await ledger();
    const again = await insertAdmission(sys, { ...admissionIdentity(),
      submissionId: seeded.id,
      rows: seeded.lines.map((l: any) => l.productsorderId),
      seenSeq: 1,
      ops: plan.ops.map((o) => ({ ...o, id: randomUUID() })),
      reverseFulfillment: [],
    });
    expect(again).toMatchObject({ admitted: true, operationIds: [], releases: [] });
  });

  it("is refused while cancellation holds the submission", async () => {
    const seeded = await seedSubmission(env.pg, { parcel: { received: "none" } }) // not collected: cancellable (R4);
    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    expect(await claimForCancellation(vsub(seeded.orderId, seeded.id))).toBe("claimed");
    const { insertAdmission } = await ledger();
    const plan = planFor(seeded);
    expect(
      await insertAdmission(sys, { ...admissionIdentity(), submissionId: seeded.id, rows: seeded.lines.map((l: any) => l.productsorderId), seenSeq: 0, ops: plan.ops, reverseFulfillment: [] })
    ).toEqual({ admitted: false, guard: { kind: "holder", holder: "cancellation" }, runAdmissions: 0 });
  });

  it("cancellation never claims a submission that has operations, whatever its holder says", async () => {
    const { seeded } = await admitted();
    await env.pg.query("UPDATE return_submissions SET holder = NULL WHERE id=$1", [seeded.id]);
    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    expect(await claimForCancellation(vsub(seeded.orderId, seeded.id))).toBe("settled");
  });

  it("leaves cancellation nothing to claim once anything is admitted", async () => {
    const { seeded } = await admitted();
    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    expect(await claimForCancellation(vsub(seeded.orderId, seeded.id))).toBe("settled");
  });
});

describe("claim → dispatch → record, fenced on (owner, lease_gen)", () => {
  it("a second claimer gets nothing while the lease is alive", async () => {
    const { plan } = await admitted();
    const { claim } = await ledger();
    expect(await claim(sys, plan.ops[0].id, randomUUID())).not.toBeNull();
    expect(await claim(sys, plan.ops[0].id, randomUUID())).toBeNull();
  });

  it("only the claim's owner, at its attempt, can dispatch", async () => {
    const { plan } = await admitted();
    const { claim, dispatch } = await ledger();
    const me = randomUUID();
    const claimed = (await claim(sys, plan.ops[0].id, me))!;
    expect(await dispatch(sys, claimed, randomUUID())).toBeNull();
    expect(await dispatch(sys, { ...claimed, leaseGen: claimed.leaseGen + 1 }, me)).toBeNull();
    expect(await dispatch(sys, claimed, me)).not.toBeNull();
  });

  it("an expired claim is taken over, and the old owner's dispatch and record are refused", async () => {
    const { plan } = await admitted();
    const { claim, dispatch, recordDone } = await ledger();
    const old = randomUUID();
    const first = (await claim(sys, plan.ops[0].id, old))!;
    await env.pg.query("UPDATE settlement_operations SET lease_until = now() - interval '1 minute'");
    const second = (await claim(sys, plan.ops[0].id, randomUUID()))!;
    // It never dispatched: same financial attempt, a new worker generation.
    expect(second.attempt).toBe(first.attempt);
    expect(second.leaseGen).toBe(first.leaseGen + 1);
    expect(await dispatch(sys, first, old)).toBeNull();
    const done = await recordDone(sys, first, { state: "dispatched", owner: old, leaseGen: first.leaseGen }, "x", {});
    expect(done.done).toBe(false);
  });

  it("does not claim an op whose dependency is not done", async () => {
    const V = "gid://shopify/ProductVariant/11";
    const { plan } = await admitted({ lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 }), line(2)] });
    const sibling = plan.ops.find((o) => o.kind !== "exchange_order")!;
    expect(sibling.after).toBe(plan.ops.find((o) => o.kind === "exchange_order")!.id);
    const { claim } = await ledger();
    expect(await claim(sys, sibling.id, randomUUID())).toBeNull();
  });
});

describe("ownership changes never touch the financial attempt (finding 1)", () => {
  /** A root refund sent once with no answer, then taken over by a recovery
   *  that died before re-sending, its lease now expired. */
  async function takeoverDiedBeforeResend() {
    const seeded = await seedSubmission(env.pg, { residualCents: 1 });
    const plan = planFor(seeded);
    const { insertAdmission, getOperation, takeOver } = await ledger();
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: seeded.id, rows: seeded.lines.map((l: any) => l.productsorderId), seenSeq: 0, ops: plan.ops, reverseFulfillment: [] });
    const op = plan.ops.find((o) => o.scope_key.startsWith("residual:"))! as any;
    expect(op.kind).toBe("root_refund");
    expect(await (await runner()).run(sys, op.id)).toBe("in-flight");
    const firstDispatch = (await opState(op.id)).dispatched_at;
    await env.pg.query("UPDATE settlement_operations SET updated_at = now() - interval '1 hour'");
    const taken = await takeOver(sys, (await getOperation(op.id))!, randomUUID());
    expect(taken.kind === "taken" && taken.op.attempt).toBe(1);
    await env.pg.query("UPDATE settlement_operations SET lease_until = now() - interval '1 minute'");
    return { op, firstDispatch };
  }
  const refundKeys = () => sent.filter((s) => s.name === "SettlementRefundCreate").map((s) => s.variables.idempotencyKey);

  it("an expired claim that had dispatched cannot be claimed afresh", async () => {
    const { op } = await takeoverDiedBeforeResend();
    expect(await (await ledger()).claim(sys, op.id, randomUUID())).toBeNull();
    const row = await opState(op.id);
    expect(row.attempt).toBe(1);
    expect(row.dispatched_at).not.toBeNull();
  });

  it("recovery re-enters evidence: the first request landed, so it is done and nothing is re-sent", async () => {
    const { op } = await takeoverDiedBeforeResend();
    answers.SettlementOrderRefunds = () => ({ data: { order: { refunds: [refundObject(op.request.check)] } } });
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const report = await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(report.ran).toContainEqual({ op: op.id, kind: "root_refund", from: "claimed", result: "done" });
    expect(refundKeys()).toEqual([`${op.id}:1`]);
  });

  it("with no refund in evidence, the replay carries the ORIGINAL key and first-dispatch time", async () => {
    const { op, firstDispatch } = await takeoverDiedBeforeResend();
    answers.SettlementOrderRefunds = () => ({ data: { order: { refunds: [] } } });
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(refundKeys()).toEqual([`${op.id}:1`, `${op.id}:1`]);
    const row = await opState(op.id);
    expect(row.attempt).toBe(1);
    expect(new Date(row.dispatched_at).getTime()).toBe(new Date(firstDispatch).getTime());
  });

  it("a rejection is the only thing that starts a new attempt", async () => {
    const seeded = await seedSubmission(env.pg, { residualCents: 1 });
    const plan = planFor(seeded);
    const { insertAdmission, claim } = await ledger();
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: seeded.id, rows: seeded.lines.map((l: any) => l.productsorderId), seenSeq: 0, ops: plan.ops, reverseFulfillment: [] });
    const op = plan.ops.find((o) => o.scope_key.startsWith("residual:"))! as any;
    answers.SettlementRefundCreate = () => ({ data: { refundCreate: { refund: null, userErrors: [{ message: "no" }] } } });
    expect(await (await runner()).run(sys, op.id)).toBe("rejected");
    const again = (await claim(sys, op.id, randomUUID()))!;
    expect(again.attempt).toBe(2);
    expect(again.dispatchedAt).toBeNull();
  });
});

describe("finalization", () => {
  it("settles a line only when EVERY op it needs is done — goods alone settle nothing", async () => {
    const { seeded, plan } = await admitted({ tender: "credit" });
    const goods = plan.ops.find((o) => o.kind === "process_goods")! as any;
    const card = plan.ops.find((o) => o.kind === "gift_card")! as any;
    answers.SettlementReturnProcess = () => ({
      data: { returnProcess: { return: returnObject(goods.request.check), userErrors: [] } },
    });
    const { run } = await runner();
    expect(await run(sys, goods.id)).toBe("done");
    expect((await q("SELECT settled_at FROM submission_lines WHERE submission_id=$1", [seeded.id]))[0].settled_at).toBeNull();
    expect((await q("SELECT refunded FROM productsorder WHERE id=1"))[0].refunded).toBeNull();

    answers.SettlementGiftCardCreate = () => ({
      data: { giftCardCreate: { giftCard: giftCardObject(card.request.check), userErrors: [] } },
    });
    expect(await run(sys, card.id)).toBe("done");
    expect((await q("SELECT settled_at FROM submission_lines WHERE submission_id=$1", [seeded.id]))[0].settled_at).not.toBeNull();
    expect((await q("SELECT refunded FROM productsorder WHERE id=1"))[0].refunded).toBe(true);
  });

  it("finalizes once: a second finalize settles nothing new", async () => {
    const { seeded, plan } = await admitted();
    const op = plan.ops[0] as any;
    answers.SettlementReturnProcess = () => ({
      data: { returnProcess: { return: returnObject(op.request.check), userErrors: [] } },
    });
    await (await runner()).run(sys, op.id);
    const { finalize } = await ledger();
    expect(await finalize(sys, seeded.id)).toEqual([]);
  });

  it("a line is not paid, nor the return refunded, while the residual is still owed (finding 7)", async () => {
    const seeded = await seedSubmission(env.pg, { lines: [line(1), line(2)], residualCents: 1 });
    const plan = planFor(seeded);
    const { insertAdmission } = await ledger();
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: seeded.id, rows: seeded.lines.map((l: any) => l.productsorderId), seenSeq: 0, ops: plan.ops, reverseFulfillment: [] });
    const residual = plan.ops.find((o) => o.scope_key.startsWith("residual:"))! as any;
    expect(residual.members).toEqual([1, 2]);
    for (const op of plan.ops.filter((o) => o.kind === "process_refund") as any[]) {
      answers.SettlementReturnProcess = () => ({
        data: { returnProcess: { return: returnObject(op.request.check), userErrors: [] } },
      });
      expect(await (await runner()).run(sys, op.id)).toBe("done");
    }
    // Both line effects are done; the one-cent residual is still pending.
    expect(await q("SELECT settled_at FROM submission_lines WHERE settled_at IS NOT NULL")).toEqual([]);
    expect(await q("SELECT id FROM productsorder WHERE refunded")).toEqual([]);
    const { lineStatus } = await import("@/lib/settlement/settle");
    const ops = await (await ledger()).operationsOf(seeded.id);
    expect([1, 2].map((id) => lineStatus(id, null, ops))).toEqual([{ kind: "in-flight" }, { kind: "in-flight" }]);

    answers.SettlementRefundCreate = () => ({
      data: { refundCreate: { refund: refundObject(residual.request.check), userErrors: [] } },
    });
    expect(await (await runner()).run(sys, residual.id)).toBe("done");
    expect((await q("SELECT id FROM productsorder WHERE refunded ORDER BY id")).map((r) => r.id)).toEqual([1, 2]);
  });

  it("pays the residual exactly once, across two admissions", async () => {
    const seeded = await seedSubmission(env.pg, { lines: [line(1), line(2)], residualCents: 1 });
    const { insertAdmission } = await ledger();
    const first = planFor(seeded, { admit: [1] });
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: seeded.id, rows: seeded.lines.map((l: any) => l.productsorderId), seenSeq: 0, ops: first.ops, reverseFulfillment: [] });
    const second = planFor(seeded, {
      existing: first.ops.map((o) => ({ id: o.id, kind: o.kind, scopeKey: o.scope_key, members: o.members })),
    });
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: seeded.id, rows: seeded.lines.map((l: any) => l.productsorderId), seenSeq: 1, ops: second.ops, reverseFulfillment: [] });
    const third = planFor(seeded, {
      existing: [...first.ops, ...second.ops].map((o) => ({ id: o.id, kind: o.kind, scopeKey: o.scope_key, members: o.members })),
    });
    await insertAdmission(sys, { ...admissionIdentity(), submissionId: seeded.id, rows: seeded.lines.map((l: any) => l.productsorderId), seenSeq: 2, ops: third.ops, reverseFulfillment: [] });
    expect(await q("SELECT amount_cents FROM settlement_operations WHERE scope_key LIKE 'residual:%'")).toEqual([
      { amount_cents: 1 },
    ]);
  });
});

describe("an operation only a human can decide", () => {
  it("records `unresolved` and its durable alert in one statement, once", async () => {
    const { plan } = await admitted();
    const op = plan.ops[0] as any;
    // Goods processed but no money: one returnProcess cannot do half.
    answers.SettlementReturnProcess = () => ({
      data: { returnProcess: { return: returnObject(op.request.check, { refunds: [] }), userErrors: [] } },
    });
    expect(await (await runner()).run(sys, op.id)).toBe("unresolved");
    expect((await opState(op.id)).state).toBe("unresolved");
    const alerts = await q("SELECT dedupe_key, body FROM ops_alerts");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].dedupe_key).toBe(`settlement-unresolved:${op.id}`);
    expect(alerts[0].body).toContain("scripts/resolve-operation.ts");
    // Nothing claims it again.
    expect(await (await ledger()).claim(sys, op.id, randomUUID())).toBeNull();
  });

  it("an operator's decision is fenced on the unresolved state", async () => {
    const { plan } = await admitted();
    const op = plan.ops[0] as any;
    const { recordDone, getOperation } = await ledger();
    await env.pg.query("UPDATE settlement_operations SET state='unresolved' WHERE id=$1", [op.id]);
    const current = (await getOperation(op.id))!;
    const r = await recordDone(sys, current, { state: "unresolved" }, "gid://shopify/Refund/1", { by: "ops" }, { resolvedBy: "santi" });
    expect(r.done).toBe(true);
    expect((await opState(op.id)).resolved_by).toBe("santi");
    expect((await recordDone(sys, current, { state: "unresolved" }, "x", {})).done).toBe(false);
  });
});

describe("the exchange order", () => {
  const V = "gid://shopify/ProductVariant/11";

  it("writes replacement_lines with the done state, and a return of it is priced from them", async () => {
    const { plan } = await admitted({
      lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0, quantity: 2, returnedCents: 7000, stripeFundedCents: 1250 })],
    });
    const op = plan.ops.find((o) => o.kind === "exchange_order")! as any;
    answers.SettlementOrderCreate = () => ({
      data: { orderCreate: { order: orderObject(op.request.check), userErrors: [] } },
    });
    expect(await (await runner()).run(sys, op.id)).toBe("done");
    expect(await q("SELECT order_id, line_item_id, quantity, stripe_funded_cents FROM replacement_lines")).toEqual([
      { order_id: "555", line_item_id: "gid://shopify/LineItem/900", quantity: 2, stripe_funded_cents: 1250 },
    ]);
    const { replacementFundingOf } = await import("@/db/replacementLines");
    // Found through the op id the order carries as its sourceIdentifier.
    const found = await replacementFundingOf({ id: "555", sourceIdentifier: op.id });
    // 7000 returned + 1250 card, kept as the exact line total over its 2 units.
    expect(found).toEqual({
      kind: "funded",
      funding: {
        sourceOrderId: "100",
        lineByLineItem: new Map([["gid://shopify/LineItem/900", { totalCents: 8250, quantity: 2 }]]),
      },
    });
  });

  it("an exchange order cannot be recorded done without its replacement lines (finding 5)", async () => {
    const { plan } = await admitted({ lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 })] });
    const op = plan.ops.find((o) => o.kind === "exchange_order")! as any;
    await env.pg.query("UPDATE settlement_operations SET state='unresolved' WHERE id=$1", [op.id]);
    const { getOperation, recordDone } = await ledger();
    const current = (await getOperation(op.id))!;
    await expect(recordDone(sys, current, { state: "unresolved" }, "gid://shopify/Order/555", {})).rejects.toThrow(
      /replacement lines/
    );
    expect((await opState(op.id)).state).toBe("unresolved");
  });

  it("an operator's done reads the named order from Shopify and records its real lines (finding 5)", async () => {
    const { plan } = await admitted({
      lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0, returnedCents: 3101, quantity: 2 })],
    });
    const op = plan.ops.find((o) => o.kind === "exchange_order")! as any;
    await env.pg.query("UPDATE settlement_operations SET state='unresolved' WHERE id=$1", [op.id]);
    const { getOperation } = await ledger();
    const { resolveOperation } = await import("@/lib/settlement/operator");
    const decision = { verdict: "done" as const, evidence: "found it", by: "santi" };

    expect(await resolveOperation(sys, (await getOperation(op.id))!, decision, { write: true })).toEqual({
      ok: false,
      reason: "exchange_order needs --order <gid of the order you found>",
    });
    // An order that is not this op's (another sourceIdentifier) is refused.
    answers.SettlementExchangeOrderById = () => ({
      data: { order: { ...orderObject(op.request.check), sourceIdentifier: "someone-else" } },
    });
    const wrong = await resolveOperation(sys, (await getOperation(op.id))!, { ...decision, orderGid: "gid://shopify/Order/555" }, { write: true });
    expect(wrong.ok).toBe(false);
    expect((await opState(op.id)).state).toBe("unresolved");

    answers.SettlementExchangeOrderById = () => ({ data: { order: orderObject(op.request.check) } });
    const right = await resolveOperation(sys, (await getOperation(op.id))!, { ...decision, orderGid: "gid://shopify/Order/555" }, { write: true });
    expect(right).toMatchObject({ ok: true, written: true });
    expect(await q("SELECT order_id, line_item_id, source_productsorder_id, quantity FROM replacement_lines")).toEqual([
      { order_id: "555", line_item_id: "gid://shopify/LineItem/900", source_productsorder_id: 1, quantity: 2 },
    ]);
    expect((await opState(op.id)).resolved_by).toBe("santi");
  });

  it("an operator's done of a hold release clears the order's reservation pointer (finding 5)", async () => {
    const D = "gid://shopify/DraftOrder/5";
    const { seeded, plan } = await admitted({ lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 })] });
    await env.pg.query("UPDATE orders SET exchange_reservation_id=$1 WHERE id=$2", [D, seeded.orderId]);
    const exchange = plan.ops.find((o) => o.kind === "exchange_order")!;
    await env.pg.query("UPDATE settlement_operations SET state='done' WHERE id=$1", [exchange.id]);
    // A release_hold frozen before FX, left unresolved: the operator path still handles it.
    const hold = await insertFrozenReleaseHold(env.pg, {
      submissionId: seeded.id,
      orderId: seeded.orderId,
      after: exchange.id,
      draftOrderId: D,
      state: "unresolved",
    });
    const { getOperation } = await ledger();
    const { resolveOperation } = await import("@/lib/settlement/operator");
    answers.SettlementDraftOrder = () => ({ data: { draftOrder: { id: D } } });
    const decision = { verdict: "done" as const, evidence: "deleted by hand", by: "santi" };
    expect((await resolveOperation(sys, (await getOperation(hold.id))!, decision, { write: true })).ok).toBe(false);
    answers.SettlementDraftOrder = () => ({ data: { draftOrder: null } });
    expect(await resolveOperation(sys, (await getOperation(hold.id))!, decision, { write: true })).toMatchObject({ ok: true });
    expect((await q("SELECT exchange_reservation_id FROM orders WHERE id=$1", [seeded.orderId]))[0].exchange_reservation_id).toBeNull();
  });

  it("an S2 order whose records are missing is never valued from tags (finding 5)", async () => {
    const { plan } = await admitted({ lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 })] });
    const op = plan.ops.find((o) => o.kind === "exchange_order")! as any;
    const { replacementFundingOf } = await import("@/db/replacementLines");
    expect(await replacementFundingOf({ id: "555", sourceIdentifier: op.id })).toEqual({
      kind: "unfunded",
      sourceOrderId: "100",
      reason: "exchange-operation-pending",
    });
    // Done with no lines can only happen by a raw write — still never "legacy".
    await env.pg.query("UPDATE settlement_operations SET state='done' WHERE id=$1", [op.id]);
    expect(await replacementFundingOf({ id: "555", sourceIdentifier: op.id })).toMatchObject({
      kind: "unfunded",
      reason: "no-replacement-lines",
    });
    // Without its operation id, nothing names 555: ordinary only once the
    // census of pre-S2 replacements has run (S3, Codex #3).
    expect(await replacementFundingOf({ id: "555", sourceIdentifier: null })).toEqual({
      kind: "unprovable",
      reason: "replacement-census-missing",
    });
    await env.pg.query("INSERT INTO legacy_replacement_census (orders_found, run_by) VALUES (0, 'test')");
    expect(await replacementFundingOf({ id: "555", sourceIdentifier: null })).toEqual({ kind: "not-settlement" });
  });

  it("ships exactly the frozen quantity: an order with a different quantity is never done", async () => {
    const { plan } = await admitted({ lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0, quantity: 2 })] });
    const op = plan.ops.find((o) => o.kind === "exchange_order")! as any;
    expect(op.request.variables.order.lineItems[0].quantity).toBe(2);
    answers.SettlementOrderCreate = () => ({
      data: { orderCreate: { order: orderObject(op.request.check, { quantityDelta: -1 }), userErrors: [] } },
    });
    expect(await (await runner()).run(sys, op.id)).toBe("unresolved");
    expect(await q("SELECT * FROM replacement_lines")).toEqual([]);
  });

  it("can never be taken over for a re-send, however stale", async () => {
    const { plan } = await admitted({ lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 })] });
    const op = plan.ops.find((o) => o.kind === "exchange_order")! as any;
    expect(await (await runner()).run(sys, op.id)).toBe("in-flight");
    await env.pg.query("UPDATE settlement_operations SET updated_at = now() - interval '1 day'");
    const { getOperation, takeOver } = await ledger();
    expect(await takeOver(sys, (await getOperation(op.id))!, randomUUID())).toEqual({ kind: "not-ours" });
  });

  it("is never re-sent by recovery — an unanswered order is only ever searched for", async () => {
    const { plan } = await admitted({ lines: [line(1, { action: "CAMBIO", newVariantId: V, payCents: 0 })] });
    const op = plan.ops.find((o) => o.kind === "exchange_order")! as any;
    expect(await (await runner()).run(sys, op.id)).toBe("in-flight");
    await env.pg.query("UPDATE settlement_operations SET updated_at = now() - interval '1 hour'");
    answers.SettlementExchangeOrderEvidence = () => ({ data: { orders: { nodes: [] } } });
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(sent.filter((s) => s.name === "SettlementOrderCreate")).toHaveLength(1);
    expect((await opState(op.id)).state).toBe("unresolved");
  });
});

describe("recovery", () => {
  it("finishes a dispatched op from Shopify's evidence even with auto-approve OFF and the return CLOSED", async () => {
    process.env.AUTO_APPROVE_ENABLED = "false";
    const { seeded, plan } = await admitted();
    const op = plan.ops[0] as any;
    expect(await (await runner()).run(sys, op.id)).toBe("in-flight");
    await env.pg.query("UPDATE settlement_operations SET updated_at = now() - interval '1 hour'");
    answers.SettlementReturnEvidence = () => ({ data: { return: returnObject(op.request.check) } });
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const report = await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(report.ran).toEqual([{ op: op.id, kind: "process_refund", from: "dispatched", result: "done" }]);
    expect((await q("SELECT refunded FROM productsorder WHERE id=1"))[0].refunded).toBe(true);
    // Recovery judged from evidence; it did not send the mutation again.
    expect(sent.filter((s) => s.name === "SettlementReturnProcess")).toHaveLength(1);
    expect((await q("SELECT settled_at FROM submission_lines WHERE submission_id=$1", [seeded.id]))[0].settled_at).not.toBeNull();
  });

  it("re-runs a REJECTED money op with no admission at all, and alerts on the refusal once (finding 4)", async () => {
    process.env.AUTO_APPROVE_ENABLED = "false";
    const { seeded, plan } = await admitted({ tender: "credit" });
    const goods = plan.ops.find((o) => o.kind === "process_goods")! as any;
    const card = plan.ops.find((o) => o.kind === "gift_card")! as any;
    answers.SettlementReturnProcess = () => ({
      data: { returnProcess: { return: returnObject(goods.request.check), userErrors: [] } },
    });
    answers.SettlementGiftCardCreate = () => ({
      data: { giftCardCreate: { giftCard: null, userErrors: [{ code: "INVALID", message: "try later" }] } },
    });
    const { run } = await runner();
    expect(await run(sys, goods.id)).toBe("done"); // the return is now CLOSED in Shopify
    expect(await run(sys, card.id)).toBe("rejected");
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() }); // refused again
    expect((await q("SELECT dedupe_key FROM ops_alerts")).map((a) => a.dedupe_key)).toEqual([
      `settlement-rejected:${card.id}`,
    ]);
    answers.SettlementGiftCardCreate = () => ({
      data: { giftCardCreate: { giftCard: giftCardObject(card.request.check), userErrors: [] } },
    });
    const report = await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(report.ran).toContainEqual({ op: card.id, kind: "gift_card", from: "rejected", result: "done" });
    expect((await q("SELECT settled_at FROM submission_lines WHERE submission_id=$1", [seeded.id]))[0].settled_at).not.toBeNull();
  });

  it("finalizes a submission whose op is done but whose line was never stamped", async () => {
    const { seeded, plan } = await admitted();
    await env.pg.query("UPDATE settlement_operations SET state='done' WHERE id=$1", [plan.ops[0].id]);
    const { recoverSettlements } = await import("@/lib/settlement/recovery");
    const report = await recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() });
    expect(report.finalized).toEqual([{ submission: seeded.id, lines: [1] }]);
  });
});

describe("ownership of the rows (S2 plan L2)", () => {
  it("a portal edit cannot touch a row inside a submission settlement holds", async () => {
    await admitted();
    const { rowNotHeldBySettlement } = await import("@/lib/server/submissionScope");
    const { sql } = await import("drizzle-orm");
    await env.db.execute(
      sql`UPDATE productsorder SET reason = 'edited' WHERE id = 1 AND ${rowNotHeldBySettlement(sql`productsorder`)}`
    );
    expect((await q("SELECT reason FROM productsorder WHERE id=1"))[0].reason).toBeNull();
  });

  it("a cancellation finishes in one transaction: cancelled, and the rows reset", async () => {
    const seeded = await seedSubmission(env.pg, { parcel: { received: "none" } }) // not collected: cancellable (R4);
    const c = await import("@/lib/server/submissionScope");
    expect(await c.claimForCancellation(vsub(seeded.orderId, seeded.id))).toBe("claimed");
    await c.finishCancellation(vid(seeded.orderId), [vsub(seeded.orderId, seeded.id)], await confirmClaimedCancel(env.pg, seeded.id));
    expect((await q("SELECT state FROM return_submissions WHERE id=$1", [seeded.id]))[0].state).toBe("cancelled");
    expect((await q("SELECT confirmed, return_line_item_id FROM productsorder WHERE id=1"))[0]).toEqual({
      confirmed: false,
      return_line_item_id: null,
    });
  });

  it("a cancel that ends without cancelling (K1: its command refused) gives settlement the submission back", async () => {
    const seeded = await seedSubmission(env.pg, { parcel: { received: "none" } }); // not collected: cancellable (R4)
    const { claimSubmissionForCancellation } = await import("@/lib/submissionCancellation");
    const claim = await claimSubmissionForCancellation(vsub(seeded.orderId, seeded.id));
    if (!claim.ok) throw new Error(`not claimed: ${claim.reason}`);
    const { loadCommand, refuseCustomerCancel } = await import("@/lib/cancellation/customer");
    expect(await refuseCustomerCancel(vid(seeded.orderId), (await loadCommand(claim.commandId))!, "test")).toBe(true);
    expect((await q("SELECT holder FROM return_submissions WHERE id=$1", [seeded.id]))[0].holder).toBeNull();
  });

  it("a second cancellation of a held or finished submission answers cancelled, not settled", async () => {
    const seeded = await seedSubmission(env.pg, { parcel: { received: "none" } }) // not collected: cancellable (R4);
    const c = await import("@/lib/server/submissionScope");
    const sub = vsub(seeded.orderId, seeded.id);
    expect(await c.claimForCancellation(sub)).toBe("claimed");
    expect(await c.claimForCancellation(sub)).toBe("cancelled");
    await c.finishCancellation(vid(seeded.orderId), [sub], await confirmClaimedCancel(env.pg, seeded.id));
    expect(await c.claimForCancellation(sub)).toBe("cancelled");
  });
});

describe("F2a: an environment without Shopify keys runs nothing", () => {
  /** Run `fn` with the Shopify keys absent, then put them back. */
  async function withoutShopify<T>(fn: () => Promise<T>): Promise<T> {
    const saved = { token: process.env.SHOPIFY_ADMIN_TOKEN, url: process.env.SHOPIFY_SHOP_URL };
    delete process.env.SHOPIFY_ADMIN_TOKEN;
    delete process.env.SHOPIFY_SHOP_URL;
    try {
      return await fn();
    } finally {
      process.env.SHOPIFY_ADMIN_TOKEN = saved.token;
      process.env.SHOPIFY_SHOP_URL = saved.url;
    }
  }
  const row = async (id: string) => {
    const r = await opState(id);
    return { state: r.state, owner: r.owner, lease_gen: r.lease_gen, attempt: r.attempt, dispatched_at: r.dispatched_at };
  };

  it("a pending operation is refused before the claim: still pending, never dispatched, nothing sent, logged", async () => {
    const { plan } = await admitted();
    const op = plan.ops[0] as any;
    const before = await row(op.id);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcome = await withoutShopify(async () => (await runner()).runOutcome(sys, op.id));

      expect(outcome).toEqual({
        result: "not-configured",
        detail: expect.stringContaining("Shopify not configured in this environment"),
      });
      expect(await row(op.id)).toEqual(before);
      expect(before).toMatchObject({ state: "pending", dispatched_at: null });
      expect(sent).toEqual([]);
      expect(errors.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(`operation ${op.id} not run`);
    } finally {
      errors.mockRestore();
    }
  });

  it("recovery neither reads, takes over nor re-sends a dispatched operation, and says so once", async () => {
    const { plan } = await admitted();
    const op = plan.ops[0] as any;
    // Sent once with no answer: dispatched, awaiting recovery.
    expect(await (await runner()).run(sys, op.id)).toBe("in-flight");
    await env.pg.query("UPDATE settlement_operations SET updated_at = now() - interval '1 hour', lease_until = now() - interval '1 minute'");
    const before = await row(op.id);
    sent.length = 0;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { recoverSettlements } = await import("@/lib/settlement/recovery");
      const report = await withoutShopify(() => recoverSettlements(sys, { deadline: Date.now() + 60_000, cancellation: cancelRecoveryForTests() }));

      expect(report.ran).toEqual([
        expect.objectContaining({ op: op.id, result: "not-configured", detail: expect.stringContaining("Shopify not configured") }),
      ]);
      expect(await row(op.id)).toEqual(before);
      expect(sent).toEqual([]);
      const alert = queuedAlerts.find((a) => a.dedupeKey.startsWith("settlement-not-configured:"));
      expect(alert?.subject).toContain("SETTLEMENT NOT RUNNING");
      expect(alert?.body).toContain(op.id);
    } finally {
      errors.mockRestore();
    }
  });
});
