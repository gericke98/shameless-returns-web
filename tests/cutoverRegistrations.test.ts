import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { sys } from "./support/verified";

// F4-4a §6/§8 + rev 3: the cutover on PGlite fixtures of each prod shape —
// CORREOS (label), AMPHORA, SELF with an Amphora ticket and an order-level
// locator, an ancient row with no return identity, two Shopify returns in one
// Amphora record, and a manifest mismatch. Shopify and Amphora are fakes
// injected as providers; the legacy terms are a fixed price (tested on their
// own). Real SQL for everything else (every migration through 0018).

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
vi.mock("@/lib/settlement/legacyTerms", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/legacyTerms")>();
  return {
    ...actual,
    legacyTerms: async (_order: unknown, basket: any[]) => ({
      ok: true,
      terms: {
        tender: basket[0].credit ? "credit" : "refund",
        agreement: {
          returnLegCents: 500, outboundLegCents: 0, chargedFeeCents: 500, returnedValueCents: 5000 * basket.length,
          replacementValueCents: 0, netCents: 5000 * basket.length - 500, stripeChargeCents: 0, waivedCents: 0,
          owedCents: 5000 * basket.length - 500, residualCents: 0,
        },
        lines: basket.map((r) => ({
          productsorder_id: r.id, shopify_line_item_id: `li-${r.id}`, fulfillment_line_item_id: `gid://shopify/FulfillmentLineItem/${r.id}`,
          return_line_item_id: r.return_line_item_id, quantity: r.quantity, action: r.action, new_variant_id: null,
          reason: null, notes: null, returned_cents: 5000, replacement_cents: 0, pay_cents: 4500, stripe_funded_cents: 0,
        })),
      },
    }),
  };
});

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const gid = (n: string) => `gid://shopify/Return/${n}`;
const rli = (id: number) => `gid://shopify/ReturnLineItem/${id}`;

// ── the fakes ────────────────────────────────────────────────────────────────
const world = {
  returns: {} as Record<string, Array<{ id: string; status: string; lines: Array<{ returnLineItemId: string; quantity: number; sku: string }> }>>,
  amphora: [] as any[],
  reads: 0,
  intents: {} as Record<string, any>,
};
const providers = {
  orderReturns: async (orderGid: string) => {
    world.reads += 1;
    return { ok: true as const, returns: world.returns[orderGid.split("/").pop()!] ?? [] };
  },
  amphoraByOrderNames: async (names: string[]) => world.amphora.filter((r) => names.includes(r.name)),
  amphoraByIds: async (ids: string[]) => world.amphora.filter((r) => ids.includes(r.id)),
  paymentIntent: async (id: string) =>
    world.intents[id] === "unreadable"
      ? { ok: false as const, error: "HTTP 500" }
      : world.intents[id]
        ? { ok: true as const, intent: world.intents[id] }
        : { ok: false as const, error: "No such payment_intent" },
};
const intent = (id: string, status = "succeeded") => ({
  id, status, amount: 500, amountReceived: status === "succeeded" ? 500 : 0, currency: "eur", created: 1759312800, metadata: { id: "x" },
});
const record = (id: string, orderId: string) => ({
  id, order_id: `SHP ${orderId}`, external_id: orderId, name: `#${orderId}`, internal_status: "RECEIVED", items: [],
});

