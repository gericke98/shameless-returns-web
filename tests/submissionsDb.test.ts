import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "@/db/schema";
import { agreed } from "./support/agreed";
import type { ValuedLine } from "@/lib/basket";
import type { VerifiedSubmission } from "@/lib/server/identity";
import { vid, vsub, sys } from "./support/verified";
import { aCommand } from "./support/submitCommand";

// The submission guarantees live in SQL: one awaiting submission per order,
// conditional transitions, the confirm write by row id. These run the REAL
// lib/server/submissionScope.ts (and db/submissions.ts) against the REAL
// migration in an in-process Postgres.

const pg = new PGlite();
const db = drizzle(pg, { schema });
vi.mock("@/db/drizzle", async () => {
  const { pgliteTransactions } = await import("./support/settlementDb");
  const { transact, readQuery } = pgliteTransactions(pg);
  return (await import("./support/drizzleMock")).drizzleModule({ default: db, transact, readQuery });
});

const repo = async () => ({ ...(await import("@/lib/server/submissionScope")), ...(await import("@/db/submissions")) });

const line = (id: number, action: "DEVOLUCIÓN" | "CAMBIO", cents: number, repl = 0): ValuedLine => ({
  id,
  action,
  quantity: 1,
  returnedCents: cents,
  replacementCents: repl,
});
const meta = (id: number, newVariantId: string | null = null) => ({
  productsorderId: id,
  shopifyLineItemId: `li-${id}`,
  fulfillmentLineItemId: `gid://shopify/FulfillmentLineItem/${id}`,
  newVariantId,
  newVariantTitle: newVariantId ? "M" : null,
  reason: "size",
  notes: null,
});
const agreementFor = (lines: ValuedLine[]) =>
  agreed({
    lines,
    returnLegCents: 500,
    outboundLegCents: 0,
    feeCents: 500,
    selfBooked: false,
    tender: "refund",
  });

/**
 * Each order's own stable productsorder ids (T9 R1-9): a row belongs to ONE
 * order, so two orders never propose the same row. A collision appears only in
 * the tests that are about collisions (one holder per line, drizzle/0017).
 */
const rowId = (orderId: string, n: number) => Number(orderId.replace(/\D/g, "")) * 1000 + n;

/**
 * The database half of a proposal: the earlier proposal (if any) is the one
 * superseded, by its id and session. Stripe's half — settling a proposal that
 * has a session before it is replaced — is tests/checkoutSettlement.test.ts.
 */
async function propose(orderId: string, lines = [line(rowId(orderId, 1), "DEVOLUCIÓN", 5000)]) {
  const { proposeSubmission, resolveCommand } = await repo();
  const commandId = crypto.randomUUID();
  const resolved = await resolveCommand(vid(orderId), commandId);
  if (resolved.kind !== "new") throw new Error("replay");
  const result = await proposeSubmission(vid(orderId), {
    command: aCommand({ id: commandId }),
    prior: resolved.prior ? { id: resolved.prior.submission.id, stripeSessionId: resolved.prior.stripeSessionId } : null,
    returnMethod: "CORREOS",
    agreement: agreementFor(lines),
    lines: lines.map((l) => meta(l.id, l.action === "CAMBIO" ? "gid://shopify/ProductVariant/9" : null)),
  });
  if (!result.ok) throw new Error("conflict");
  return result.submission;
}

const stateOf = async (sub: VerifiedSubmission) =>
  (await pg.query<any>("SELECT state FROM return_submissions WHERE id = $1", [sub.id])).rows[0]?.state;

