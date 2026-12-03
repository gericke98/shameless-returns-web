import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { planFor, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { sys, vid } from "./support/verified";

// F4-4a §6 table / R3-8 / R3-9: registration-ops commands on the real SQL.
// Amphora and Shopify are injected fakes.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ops = () => import("@/lib/parcels/ops");
const W = { write: true };

/** Two accepted submissions of order 100 in ONE parcel (A's registration). */
async function sharedParcel() {
  const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
  const b = await seedSubmission(env.pg, { lines: [line(2)], parcel: false });
  const reg = a.registrationId!;
  await q(`INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
           VALUES ($1, '100', $2, 'gid://shopify/Return/1', 'lifecycle')`, [reg, b.id]);
  await q(`INSERT INTO return_shipments (submission_id, order_id, method, registration_id) VALUES ($1, '100', 'AMPHORA', $2)`, [b.id, reg]);
  await q(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
             shopify_return_line_item_id, sku, quantity, source)
           VALUES ($1, 'live', '100', 2, $2, $3, 'SKU-1', 1, 'checked_request')`, [reg, b.id, b.lines[0].returnLineItemId]);
  return { a, b, reg };
}

const cancels = {
  amphora: [] as string[], shopify: [] as string[], refunds: [] as string[],
  answer: { kind: "confirmed" } as any, shopifyOk: true, refundOk: true,
};
const providers = {
  amphoraCancel: async (id: string) => {
    cancels.amphora.push(id);
    return cancels.answer;
  },
  shopifyCancel: async (gid: string) => {
    cancels.shopify.push(gid);
    return cancels.shopifyOk ? { ok: true } : { ok: false, detail: "userErrors" };
  },
  refundFee: async (_order: string, sub: string, payment: any) => {
    cancels.refunds.push(`${sub}:${payment.kind}`);
    return { ok: cancels.refundOk };
  },
  // The production finisher, its capability minted as the script mints it.
  finish: async (orderId: string, ids: string[], commandId: string) =>
    (await import("@/lib/parcels/providers")).registrationCancelFinisher((id) => vid(id))(orderId, ids, commandId),
};

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  Object.assign(cancels, { amphora: [], shopify: [], refunds: [], answer: { kind: "confirmed" }, shopifyOk: true, refundOk: true });
});

describe("registration-ops cancel (R3-9)", () => {
  it("cancels the WHOLE parcel with ONE Amphora cancel", async () => {
    const { a, b, reg } = await sharedParcel();
    const out = await (await ops()).cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W);
    expect(out).toMatch(/^cancelled parcel/);
    expect(cancels.amphora).toEqual([`RET ${reg}`]);
    // Codex F4: both members are on ONE Shopify return — it is cancelled once.
    expect(cancels.shopify).toEqual(["gid://shopify/Return/1"]);
    expect(cancels.refunds).toEqual([]); // both members were free: nothing to refund
    expect(await q(`SELECT state FROM return_submissions WHERE id IN ($1, $2)`, [a.id, b.id])).toEqual([{ state: "cancelled" }, { state: "cancelled" }]);
    expect(await q(`SELECT state FROM parcel_registrations WHERE id = $1`, [reg])).toEqual([{ state: "cancelled" }]);
    // The cascade frees the rows: no live parcel line remains.
    expect(await q(`SELECT count(*)::int AS n FROM parcel_lines WHERE registration_state = 'live'`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT state FROM registration_commands`)).toEqual([{ state: "finished" }]);
  });

  it("Amphora refuses: nothing cancelled, every hold given back", async () => {
    const { a, b, reg } = await sharedParcel();
    cancels.answer = { kind: "rejected", detail: "HTTP 422" };
    expect(await (await ops()).cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/refused/);
    expect(await q(`SELECT state, holder FROM return_submissions WHERE id IN ($1, $2)`, [a.id, b.id])).toEqual([
      { state: "accepted", holder: null },
      { state: "accepted", holder: null },
    ]);
    expect(cancels.shopify).toEqual([]);
  });

  it("a member settlement already acts on refuses the whole parcel — nothing claimed, nothing dispatched", async () => {
    const { b, reg } = await sharedParcel();
    await q(`INSERT INTO settlement_operations (id, submission_id, kind, scope_key, request) VALUES (gen_random_uuid(), $1, 'process_refund', 'money:x', '{}')`, [b.id]);
    expect(await (await ops()).cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/^refused: cancel-refused/);
    expect(cancels.amphora).toEqual([]);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions WHERE holder IS NOT NULL`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM registration_commands`)).toEqual([{ n: 0 }]);
  });

  it("an unknown outcome keeps the holds, is never dispatched twice, and resumes once a human resolves it", async () => {
    const { a, b, reg } = await sharedParcel();
    cancels.answer = { kind: "unknown", detail: "timeout" };
    const o = await ops();
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/unknown/);
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/^refused: .*unknown/);
    expect(cancels.amphora).toHaveLength(1);
    const [{ id }] = await q(`SELECT id FROM registration_commands`);
    expect(await o.resolveCancel(sys as any, { commandId: id, verdict: "confirmed", by: "santi", evidence: "Amphora shows CANCELLED" }, W)).toMatch(/confirmed/);
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/^cancelled parcel/);
    expect(cancels.amphora).toHaveLength(1);
    expect(await q(`SELECT state FROM return_submissions WHERE id IN ($1, $2)`, [a.id, b.id])).toEqual([{ state: "cancelled" }, { state: "cancelled" }]);
  });

  it("Codex F4: a failed Shopify cancel or refund never finalizes; a re-run retries ONLY what failed, then finishes", async () => {
    const { a, b, reg } = await sharedParcel();
    await q(`UPDATE return_submissions SET returned_value_cents = 0, replacement_value_cents = 0, charged_fee_cents = 500, owed_cents = 0, residual_cents = 0, stripe_charge_cents = 500, waived_cents = 0, net_cents = -500, stripe_payment_intent = 'pi_' || left(id::text, 8) WHERE id = $1`, [a.id]);
    cancels.shopifyOk = false;
    const o = await ops();
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/NOT finished.*Shopify gid:\/\/shopify\/Return\/1/);
    expect(await q(`SELECT state FROM parcel_registrations WHERE id = $1`, [reg])).toEqual([{ state: "live" }]);
    expect(await q(`SELECT state, holder FROM return_submissions WHERE id IN ($1, $2)`, [a.id, b.id])).toEqual([
      { state: "accepted", holder: "cancellation" },
      { state: "accepted", holder: "cancellation" },
    ]);
    // The fee is refunded like the customer's cancel: A paid, B was free.
    expect(cancels.refunds).toEqual([`${a.id}:intent`]); // A paid; B was free
    cancels.shopifyOk = true;
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/^cancelled parcel/);
    expect(cancels.amphora).toHaveLength(1);
    expect(cancels.shopify).toEqual(["gid://shopify/Return/1", "gid://shopify/Return/1"]);
    expect(cancels.refunds).toHaveLength(1); // the refund that landed is not repeated
    expect(await q(`SELECT state FROM parcel_registrations WHERE id = $1`, [reg])).toEqual([{ state: "cancelled" }]);
  });

  it("Codex F4: a crash after the claim resumes from the persisted command; dispatched past its fence becomes unknown, never re-sent", async () => {
    const { reg } = await sharedParcel();
    const o = await ops();
    // A crash right after the send: dispatched, no outcome, fence passed.
    cancels.answer = { kind: "unknown", detail: "x" };
    await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W);
    await q(`UPDATE registration_commands SET state = 'dispatched', outcome_at = NULL, dispatched_at = now() - interval '2 hours'`);
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/unknown/);
    expect(await q(`SELECT state FROM registration_commands`)).toEqual([{ state: "unknown" }]);
    expect(cancels.amphora).toHaveLength(1);
  });
});