const ATTEMPT_400 = "40040040-0400-4400-8400-000000000400";
const ATTEMPT_410 = "41041041-0410-4410-8410-000000000410";
async function order(
  id: string,
  over: { method?: string; locator?: string; carrier?: string; attempt?: string | null; verifiedBy?: string | null } = {}
) {
  await q(
    `INSERT INTO orders (id, order_number, return_method, locator, carrier, carrier_url, tracking_submission_id,
                         tracking_submitted_at, tracking_verified_at, tracking_verified_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::uuid, CASE WHEN $4::text IS NULL THEN NULL ELSE '2026-10-01T10:00:00Z'::timestamptz END,
             CASE WHEN $8::text IS NULL THEN NULL ELSE '2026-10-02T10:00:00Z'::timestamptz END, $8)`,
    [id, `#${id}`, over.method ?? null, over.locator ?? null, over.carrier ?? null, over.locator ? "https://track" : null,
     over.attempt ?? null, over.verifiedBy ?? null]
  );
}
async function row(id: number, orderId: string, returnId: string | null) {
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
       action, confirmed, return_id, return_line_item_id, refunded, credit)
     VALUES ($1, $2, $3, 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, $4, $5, false, false)`,
    [id, orderId, `li-${id}`, returnId, returnId ? rli(id) : null]
  );
}
const manifestOf = (ids: number[]) => ids.map((id) => ({ returnLineItemId: rli(id), quantity: 1, sku: `SKU-${id}` }));

/** Each prod shape. */
async function fixtures() {
  // CORREOS: a label, no Amphora record.
  await order("200");
  await row(21, "200", gid("200"));
  await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('200', 'PQ200', 'x')`);
  // The customer was told about PQ200 (order-level notification evidence).
  await q(`UPDATE orders SET last_tracking_key = 'in_transit', last_tracking_locator = 'PQ200' WHERE id = '200'`);
  world.returns["200"] = [{ id: gid("200"), status: "OPEN", lines: manifestOf([21]) }];
  // AMPHORA, paid for at the portal: the order recorded ONE PaymentIntent (Q1).
  await order("300");
  await q(`UPDATE orders SET stripe_payment_intent = 'pi_300' WHERE id = '300'`);
  world.intents.pi_300 = intent("pi_300");
  await row(31, "300", gid("300"));
  world.returns["300"] = [{ id: gid("300"), status: "OPEN", lines: manifestOf([31]) }];
  // SELF: an Amphora ticket and the customer's tracking on the order —
  // verified (400), still under review (410), overridden by Amphora (420:
  // the webhook cleared the attempt id and verified as `amphora`).
  await order("400", { method: "SELF", locator: "TRK400", carrier: "NACEX", attempt: ATTEMPT_400, verifiedBy: "ops" });
  await row(41, "400", gid("400"));
  world.returns["400"] = [{ id: gid("400"), status: "OPEN", lines: manifestOf([41]) }];
  await order("410", { method: "SELF", locator: "TRK410", carrier: "DHL", attempt: ATTEMPT_410 });
  await row(411, "410", gid("410"));
  world.returns["410"] = [{ id: gid("410"), status: "OPEN", lines: manifestOf([411]) }];
  await order("420", { method: "SELF", locator: "TRK420", carrier: "UPS", attempt: null, verifiedBy: "amphora" });
  await row(421, "420", gid("420"));
  world.returns["420"] = [{ id: gid("420"), status: "OPEN", lines: manifestOf([421]) }];
  // Ancient: confirmed, no return identity at all.
  await order("500");
  await row(51, "500", null);
  // Two Shopify returns in ONE Amphora record.
  await order("600");
  await row(61, "600", gid("600a"));
  await row(62, "600", gid("600b"));
  world.returns["600"] = [
    { id: gid("600a"), status: "OPEN", lines: manifestOf([61]) },
    { id: gid("600b"), status: "OPEN", lines: manifestOf([62]) },
  ];
  // Manifest mismatch: Shopify lists a line no row of ours carries.
  await order("700");
  await row(71, "700", gid("700"));
  world.returns["700"] = [{ id: gid("700"), status: "OPEN", lines: manifestOf([71, 79]) }];
  world.amphora = [
    record("RET 300", "300"), record("RET 400", "400"), record("RET 410", "410"), record("RET 420", "420"), record("RET 600", "600"),
  ];
}

const cutover = async (write: boolean) =>
  (await import("@/lib/parcels/cutover")).runCutover(sys as any, providers, { write });
const ops = () => import("@/lib/parcels/ops");

/** The operator's sheet: the suggestion taken, edited where a human must decide. */
async function operatorSheet(): Promise<string> {
  const { sheet, parseSheet, SHEET_COLUMNS } = await ops();
  const rows = parseSheet(await sheet());
  for (const r of rows) {
    r.parcel = r.order_id === "600" ? "600-1" : r.suggested_parcel;
    if (r.order_id === "600") {
      r.method = "AMPHORA";
      r.amphora_return_id = "RET 600";
    }
    if (["400", "410", "420"].includes(r.order_id)) r.method = "SELF";
    // No record and no label: the operator names the lane (no suggestion exists).
    if (r.order_id === "700") r.method = "CORREOS";
    // Q1 / F4: every other legacy submission took no portal payment (the
    // order recorded no PaymentIntent): the operator says so on its row.
    if (r.subject_kind === "submission" && !r.payment) r.payment = "free";
  }
  return [SHEET_COLUMNS.join(","), ...rows.map((r) => SHEET_COLUMNS.map((c) => r[c]).join(","))].join("\n") + "\n";
}

/** Everything the cutover writes, for the twice-identical check. */
const state = async () => ({
  evidence: await q(`SELECT subject_kind, subject_id, payload FROM cutover_evidence ORDER BY subject_kind, subject_id`),
  registrations: await q(`SELECT order_id, origin, state, amphora_return_id, locator, carrier FROM parcel_registrations ORDER BY order_id, amphora_return_id`),
  links: await q(`SELECT order_id, shopify_return_id, decided_by FROM registration_links ORDER BY order_id, shopify_return_id`),
  lines: await q(`SELECT order_id, productsorder_id, sku, quantity FROM parcel_lines ORDER BY productsorder_id`),
  submissions: await q(`SELECT order_id, state, provenance FROM return_submissions ORDER BY order_id`),
  shipments: await q(`SELECT order_id, method FROM return_shipments ORDER BY order_id`),
  snapshots: await q(`SELECT order_id, order_columns FROM order_return_snapshots ORDER BY order_id`),
  attempts: await q(`SELECT t.id, t.locator, t.carrier, t.source, t.state, t.decided_by, t.submitted_at, t.decided_at
                       FROM tracking_attempts t ORDER BY t.locator`),
  labels: await q(`SELECT id, registration_id IS NOT NULL AS bound FROM return_labels ORDER BY id`),
});