beforeAll(async () => {
  await pg.exec(`CREATE TABLE productsorder (
    id serial PRIMARY KEY, order_id text, line_item text, variant_id text, action text, new_variant_id text,
    confirmed boolean, return_id text, return_line_item_id text, transaction_id text,
    transaction_amount text, credit boolean)`);
  const migration = readFileSync("drizzle/0006_return_submissions.sql", "utf8");
  await pg.exec(migration);
  // Applied by hand, so applying it twice must be harmless.
  await pg.exec(migration);
  // 0007 (S2) adds columns db/schema.ts now selects.
  const s2 = readFileSync("drizzle/0007_settlement_operations.sql", "utf8");
  await pg.exec(s2);
  await pg.exec(s2);
  // 0016b (W4, S1): every submission line states the value its replacement carries.
  await pg.exec(readFileSync("drizzle/0016b_legacy_terms_approvals.sql", "utf8"));
  // 0017 (F4) adds columns db/schema.ts now selects, and alters return_labels.
  await pg.exec(`CREATE TABLE return_labels (id serial PRIMARY KEY, order_id text NOT NULL)`);
  const f4 = readFileSync("drizzle/0017_return_lifecycle.sql", "utf8");
  await pg.exec(f4);
  await pg.exec(f4);
  // 0018 (F4-4a): a shipment travels in a parcel registration, written at
  // intent. It binds receipt_shortfalls (0005) and productsorder's order.
  await pg.exec(`CREATE TABLE IF NOT EXISTS orders (id text PRIMARY KEY, locale text)`);
  await pg.exec(readFileSync("drizzle/0005_receipt_shortfalls.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0018_parcel_registrations.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0020_customer_paths_and_observation.sql", "utf8"));
  // 0022 (W2): db/schema.ts selects `self_woken_attempt_id` (0021 first: it is the chain).
  await pg.exec(readFileSync("drizzle/0021_track17_auto_check.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0022_self_woken_attempt.sql", "utf8"));
  // 0023 (cm R3-1): the paid acceptance writes submission_payments in its statement.
  await pg.exec(readFileSync("drizzle/0023_submission_payments.sql", "utf8"));
  // 0030 (D11-A/D12-A): the proposal insert stores the command's request and email language.
  await pg.exec(readFileSync("drizzle/0030_email_language_and_command_payload.sql", "utf8"));
});

beforeEach(async () => {
  await pg.exec(
    "DELETE FROM submission_payments; DELETE FROM shipment_effects; DELETE FROM return_shipments; DELETE FROM registration_links; DELETE FROM parcel_registrations; DELETE FROM submission_lines; DELETE FROM return_submissions; DELETE FROM productsorder"
  );
});