describe("registration-ops cancel — Codex verification round", () => {
  it("F4: a parcel of TWO legacy submissions is cancelled whole; the order's one portal payment is refunded once, for the parcel", async () => {
    const { a, b, reg } = await sharedParcel();
    await q(`UPDATE return_submissions SET provenance = 'legacy' WHERE id IN ($1, $2)`, [a.id, b.id]);
    const o = await ops();
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/^cancelled parcel/);
    const [{ id }] = await q(`SELECT id FROM registration_commands`);
    expect(cancels.refunds).toEqual([`parcel-${id}:order-payment`]);
    expect(await q(`SELECT state FROM return_submissions WHERE id IN ($1, $2)`, [a.id, b.id])).toEqual([{ state: "cancelled" }, { state: "cancelled" }]);
  });

  it("F4: a legacy submission of the order OUTSIDE the parcel shares its payment — refused before anything is sent, holds back", async () => {
    const { a, b, reg } = await sharedParcel();
    const other = await seedSubmission(env.pg, { lines: [line(3)], parcel: false });
    await q(`UPDATE return_submissions SET provenance = 'legacy' WHERE id IN ($1, $2, $3)`, [a.id, b.id, other.id]);
    const o = await ops();
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/shares the portal payment/);
    expect(cancels.amphora).toEqual([]);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions WHERE holder IS NOT NULL`)).toEqual([{ n: 0 }]);
  });

  it("New 1: a late rejection after an operator confirmed the unknown releases NOTHING — the holds stay, admission stays refused", async () => {
    const { a, b, reg } = await sharedParcel();
    const o = await ops();
    let answer!: (v: any) => void;
    const late = { ...providers, amphoraCancel: () => new Promise<any>((r) => (answer = r)) };
    const first = o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, late, W);
    await new Promise((r) => setTimeout(r, 50));
    // The fence passes; a re-run marks it unknown; an operator confirms.
    await q(`UPDATE registration_commands SET dispatched_at = now() - interval '2 hours'`);
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/unknown/);
    const [{ id }] = await q(`SELECT id FROM registration_commands`);
    await o.resolveCancel(sys as any, { commandId: id, verdict: "confirmed", by: "santi", evidence: "Amphora shows CANCELLED" }, W);
    // The original sender's answer arrives at last: rejected.
    answer({ kind: "rejected", detail: "HTTP 422" });
    expect(await first).toMatch(/changed while its outcome was written/);
    expect(await q(`SELECT state FROM registration_commands`)).toEqual([{ state: "confirmed" }]);
    expect(await q(`SELECT holder, holder_command FROM return_submissions WHERE id IN ($1, $2)`, [a.id, b.id])).toEqual([
      { holder: "cancellation", holder_command: id },
      { holder: "cancellation", holder_command: id },
    ]);
    // Settlement cannot take a submission the command still holds (the
    // goods are counted, so only the hold stands in the way).
    await q(`UPDATE parcel_registrations SET status = 'RECEIVED', received_items = '{"SKU-1":2}', received_observed_at = now() WHERE id = $1`, [reg]);
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    const plan = planFor(a);
    expect(await insertAdmission(sys as any, { submissionId: a.id, rows: [1], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment }))
      .toMatchObject({ admitted: false });
  });

  it("New 1: a member the customer's own cancel already holds refuses the parcel command — Amphora is never called", async () => {
    const { a, reg } = await sharedParcel();
    await q(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now() WHERE id = $1`, [a.id]);
    const o = await ops();
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/^refused: cancel-refused/);
    expect(cancels.amphora).toEqual([]);
    // The customer's hold is untouched.
    expect(await q(`SELECT holder, holder_command FROM return_submissions WHERE id = $1`, [a.id])).toEqual([{ holder: "cancellation", holder_command: null }]);
  });

  it("New 2: a finished command is never finished again — a later return on the order keeps its state", async () => {
    const { reg } = await sharedParcel();
    const o = await ops();
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/^cancelled parcel/);
    const [cmd] = await q(`SELECT id, members FROM registration_commands`);
    expect(cmd).toBeTruthy();
    // The customer starts a new return on the order.
    await q(`UPDATE productsorder SET confirmed = true, action = 'DEVOLUCIÓN' WHERE id = 1`);
    await q(`UPDATE orders SET return_method = 'AMPHORA', locator = 'NEW1' WHERE id = '100'`);
    // A re-run of the old command, and a direct second finish, change nothing.
    expect(await o.cancelRegistration(sys as any, { registrationId: reg, by: "santi" }, providers, W)).toMatch(/^refused/);
    await expect(providers.finish("100", [...cmd.members], cmd.id)).rejects.toThrow(/cancel-command-not-confirmed/);
    expect(await q(`SELECT confirmed, action FROM productsorder WHERE id = 1`)).toEqual([{ confirmed: true, action: "DEVOLUCIÓN" }]);
    expect(await q(`SELECT return_method, locator FROM orders WHERE id = '100'`)).toEqual([{ return_method: "AMPHORA", locator: "NEW1" }]);
  });
});