/** The full cutover to a state where every postcondition holds. */
async function cutOver() {
  await cutover(true); // evidence first (the sheet reads it)
  // F4: two passes — the parcels (and their legacy submissions) first, then
  // the sheet lists each submission and its payment is decided by its id.
  await (await ops()).decide(sys as any, await operatorSheet(), "santi", { write: true });
  const decided = await (await ops()).decide(sys as any, await operatorSheet(), "santi", { write: true });
  await (await ops()).disposeRow(sys as any, { productsorderId: 51, disposition: "not-a-return", by: "santi", evidence: "2023 order, never shipped" }, { write: true });
  await (await ops()).disposeRow(sys as any, { productsorderId: 71, disposition: "paid-outside", by: "santi", evidence: "refunded in admin 2025-03" }, { write: true });
  await (await ops()).disposeSubject(sys as any, { orderId: "700", kind: "shopify_return", subjectId: gid("700"), disposition: "historical-settled", by: "santi", evidence: "closed by hand" }, { write: true });
  return { decided, report: await cutover(true) };
}

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  world.returns = {};
  world.amphora = [];
  world.reads = 0;
  world.intents = {};
  await fixtures();
});

describe("cutover-registrations — dry run", () => {
  it("reads every order, lists what blocks, and writes nothing", async () => {
    const report = await cutover(false);
    expect(report.orders).toBe(8);
    expect(world.reads).toBe(8);
    expect(report.ok).toBe(false);
    expect(report.postconditions.a.map((r: any) => Number(r.id)).sort((x: number, y: number) => x - y)).toEqual([21, 31, 41, 51, 61, 62, 71, 411, 421]);
    expect(await q(`SELECT count(*)::int AS n FROM cutover_evidence`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 0 }]);
  });
});