describe("db/submissions against Postgres", () => {
  it("stores the agreement and its lines, conserving money", async () => {
    const id = await propose("o1", [line(1, "DEVOLUCIÓN", 5000), line(2, "CAMBIO", 10000, 6000)]);

    const s = (await pg.query<any>("SELECT * FROM return_submissions WHERE id=$1", [id.id])).rows[0];
    const lines = (await pg.query<any>("SELECT * FROM submission_lines ORDER BY productsorder_id")).rows;
    expect(s.state).toBe("awaiting_payment");
    expect(s.owed_cents).toBe(8500);
    expect(lines.map((l: any) => l.pay_cents).reduce((a: number, b: number) => a + b) + s.residual_cents).toBe(8500);
    expect(lines[0].new_variant_id).toBeNull();
    expect(lines[1].new_variant_id).toBe("gid://shopify/ProductVariant/9");
  });

  it("F5c step 3: a session that attached after the locked read is never superseded unseen → conflict, nothing written", async () => {
    const first = await propose("o1");
    const { resolveCommand, proposeSubmission, attachStripeSession } = await repo();
    const commandId = crypto.randomUUID();
    const resolved = await resolveCommand(vid("o1"), commandId);
    expect(resolved).toMatchObject({ kind: "new", prior: { submission: { id: first.id }, stripeSessionId: null } });
    // Between the read and the write, the earlier proposal's checkout attaches a session.
    expect(await attachStripeSession(first, "cs_late", null)).toEqual({ attached: true });
    const lines = [line(rowId("o1", 1), "DEVOLUCIÓN", 5000)];
    const result = await proposeSubmission(vid("o1"), {
      command: aCommand({ id: commandId }),
      prior: { id: first.id, stripeSessionId: null },
      returnMethod: "CORREOS",
      agreement: agreementFor(lines),
      lines: lines.map((l) => meta(l.id, null)),
    });
    expect(result).toEqual({ ok: false, conflict: true });
    expect(await stateOf(first)).toBe("awaiting_payment");
    expect((await pg.query<any>("SELECT count(*)::int AS n FROM return_submissions WHERE command_id = $1", [commandId])).rows[0].n).toBe(0);
  });

  it("supersedes the earlier awaiting submission of the same order only", async () => {
    const first = await propose("o1");
    const other = await propose("o2");
    const second = await propose("o1");

    expect(await stateOf(first)).toBe("superseded");
    expect(await stateOf(second)).toBe("awaiting_payment");
    expect(await stateOf(other)).toBe("awaiting_payment");
  });

  it("refuses a second awaiting submission at the database, whatever the caller does", async () => {
    await propose("o1");

    await expect(
      pg.query(
        `INSERT INTO return_submissions (email_locale, email_locale_basis, order_id, tender, return_method, return_leg_cents,
           outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents,
           net_cents, stripe_charge_cents, waived_cents, owed_cents, residual_cents)
         VALUES ('es', 'request', 'o1','refund','CORREOS',0,0,0,0,0,0,0,0,0,0)`
      )
    ).rejects.toThrow(/one_awaiting/);
  });

  it("accepts a paid submission once, only for its own session and amount", async () => {
    const { attachStripeSession, acceptPaidSubmission } = await repo();
    const id = await propose("o1", [line(1, "CAMBIO", 4000, 6000)]); // owes 25.00
    expect(await attachStripeSession(id, "cs_1", null)).toEqual({ attached: true });
    const evidence = { sessionId: "cs_1", amountTotal: 2500, currency: "eur", paymentStatus: "paid", paymentIntent: "pi_1" };

    expect(await acceptPaidSubmission(id, { ...evidence, amountTotal: 2400 })).toMatchObject({ kind: "mismatch" });
    expect(await acceptPaidSubmission(id, { ...evidence, sessionId: "cs_other" })).toMatchObject({ kind: "mismatch" });
    expect(await acceptPaidSubmission(id, { ...evidence, paymentStatus: "unpaid" })).toMatchObject({ kind: "mismatch" });
    expect(await stateOf(id)).toBe("awaiting_payment");

    expect(await acceptPaidSubmission(id, evidence)).toEqual({ kind: "accepted", generation: 0 });
    expect(await acceptPaidSubmission(id, evidence)).toEqual({ kind: "duplicate", state: "processing", generation: 0 });
    expect(await stateOf(id)).toBe("processing");
  });

  it("does not accept a payment for a superseded submission", async () => {
    const { attachStripeSession, acceptPaidSubmission } = await repo();
    const old = await propose("o1", [line(1, "CAMBIO", 4000, 6000)]);
    await attachStripeSession(old, "cs_old", null);
    await propose("o1", [line(1, "CAMBIO", 4000, 6000)]);

    const outcome = await acceptPaidSubmission(old, {
      sessionId: "cs_old",
      amountTotal: 2500,
      currency: "eur",
      paymentStatus: "paid",
      paymentIntent: "pi_old",
    });

    expect(outcome).toEqual({ kind: "superseded", state: "superseded" });
  });

  it("accepts a free submission, and never one that owes Stripe", async () => {
    const { acceptFreeSubmission } = await repo();
    const free = await propose("o1");
    const owing = await propose("o2", [line(rowId("o2", 1), "CAMBIO", 4000, 6000)]);

    expect(await acceptFreeSubmission(free)).toEqual({ generation: 0 });
    expect(await acceptFreeSubmission(free)).toBeNull();
    expect(await acceptFreeSubmission(owing)).toBeNull();
  });

  it("confirms rows by id from the submission, even after they were edited", async () => {
    const { recordConfirmation } = await repo();
    await pg.exec(`INSERT INTO productsorder (id, order_id, variant_id, action, new_variant_id) VALUES
      (1, 'o1', 'v', 'DEVOLUCIÓN', NULL),
      (2, 'o1', 'v', 'CAMBIO', 'gid://shopify/ProductVariant/9'),
      (3, 'o1', 'v', 'DEVOLUCIÓN', NULL)`);
    const id = await propose("o1", [line(1, "DEVOLUCIÓN", 5000), line(2, "CAMBIO", 4000, 4000)]);
    // After checkout, another tab flips row 2 to a refund. Same variant on all three rows.
    await pg.exec(`UPDATE productsorder SET action='DEVOLUCIÓN', new_variant_id=NULL WHERE id = 2`);

    const written = await recordConfirmation(id, {
      returnId: "gid://shopify/Return/1",
      transactionId: "t1",
      transactionAmount: "90.00",
      credit: false,
      lines: [
        { productsorderId: 1, fulfillmentLineItemId: "fli-1", returnLineItemId: "rli-1" },
        { productsorderId: 2, fulfillmentLineItemId: "fli-2", returnLineItemId: "rli-2" },
      ],
    });

    expect(written.sort()).toEqual([1, 2]);
    const rows = (await pg.query<any>("SELECT * FROM productsorder ORDER BY id")).rows;
    expect(rows[0]).toMatchObject({ confirmed: true, return_line_item_id: "rli-1" });
    expect(rows[1]).toMatchObject({
      confirmed: true,
      return_line_item_id: "rli-2",
      action: "CAMBIO",
      new_variant_id: "gid://shopify/ProductVariant/9",
    });
    expect(rows[2].confirmed).toBeNull();
    const lines = (await pg.query<any>("SELECT return_line_item_id FROM submission_lines ORDER BY productsorder_id")).rows;
    expect(lines.map((l: any) => l.return_line_item_id)).toEqual(["rli-1", "rli-2"]);
  });

  it("stores the fulfillment line item agreed at checkout on every line", async () => {
    await propose("o1", [line(1, "DEVOLUCIÓN", 5000), line(2, "CAMBIO", 4000, 4000)]);

    const lines = (await pg.query<any>(
      "SELECT fulfillment_line_item_id FROM submission_lines ORDER BY productsorder_id"
    )).rows;
    expect(lines.map((l: any) => l.fulfillment_line_item_id)).toEqual([
      "gid://shopify/FulfillmentLineItem/1",
      "gid://shopify/FulfillmentLineItem/2",
    ]);
  });

  it("leaves exactly one awaiting submission when two proposals race", async () => {
    // A double click: two requests, same order, same instant.
    const { proposeSubmission } = await repo();
    const lines = [line(1, "DEVOLUCIÓN", 5000)];
    // Two commands (two tabs): the one-awaiting index, not the command index, decides.
    const input = () => ({ returnMethod: "CORREOS", agreement: agreementFor(lines), lines: [meta(1)], prior: null, command: aCommand() });

    const results = await Promise.all([proposeSubmission(vid("o1"), input()), proposeSubmission(vid("o1"), input())]);

    const awaiting = (await pg.query<any>(
      "SELECT id FROM return_submissions WHERE order_id='o1' AND state='awaiting_payment'"
    )).rows;
    expect(awaiting).toHaveLength(1);
    // Whichever lost was either superseded or refused — never left awaiting.
    expect(results.filter((r) => r.ok && r.submission.id === awaiting[0].id)).toHaveLength(1);
  });

  it("clears a stale credit flag when the submission is a refund", async () => {
    // A credit return was cancelled; the same row is now returned for a refund.
    // Leaving credit=true would settle it as store credit again.
    const { recordConfirmation } = await repo();
    await pg.exec(`INSERT INTO productsorder (id, order_id, variant_id, action, credit)
      VALUES (1, 'o1', 'v', 'DEVOLUCIÓN', true)`);
    const id = await propose("o1", [line(1, "DEVOLUCIÓN", 5000)]);

    await recordConfirmation(id, {
      returnId: "gid://shopify/Return/1",
      transactionId: "t1",
      transactionAmount: "50.00",
      credit: false,
      lines: [{ productsorderId: 1, fulfillmentLineItemId: "fli-1", returnLineItemId: "rli-1" }],
    });

    expect((await pg.query<any>("SELECT credit FROM productsorder WHERE id = 1")).rows[0].credit).toBe(false);
  });

  it("binds a submission id to its own order only (submissionOf)", async () => {
    const { submissionOf } = await repo();
    const a = await propose("o1");
    const b = await propose("o2");

    expect(await submissionOf(vid("o1"), a.id)).toEqual(a);
    // Order o1 naming order o2's submission gets nothing.
    expect(await submissionOf(vid("o1"), b.id)).toBeNull();
    expect(await submissionOf(vid("o1"), "not-a-uuid")).toBeNull();
  });

  it("never confirms another order's row, even when a submission line names it", async () => {
    const { recordConfirmation } = await repo();
    await pg.exec(`INSERT INTO productsorder (id, order_id, variant_id, action) VALUES
      (1, 'o1', 'v', 'DEVOLUCIÓN'),
      (2, 'o2', 'v', 'DEVOLUCIÓN')`);
    // o1's submission whose line points at o2's row 2 (as a forged or
    // corrupted line would).
    const sub = await propose("o1", [line(1, "DEVOLUCIÓN", 5000), line(2, "DEVOLUCIÓN", 5000)]);

    const written = await recordConfirmation(sub, {
      returnId: "gid://shopify/Return/1",
      transactionId: "t1",
      transactionAmount: "100.00",
      credit: false,
      lines: [
        { productsorderId: 1, fulfillmentLineItemId: "fli-1", returnLineItemId: "rli-1" },
        { productsorderId: 2, fulfillmentLineItemId: "fli-2", returnLineItemId: "rli-2" },
      ],
    });

    expect(written).toEqual([1]);
    const other = (await pg.query<any>("SELECT * FROM productsorder WHERE id = 2")).rows[0];
    expect(other).toMatchObject({ confirmed: null, return_id: null, return_line_item_id: null });
  });

  it("refuses every transition through a submission bound to the wrong order", async () => {
    const { attachStripeSession, acceptFreeSubmission } = await repo();
    const sub = await propose("o1");
    const forged = vsub("o2", sub.id);

    expect(await attachStripeSession(forged, "cs_x", null)).toMatchObject({ attached: false });
    expect(await acceptFreeSubmission(forged)).toBeNull();
    expect(await stateOf(sub)).toBe("awaiting_payment");
    expect((await pg.query("SELECT 1 FROM return_shipments")).rows).toHaveLength(0);
  });
});