describe("registration-ops allocate / reissue / link / investigations", () => {
  it("allocate is capped by what was received (the trigger), and refuses beyond it", async () => {
    const { reg } = await sharedParcel();
    await q(`UPDATE parcel_registrations SET status = 'RECEIVED', received_items = '{"SKU-1": 1}', received_observed_at = now() WHERE id = $1`, [reg]);
    const o = await ops();
    expect(await o.allocate(sys as any, { registrationId: reg, sku: "SKU-1", rows: [1], by: "santi", evidence: "photo" }, W)).toMatch(/^allocated/);
    expect(await o.allocate(sys as any, { registrationId: reg, sku: "SKU-1", rows: [2], by: "santi", evidence: "photo" }, W)).toMatch(/^refused/);
  });

  it("reissue supersedes the old parcel (history kept) and moves the shipments and unreserved lines to a new one", async () => {
    const { a, reg } = await sharedParcel();
    const out = await (await ops()).reissue(sys as any, { registrationId: reg, labelId: null, locator: "PQ2", carrier: "CORREOS", by: "santi", evidence: "label lost" }, W);
    const next = out.split(" by ")[1];
    expect(await q(`SELECT state, superseded_by FROM parcel_registrations WHERE id = $1`, [reg])).toEqual([{ state: "superseded", superseded_by: next }]);
    expect(await q(`SELECT registration_id FROM return_shipments WHERE submission_id = $1`, [a.id])).toEqual([{ registration_id: next }]);
    expect(await q(`SELECT registration_id, productsorder_id FROM parcel_lines WHERE registration_state = 'live' ORDER BY productsorder_id`)).toEqual([
      { registration_id: next, productsorder_id: 1 },
      { registration_id: next, productsorder_id: 2 },
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_lines WHERE registration_id = $1`, [reg])).toEqual([{ n: 2 }]);
  });

  it("dry run writes nothing", async () => {
    const { reg } = await sharedParcel();
    expect(await (await ops()).reissue(sys as any, { registrationId: reg, labelId: null, locator: null, carrier: null, by: "s", evidence: "e" }, { write: false })).toMatch(/^would/);
    expect(await q(`SELECT state FROM parcel_registrations WHERE id = $1`, [reg])).toEqual([{ state: "live" }]);
  });

  it("resolve-investigation needs evidence and names what ended it", async () => {
    const { reg } = await sharedParcel();
    const [{ id }] = await q(`INSERT INTO parcel_investigations (subject_key, registration_id, order_id, cause, blocked_since)
                              VALUES ('reg:' || $1::text, $1::uuid, '100', 'not_counted', now()) RETURNING id`, [reg]);
    const o = await ops();
    await expect(o.resolveInvestigation(sys as any, { investigationId: id, resolution: "settled", by: "santi", evidence: "" }, W)).rejects.toThrow(/--evidence/);
    expect(await o.resolveInvestigation(sys as any, { investigationId: id, resolution: "disposition", by: "santi", evidence: "x" }, W)).toMatch(/names its id/);
    expect(await o.resolveInvestigation(sys as any, { investigationId: id, resolution: "transferred:abc", by: "santi", evidence: "moved" }, W)).toMatch(/^resolved/);
    expect(await q(`SELECT resolution, resolution_ref FROM parcel_investigations WHERE id = $1`, [id])).toEqual([{ resolution: "transferred", resolution_ref: "abc" }]);
  });

  it("release-stale only settles an awaiting_payment holder, on the settler's (Stripe's) word", async () => {
    const { a } = await sharedParcel();
    const settle = vi.fn(async () => ({ kind: "released" as const }));
    expect(await (await ops()).releaseStale({ submissionId: a.id, by: "santi" }, settle, W)).toMatch(/not awaiting payment/);
    expect(settle).not.toHaveBeenCalled();
  });

  it("resolve-shortfall records who resolved it and why", async () => {
    const { reg } = await sharedParcel();
    const [{ id }] = await q(`INSERT INTO receipt_shortfalls (registration_id, amphora_return_id, order_id, sku, declared_qty, received_qty)
                              VALUES ($1::uuid, 'RET x', '100', 'SKU-1', 2, 1) RETURNING id`, [reg]);
    expect(await (await ops()).resolveShortfall(sys as any, { shortfallId: id, by: "santi", evidence: "customer kept one" }, W)).toMatch(/^resolved/);
    expect(await q(`SELECT resolved_by, resolution_evidence FROM receipt_shortfalls WHERE id = $1`, [id])).toEqual([
      { resolved_by: "santi", resolution_evidence: { note: "customer kept one" } },
    ]);
  });
});