describe("cutover-registrations — the decided cutover", () => {
  it("every shape ends in a parcel or a disposition, and every postcondition holds", async () => {
    const { decided, report } = await cutOver();
    expect(decided.map((d) => [d.parcel, d.result.split(" ")[0]])).toEqual([
      ["200-1", "recorded"],
      ["300-1", "recorded"],
      ["400-1", "recorded"],
      ["410-1", "recorded"],
      ["420-1", "recorded"],
      ["600-1", "recorded"],
      ["700-1", `held:manifest-mismatch:${gid("700")}:${rli(79)}:0-rows`],
    ]);
    expect(report.postconditions).toEqual({ a: [], b: [], c: [], d: [], e: [], f: [], g: [], h: [], i: [], j: [], k: [] });
    expect(report.ok).toBe(true);

    const s = await state();
    // Two Shopify returns, ONE parcel (one Amphora record), two submissions.
    expect(s.registrations.filter((r: any) => r.order_id === "600")).toEqual([
      { order_id: "600", origin: "legacy", state: "live", amphora_return_id: "RET 600", locator: null, carrier: null },
    ]);
    expect(s.links.filter((l: any) => l.order_id === "600")).toHaveLength(2);
    // CORREOS: the label is bound and the locator/carrier come from the label (R3-4).
    expect(s.registrations.find((r: any) => r.order_id === "200")).toMatchObject({ locator: "PQ200", carrier: "CORREOS" });
    expect(s.labels).toEqual([{ id: expect.any(Number), bound: true }]);
    // SELF (Codex F8): each order's tracking became an attempt on its SELF
    // shipment keeping the recorded id, state, stamps and source; only the
    // Amphora override (no id recorded) gets a minted id.
    const at = (iso: string) => new Date(iso);
    expect(s.attempts).toEqual([
      { id: ATTEMPT_400, locator: "TRK400", carrier: "NACEX", source: "legacy_order", state: "verified", decided_by: "ops",
        submitted_at: at("2026-10-01T10:00:00Z"), decided_at: at("2026-10-02T10:00:00Z") },
      { id: ATTEMPT_410, locator: "TRK410", carrier: "DHL", source: "legacy_order", state: "submitted", decided_by: null,
        submitted_at: at("2026-10-01T10:00:00Z"), decided_at: null },
      { id: expect.any(String), locator: "TRK420", carrier: "UPS", source: "amphora_override", state: "verified", decided_by: "amphora",
        submitted_at: at("2026-10-01T10:00:00Z"), decided_at: at("2026-10-02T10:00:00Z") },
    ]);
    // Q4/R8: notification history is bound by the operator's sheet (the
    // prefilled `notification` confirmation they kept), never by a locator.
    const [reg200] = await q(`SELECT id FROM parcel_registrations WHERE order_id = '200'`);
    expect(await q(`SELECT order_id, registration_id, key, locator, bound_by FROM notification_history ORDER BY order_id`)).toEqual([
      { order_id: "200", registration_id: reg200.id, key: "in_transit", locator: "PQ200", bound_by: "santi" },
    ]);
    // The SELF parcels take the carrier from the Amphora read; Amphora's record carries none here.
    expect(s.registrations.find((r: any) => r.order_id === "400")).toMatchObject({ amphora_return_id: "RET 400" });
  });

  it("Codex F16: history copied once a parcel with that locator exists is still unbound", async () => {
    await cutOver();
    await q(`DELETE FROM notification_history`);
    await (await import("@/lib/parcels/cutover")).snapshotOrders(sys as any, ["200"]);
    expect(await q(`SELECT registration_id, locator FROM notification_history`)).toEqual([{ registration_id: null, locator: "PQ200" }]);
  });

  it("Q1: the portal payment is bound from Stripe's read by id; the free ones are evidenced; (j) holds", async () => {
    await cutOver();
    expect(await q(`SELECT order_columns ->> 'stripe_payment_intent' AS pi FROM order_return_snapshots WHERE order_id = '300'`))
      .toEqual([{ pi: "pi_300" }]);
    expect(await q(`SELECT order_id, stripe_payment_intent, provenance, evidence -> 'stripe' ->> 'status' AS status FROM order_payments`))
      .toEqual([{ order_id: "300", stripe_payment_intent: "pi_300", provenance: "legacy_evidence", status: "succeeded" }]);
    expect(await q(`SELECT s.order_id, s.payment_provenance, p.stripe_payment_intent, s.payment_bound_by,
                           s.payment_evidence ->> 'decision' AS decision
                      FROM return_submissions s LEFT JOIN order_payments p ON p.id = s.payment_id ORDER BY s.order_id, s.id`)).toEqual([
      { order_id: "200", payment_provenance: "free", stripe_payment_intent: null, payment_bound_by: "santi", decision: "free" },
      { order_id: "300", payment_provenance: "paid", stripe_payment_intent: "pi_300", payment_bound_by: "santi", decision: "paid" },
      { order_id: "400", payment_provenance: "free", stripe_payment_intent: null, payment_bound_by: "santi", decision: "free" },
      { order_id: "410", payment_provenance: "free", stripe_payment_intent: null, payment_bound_by: "santi", decision: "free" },
      { order_id: "420", payment_provenance: "free", stripe_payment_intent: null, payment_bound_by: "santi", decision: "free" },
      { order_id: "600", payment_provenance: "free", stripe_payment_intent: null, payment_bound_by: "santi", decision: "free" },
      { order_id: "600", payment_provenance: "free", stripe_payment_intent: null, payment_bound_by: "santi", decision: "free" },
    ]);
    expect((await cutover(true)).opsItems.unboundPayments).toEqual([]);
  });

  it("Q1 / F4: the `payment` column is prefilled only on the submission row of an order with one legacy submission and one Stripe payment", async () => {
    world.intents.pi_600 = intent("pi_600");
    await q(`UPDATE orders SET stripe_payment_intent = 'pi_600' WHERE id = '600'`);
    await cutover(true);
    const { sheet, parseSheet, decide } = await ops();
    // Before any parcel is recorded there are no submissions: no payment cell at all.
    expect(parseSheet(await sheet()).every((r) => r.payment === "" && r.subject_kind !== "submission")).toBe(true);
    await decide(sys as any, await operatorSheet(), "santi", { write: true });
    const rows = parseSheet(await sheet());
    const pay = (o: string) => rows.filter((r) => r.order_id === o && r.subject_kind === "submission").map((r) => r.payment);
    expect(pay("300")).toEqual(["pi_300"]);
    expect(pay("600")).toEqual(["", ""]); // two submissions: a human binds each
    expect(pay("200")).toEqual([""]); // no PaymentIntent: nothing to suggest
    expect(rows.filter((r) => r.subject_kind !== "submission").every((r) => r.payment === "")).toBe(true);
    // Each submission row names a real legacy submission, suggested into its return's parcel.
    const subs = await q(`SELECT id::text FROM return_submissions WHERE order_id = '300'`);
    expect(rows.filter((r) => r.order_id === "300" && r.subject_kind === "submission").map((r) => [r.subject_id, r.suggested_parcel]))
      .toEqual([[subs[0].id, "300-1"]]);
  });

  it("Codex F4 repro: refund and credit submissions sharing one registration and Shopify return each get their own binding", async () => {
    await cutover(true);
    const { decide, sheet, parseSheet, SHEET_COLUMNS } = await ops();
    await decide(sys as any, await operatorSheet(), "santi", { write: true });
    // Legacy reconstruction's mixed tender: a second (credit) submission in 300's return and registration.
    const [a] = await q(`SELECT s.id, k.registration_id, k.shopify_return_id FROM return_submissions s
                           JOIN registration_links k ON k.submission_id = s.id WHERE s.order_id = '300'`);
    const [b] = await q(
      `INSERT INTO return_submissions (email_locale, email_locale_basis, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, accepted_at)
       SELECT 'es', 'request', order_id, state, provenance, 'credit', return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, accepted_at FROM return_submissions WHERE id = $1 RETURNING id`,
      [a.id]
    );
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
             SELECT registration_id, $2, order_id, shopify_return_id, decided_by, decision_id FROM registration_links WHERE submission_id = $1`,
      [a.id, b.id]);
    const rows = parseSheet(await sheet()).filter((r) => r.order_id === "300");
    for (const r of rows) {
      r.parcel = r.suggested_parcel;
      if (r.subject_kind === "submission") r.payment = r.subject_id === a.id ? "pi_300" : "free";
    }
    expect(rows.filter((r) => r.subject_kind === "submission").map((r) => r.subject_id).sort()).toEqual([a.id, b.id].sort());
    const csv = [SHEET_COLUMNS.join(","), ...rows.map((r) => SHEET_COLUMNS.map((c) => r[c]).join(","))].join("\n") + "\n";
    const [out] = await decide(sys as any, csv, "santi", { write: true });
    expect(out.result).toContain(`payment ${a.id}: paid pi_300`);
    expect(out.result).toContain(`payment ${b.id}: free`);
    expect(await q(`SELECT s.tender, s.payment_provenance, p.stripe_payment_intent FROM return_submissions s
                      LEFT JOIN order_payments p ON p.id = s.payment_id WHERE s.order_id = '300' ORDER BY s.tender`)).toEqual([
      { tender: "credit", payment_provenance: "free", stripe_payment_intent: null },
      { tender: "refund", payment_provenance: "paid", stripe_payment_intent: "pi_300" },
    ]);
  });

  it("F4: a submission row that is not a legacy submission of the parcel's returns is refused", async () => {
    await cutover(true);
    const { decide, sheet, parseSheet, SHEET_COLUMNS } = await ops();
    await decide(sys as any, await operatorSheet(), "santi", { write: true });
    const [foreign] = await q(`SELECT id FROM return_submissions WHERE order_id = '200'`);
    const rows = parseSheet(await sheet()).filter((r) => r.order_id === "300");
    for (const r of rows) {
      r.parcel = r.suggested_parcel;
      if (r.subject_kind === "submission") Object.assign(r, { subject_id: foreign.id, payment: "free" });
    }
    const csv = [SHEET_COLUMNS.join(","), ...rows.map((r) => SHEET_COLUMNS.map((c) => r[c]).join(","))].join("\n") + "\n";
    expect((await decide(sys as any, csv, "santi", { write: true }))[0].result).toMatch(/^refused: submission .* is not a legacy submission/);
    expect(await q(`SELECT payment_provenance FROM return_submissions WHERE id = $1`, [foreign.id])).toEqual([{ payment_provenance: null }]);
  });

  it("Q1: a payment that is not this order's succeeded Stripe read is refused and writes nothing", async () => {
    await cutover(true);
    const { decide, parseSheet, SHEET_COLUMNS } = await ops();
    const csv = (rs: Array<Record<string, string>>) => [SHEET_COLUMNS.join(","), ...rs.map((r) => SHEET_COLUMNS.map((c) => r[c]).join(","))].join("\n") + "\n";
    // On a Shopify return row a payment is refused outright (F4: it is decided per submission).
    const onReturn = parseSheet(await operatorSheet()).filter((r) => r.order_id === "300");
    onReturn.forEach((r) => r.subject_kind === "shopify_return" && (r.payment = "pi_300"));
    expect((await decide(sys as any, csv(onReturn), "santi", { write: true }))[0].result).toMatch(/^refused: payment on a shopify_return row/);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 0 }]);
    await decide(sys as any, csv(parseSheet(await operatorSheet()).filter((r) => r.order_id === "300")), "santi", { write: true });
    const rows = parseSheet(await operatorSheet()).filter((r) => r.order_id === "300");
    const [sub300] = await q(`SELECT id FROM return_submissions WHERE order_id = '300'`);
    rows.forEach((r) => r.subject_kind === "submission" && (r.payment = "pi_other"));
    expect((await decide(sys as any, csv(rows), "santi", { write: true }))[0].result).toMatch(/^refused: payment pi_other is not a Stripe payment read/);
    // Read, but not succeeded: the parcel is recorded, the binding refused.
    await q(`UPDATE cutover_evidence SET payload = jsonb_set(payload, '{status}', '"canceled"') WHERE subject_id = 'pi_300'`);
    rows.forEach((r) => r.subject_kind === "submission" && (r.payment = "pi_300"));
    expect((await decide(sys as any, csv(rows), "santi", { write: true }))[0].result)
      .toMatch(new RegExp(`^recorded .*; payment ${sub300.id}: refused: payment-no-succeeded-stripe-evidence:pi_300`));
    expect(await q(`SELECT count(*)::int AS n FROM order_payments`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT payment_provenance FROM return_submissions WHERE order_id = '300'`)).toEqual([{ payment_provenance: null }]);
    expect((await cutover(true)).postconditions.j).toContainEqual(expect.objectContaining({ problem: "paid-state submission with no payment and not free" }));
  });

  it("Q1: an unreadable PaymentIntent stops the census (no partial evidence)", async () => {
    world.intents.pi_300 = "unreadable";
    await expect(cutover(true)).rejects.toThrow(/Stripe PaymentIntent pi_300 unreadable/);
    expect(await q(`SELECT count(*)::int AS n FROM cutover_evidence`)).toEqual([{ n: 0 }]);
  });

  it("Q1: a succeeded payment no submission owns is an ops item", async () => {
    world.intents.pi_400 = intent("pi_400");
    await q(`UPDATE orders SET stripe_payment_intent = 'pi_400' WHERE id = '400'`);
    await cutover(true);
    // The operator decides 400's submission took no portal payment (the prefill is a suggestion).
    const { decide, parseSheet, SHEET_COLUMNS } = await ops();
    await decide(sys as any, await operatorSheet(), "santi", { write: true });
    const rows = parseSheet(await operatorSheet()).map((r) => (r.order_id === "400" && r.subject_kind === "submission" ? { ...r, payment: "free" } : r));
    await decide(sys as any, [SHEET_COLUMNS.join(","), ...rows.map((r) => SHEET_COLUMNS.map((c) => (r as any)[c]).join(","))].join("\n") + "\n", "santi", { write: true });
    expect(await q(`SELECT payment_provenance FROM return_submissions WHERE order_id = '400'`)).toEqual([{ payment_provenance: "free" }]);
    expect((await cutover(true)).opsItems.unboundPayments).toEqual([
      { order_id: "400", stripe_payment_intent: "pi_400", amount: "500", currency: "eur" },
    ]);
  });

  it("Q4: a mapped key bound by a human is ONE historical effect with the mapped key", async () => {
    await cutOver();
    const [reg] = await q(`SELECT id FROM parcel_registrations WHERE order_id = '200'`);
    expect(await q(`SELECT registration_id, order_id, kind, command_key, state, claim_token, dispatched_at,
                           evidence ->> 'legacy_key' AS legacy_key, evidence ->> 'locator' AS locator
                      FROM shipment_effects WHERE registration_id IS NOT NULL`)).toEqual([
      { registration_id: reg.id, order_id: "200", kind: "notify", command_key: "milestone:in_transit", state: "historical",
        claim_token: null, dispatched_at: null, legacy_key: "in_transit", locator: "PQ200" },
    ]);
    // Idempotent: binding again is a no-op.
    const { bindNotificationHistory } = await import("@/lib/parcels/cutover");
    expect(await bindNotificationHistory(sys as any, { orderId: "200", registrationId: reg.id, key: "in_transit", by: "santi" }))
      .toBe("bound (milestone:in_transit historical)");
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE registration_id IS NOT NULL`)).toEqual([{ n: 1 }]);
  });

  it("Q4: the legacy map is explicit and total over the old vocabulary", async () => {
    const { LEGACY_TRACKING_KEYS } = await import("@/lib/parcels/cutover");
    expect(LEGACY_TRACKING_KEYS).toEqual({
      accepted: { kind: "journey", milestone: "collection" },
      in_transit: { kind: "journey", milestone: "in_transit" },
      received: { kind: "journey", milestone: "received" },
      problem: { kind: "incident" },
    });
  });

  it("Q4: `problem` becomes the registration's incident at its current fact_version", async () => {
    await q(`UPDATE orders SET last_tracking_key = 'problem' WHERE id = '200'`);
    await cutOver();
    expect(await q(`SELECT command_key, state FROM shipment_effects WHERE registration_id IS NOT NULL`)).toEqual([
      { command_key: "incident:0", state: "historical" },
    ]);
  });

  it("Q4: an unmapped key is bound raw (no effect) and listed; unbound history is listed; nudge-only stays raw", async () => {
    await q(`UPDATE orders SET last_tracking_key = 'devuelto' WHERE id = '200'`);
    await q(`UPDATE orders SET last_tracking_key = 'received', last_tracking_locator = 'X' WHERE id = '300'`);
    await q(`UPDATE orders SET tracking_nudge_stage = 1 WHERE id = '400'`);
    await cutover(true);
    const { decide, sheet, parseSheet, SHEET_COLUMNS } = await ops();
    // 300's prefilled confirmation is cleared by the operator: left unbound.
    const rows = parseSheet(await operatorSheet()).map((r) => (r.order_id === "300" ? { ...r, notification: "" } : r));
    expect(parseSheet(await sheet()).filter((r) => r.order_id === "300").map((r) => r.notification)).toEqual(["received", "received"]);
    await decide(sys as any, [SHEET_COLUMNS.join(","), ...rows.map((r) => SHEET_COLUMNS.map((c) => (r as any)[c]).join(","))].join("\n") + "\n", "santi", { write: true });
    const report = await cutover(true);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE registration_id IS NOT NULL`)).toEqual([{ n: 0 }]);
    expect(report.opsItems.unmappedHistory).toEqual([
      { order_id: "200", key: "devuelto", locator: "PQ200", registration_id: expect.any(String) },
    ]);
    expect(report.opsItems.unboundHistory).toEqual([{ order_id: "300", key: "received", locator: "X" }]);
    // 400's nudge-only row is evidence, not an item.
    expect(await q(`SELECT key, nudge_stage FROM notification_history WHERE order_id = '400'`)).toEqual([{ key: null, nudge_stage: 1 }]);
  });

  it("Q4: history bound to one parcel cannot be bound to another of the order", async () => {
    await cutOver();
    const [d] = await q(`INSERT INTO parcel_decisions (order_id, payload, decided_by, evidence) VALUES ('200', '{"kind":"test"}', 'santi', '{}') RETURNING id`);
    const [other] = await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, order_id, origin, state, decision_id) VALUES ('es', 'order-record', '200', 'legacy', 'live', $1) RETURNING id`, [d.id]);
    const { bindNotificationHistory } = await import("@/lib/parcels/cutover");
    expect(await bindNotificationHistory(sys as any, { orderId: "200", registrationId: other.id, key: "in_transit", by: "bea" }))
      .toBe("refused: history-not-bindable:200");
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE registration_id = $1`, [other.id])).toEqual([{ n: 0 }]);
  });

  it("A3: a legacy SELF return submitted with no tracking is an ops item, nothing sent", async () => {
    await q(`UPDATE orders SET locator = NULL, carrier = NULL, carrier_url = NULL, tracking_submission_id = NULL, tracking_submitted_at = NULL,
                               tracking_verified_at = NULL, tracking_verified_by = NULL, return_submitted_at = '2026-09-30T08:00:00Z'
              WHERE id = '420'`);
    await q(`UPDATE orders SET return_submitted_at = '2026-09-30T08:00:00Z' WHERE id IN ('400', '410')`);
    // 400 never stamped tracking_submitted_at, but its tracking IS recorded (an attempt from its verification): not awaiting.
    await q(`UPDATE orders SET tracking_submitted_at = NULL WHERE id = '400'`);
    const { report } = await cutOver();
    const [sub] = await q(`SELECT id FROM return_submissions WHERE order_id = '420'`);
    expect(report.opsItems.legacySelfAwaitingTracking).toEqual([
      expect.objectContaining({ order_id: "420", submission_id: sub.id, nudge_stage: "0" }),
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE kind = 'notify'`)).toEqual([{ n: 1 }]); // 200's historical only
  });

  it("--write twice is identical", async () => {
    await cutOver();
    const first = await state();
    const again = await cutover(true);
    expect(again.evidenceWritten).toBe(0);
    // The one undecidable decision (manifest mismatch) is retried and held again; nothing new is written.
    expect(again.decisions.map((d) => d.outcome)).toEqual([`held:manifest-mismatch:${gid("700")}:${rli(79)}:0-rows`]);
    expect(await state()).toEqual(first);
  });
});

describe("cutover-registrations — each postcondition fails on its seeded violation", () => {
  const failsOn = async (letter: string) => {
    const report = await cutover(true);
    expect(report.ok).toBe(false);
    expect(report.postconditions[letter].length).toBeGreaterThan(0);
  };
  beforeEach(async () => {
    expect((await cutOver()).report.ok).toBe(true);
  });

  it("(a) a confirmed unrefunded row with no terminal state", async () => {
    await row(22, "200", null);
    await failsOn("a");
  });

  it("(b) a live submission with an unsettled line and no shipment", async () => {
    await row(23, "200", null);
    await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
               charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
               owed_cents, residual_cents, accepted_at)
             VALUES ('es', 'request', '44444444-4444-4444-8444-000000000001', '200', 'accepted', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 5000, 0, 5000, 0, 0, 5000, 0, now())`);
    await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action,
               returned_cents, replacement_cents, pay_cents, stripe_funded_cents)
             VALUES ('44444444-4444-4444-8444-000000000001', 'accepted', 23, 'li-23', 1, 'DEVOLUCIÓN', 5000, 0, 5000, 0)`);
    await failsOn("b");
  });

  it("(c) a manifest line missing from its parcel", async () => {
    await q(`DELETE FROM parcel_lines WHERE productsorder_id = 31`);
    await failsOn("c");
  });

  it("(c) a discovered Amphora record in no registration", async () => {
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('300', 'amphora_record', 'RET 999', '{}')`);
    await failsOn("c");
  });

  it("(c) Codex F7: a manifest line with NO local row, on a linked return, is found", async () => {
    await q(`UPDATE cutover_evidence SET payload = jsonb_set(payload, '{lines}', payload -> 'lines' || $1::jsonb)
              WHERE subject_kind = 'shopify_return' AND subject_id = $2`,
      [JSON.stringify([{ returnLineItemId: rli(39), quantity: 1, sku: "SKU-39" }]), gid("300")]);
    const report = await cutover(true);
    expect(report.postconditions.c).toContainEqual(expect.objectContaining({ problem: "manifest line with 0 local rows", detail: rli(39) }));
  });

  it("(c) Codex F7: a manifest line in the WRONG registration (not the one linked to its return) is found", async () => {
    // Move row 31's parcel line to order 300's... there is one parcel per order:
    // fake a second live parcel of order 300 and put the line there.
    await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin, state) VALUES ('es', 'order-record', '99999999-9999-4999-8999-999999999999', '300', 'legacy', 'live')`)
      .catch(async () => {
        const [d] = await q(`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
                             VALUES (gen_random_uuid(), '300', '{"kind":"test"}', 'santi', '{}') RETURNING id`);
        await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin, state, decision_id)
                 VALUES ('es', 'order-record', '99999999-9999-4999-8999-999999999999', '300', 'legacy', 'live', $1)`, [d.id]);
      });
    await q(`UPDATE parcel_lines SET registration_id = '99999999-9999-4999-8999-999999999999', submission_id = NULL WHERE productsorder_id = 31`);
    const report = await cutover(true);
    expect(report.postconditions.c).toContainEqual(expect.objectContaining({ problem: "manifest line not in its return's registration", detail: rli(31) }));
  });

  it("(c) Codex F7: a return in a registration AND disposed is not exactly one", async () => {
    await (await ops()).disposeSubject(sys as any, { orderId: "300", kind: "shopify_return", subjectId: gid("300"), disposition: "duplicate-record", by: "santi", evidence: "x" }, { write: true });
    const report = await cutover(true);
    expect(report.postconditions.c).toContainEqual(expect.objectContaining({ problem: "shopify return: 1 registrations + 1 dispositions", subject: gid("300") }));
  });

  it("(d) a parcel line whose owner is not the live submission holding the row", async () => {
    await q(`UPDATE parcel_lines SET submission_id = NULL WHERE productsorder_id = 31`);
    await failsOn("d");
  });

  it("(e) an AMPHORA parcel with no Amphora id and not awaiting registration", async () => {
    await q(`UPDATE parcel_registrations SET amphora_return_id = NULL WHERE order_id = '300'`);
    await failsOn("e");
  });

  it("(e) a pre-registered CORREOS parcel (a planned amphora_create effect) with no Amphora id", async () => {
    const [sh] = await q(`SELECT sh.id FROM return_shipments sh WHERE sh.order_id = '200'`);
    await q(`INSERT INTO shipment_effects (shipment_id, kind, seq) VALUES ($1, 'amphora_create', 1)`, [sh.id]);
    await failsOn("e");
  });

  it("(f) an open shortfall bound to no parcel", async () => {
    // Only a case that predates 0018 can be unbound (the CHECK refuses new ones): seed one as it was.
    await q(`ALTER TABLE receipt_shortfalls DROP CONSTRAINT receipt_shortfalls_open_bound`);
    await q(`INSERT INTO receipt_shortfalls (amphora_return_id, order_id, sku, declared_qty, received_qty) VALUES ('RET 0', '300', 'S', 1, 0)`);
    await q(`ALTER TABLE receipt_shortfalls ADD CONSTRAINT receipt_shortfalls_open_bound
               CHECK (resolved_at IS NOT NULL OR registration_id IS NOT NULL) NOT VALID`);
    await failsOn("f");
  });

  it("(g) an order with return state and no snapshot", async () => {
    await order("800");
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('800', 'PQ800', 'x')`);
    // The census reads it but this run is a dry run of the snapshot: read-only check.
    const report = await cutover(false);
    expect(report.postconditions.g.length).toBeGreaterThan(0);
  });

  it("(h) an unresolved reconciliation op on a row with no other terminal state", async () => {
    await row(24, "200", null);
    await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
               charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
               owed_cents, residual_cents, accepted_at)
             VALUES ('es', 'request', '55555555-5555-4555-8555-000000000001', '200', 'reconciled', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 5000, 0, 5000, 0, 0, 5000, 0, now())`);
    await q(`INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
             VALUES (gen_random_uuid(), '55555555-5555-4555-8555-000000000001', 'process_refund', 'money:h', '{24}', '{}', 'unresolved')`);
    await failsOn("h");
  });

  it("(j) a submission in a paid state with no payment and not free", async () => {
    await q(`UPDATE return_submissions SET payment_provenance = NULL, payment_bound_by = NULL, payment_evidence = NULL WHERE order_id = '400'`);
    await failsOn("j");
  });

  it("(j) a frozen PaymentIntent with no Stripe evidence", async () => {
    // (A rerun would read Stripe again and store it: check the database as it stands.)
    await q(`DELETE FROM cutover_evidence WHERE subject_kind = 'stripe_payment'`);
    const { checkPostconditions } = await import("@/lib/parcels/cutover");
    expect((await checkPostconditions()).j).toEqual([{ problem: "snapshot PaymentIntent with no Stripe evidence", id: "300" }]);
  });

  it("(i) Codex F3: a done exchange's residual is enumerated from the database, classified, and must be decided", async () => {
    // €100 back, a €60 replacement shipped and recorded done by the
    // reconciliation: settled, unowned — no other population lists it.
    await q(`INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
               action, confirmed, return_id, return_line_item_id, refunded, credit)
             VALUES (25, '200', 'li-25', 'p', 't', 'M', 'v', '100.00', 1, false, 'CAMBIO', true, $1, $2, true, false)`, [gid("200"), rli(25)]);
    await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
               charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
               owed_cents, residual_cents, accepted_at)
             VALUES ('es', 'request', '66666666-6666-4666-8666-000000000001', '200', 'reconciled', 'legacy', 'refund', 'LEGACY', 0, 0, 0, 10000, 6000, 4000, 0, 0, 0, 0, now())`);
    await q(`INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
             VALUES (gen_random_uuid(), '66666666-6666-4666-8666-000000000001', 'exchange_order', 'exchange:i', '{25}', '{}', 'done')`);
    // Unclassified: the census never saw it.
    let report = await cutover(true);
    expect(report.postconditions.i).toEqual([{ problem: "not classified", id: 25 }]);
    // The census (reconcile-legacy --population residual-census --write) finds €40 admissible.
    const { residualCensusPopulation } = await import("@/lib/settlement/reconcile");
    expect(residualCensusPopulation([{ productsorderId: 25 }, { productsorderId: 21 }], { owned: new Set([21]), disposed: new Set() }))
      .toEqual([{ productsorderId: 25 }]);
    const { recordResidualCensus } = await import("@/lib/parcels/cutover");
    await recordResidualCensus(sys as any, [{ productsorderId: 25, orderId: "200", admits: true, basis: "swap", capCents: 4000, cls: "paid", reason: null }], "santi");
    report = await cutover(true);
    expect(report.postconditions.i).toEqual([{ problem: "admitted residual undecided", id: 25 }]);
    // Decided: no payment, recorded with evidence.
    expect(await (await ops()).disposeRow(sys as any, { productsorderId: 25, disposition: "no-payment-decided", by: "santi", evidence: "customer agreed" }, { write: true }))
      .toMatch(/^disposed/);
    report = await cutover(true);
    expect(report.postconditions.i).toEqual([]);
  });
});
