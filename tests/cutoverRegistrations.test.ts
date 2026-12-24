import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, settlementDatabase } from "./support/settlementDb";
import { runbookMigrations } from "@/lib/cutover/runbook";
import { sys } from "./support/verified";
import { decisionOf, fileOf, rowDecision, publishedRun } from "./support/decisions";

// F4-4a §6/§8 + rev 3: the cutover on PGlite fixtures of each prod shape —
// CORREOS (label), AMPHORA, SELF with an Amphora ticket and an order-level
// locator, an ancient row with no return identity, two Shopify returns in one
// Amphora record, and a manifest mismatch. Shopify and Amphora are fakes
// injected as providers; every accepted legacy agreement exists before the
// cutover (Rev 6 R6-1: the import creates none). Real SQL for everything else.
//
// F4 cutover B6 (D1-A): each phase runs AT its own schema boundary, as the
// runbook runs it (lib/cutover/runbook.ts). Every test starts at drizzle/0018
// (the import phase), then moves the schema on with the runbook's own files:
// 0019–0023 before the payments phase and `registration-ops bind`, the rest
// before the final check.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let env = settlementDatabase({ through: "0018" });
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);
// The stock backfill's reads (after 0029): Amphora's stock and Shopify's SKUs, at their module boundaries.
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as any, reads: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));
vi.mock("@/lib/lifecycle/variantSkus", () => {
  const variantSkus = async (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, `SKU-${id.split("/").pop()}`]));
  // Rev 5 R5-2a: replacementsOf reads the typed form; a throw of the fake is the read failure.
  const readVariantSkus = async (ids: readonly string[]) => {
    try {
      return { ok: true as const, skus: await (variantSkus as any)(ids) };
    } catch (error: any) {
      return { ok: false as const, error: String(error?.message ?? error) };
    }
  };
  return { variantSkus, readVariantSkus };
});
// A residual approval's terms (lib/settlement/legacyTerms.ts approvedTerms) read the Shopify return by id.
vi.mock("@/lib/settlement/facts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/facts")>();
  return {
    ...actual,
    readReturnFacts: async (returnGid: string) => {
      const orderId = Object.keys(world.returns).find((o) => world.returns[o].some((r) => r.id === returnGid));
      if (!orderId) return { ok: false as const, error: "no such return" };
      const lines = world.returns[orderId].find((r) => r.id === returnGid)!.lines;
      return {
        ok: true as const,
        value: {
          returnGid, status: "OPEN", hasExchangeLineItems: false,
          returnLines: new Map(lines.map((l) => [l.returnLineItemId, { quantity: l.quantity, processedQuantity: l.quantity }])),
          reverseByFulfillment: new Map(),
          fulfillmentByReturnLine: new Map(lines.map((l) => [l.returnLineItemId, `gid://shopify/FulfillmentLineItem/${l.returnLineItemId.split("/").pop()}`])),
          orderGid: `gid://shopify/Order/${orderId}`, customerGid: null, presentment: null,
        },
      };
    },
  };
});
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

/**
 * Rev 7 B4: a full census run over the residual population now — `classified`
 * as given, every other row of it not admitting — recorded and PUBLISHED
 * through the real writer (its two-way coverage rule included).
 */
async function publishCensus(classified: import("@/lib/parcels/cutover").ResidualCensusRow[]) {
  const { residualPopulationRows, recordResidualCensusRun, publishResidualCensus } = await import("@/lib/parcels/cutover");
  const { censusFactsOf } = await import("./support/decisions");
  const given = new Map(classified.map((r) => [r.productsorderId, r]));
  const rows = [];
  for (const p of await residualPopulationRows()) {
    // The facts the census script states for the row (its own builder over the
    // row as persisted), plus whatever classification evidence the test gives.
    const g = given.get(p.productsorderId);
    const facts = await censusFactsOf(q, p.productsorderId, g?.facts ?? {});
    rows.push(g ? { ...g, facts } : { ...p, admits: false, basis: null, capCents: null, cls: "fixture", reason: "fixture", facts });
  }
  const run = await recordResidualCensusRun(sys as any, { operator: "santi", orderId: null }, rows);
  expect(await publishResidualCensus(sys as any, run)).toEqual({ ok: true });
  return run;
}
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
/**
 * Rev 6 R6-1: the import creates no submission. One accepted legacy agreement
 * per Shopify return, recorded BEFORE the cutover (lib/settlement/legacy.ts),
 * owns its rows; the recorded decision links it to its parcel. Written at the
 * 0018 boundary: its language and payment columns come with later migrations.
 */
async function legacySubmission(orderId: string, rows: number[], tender: "refund" | "credit" = "refund", method?: string) {
  const id = randomUUID();
  const n = rows.length;
  // Addendum A1: a submission's own lane. The legacy writer stores the order's
  // method as it stood at creation (main and F4 lib/settlement/legacyTerms.ts:
  // `order.returnMethod ?? "LEGACY"`); a test may give another, as when a
  // later submission overwrote the order's column (#314165).
  await q(
    `INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
       charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
       owed_cents, residual_cents, accepted_at)
     VALUES ($1, $2, 'accepted', 'legacy', $3, COALESCE($6::text, (SELECT return_method FROM orders WHERE id = $2), 'LEGACY'),
             500, 0, 500, $4, 0, $5, 0, 0, $5, 0, now())`,
    [id, orderId, tender, 5000 * n, 5000 * n - 500, method ?? null]
  );
  for (const po of rows) {
    await q(
      `INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity, action, new_variant_id,
         returned_cents, carried_cents, replacement_cents, pay_cents, stripe_funded_cents, fulfillment_line_item_id, return_line_item_id)
       SELECT $1, 'accepted', p.id, p.line_item, p.quantity, p.action, p.new_variant_id, 5000, 5000, 0, 4500, 0,
              'gid://shopify/FulfillmentLineItem/' || p.id, p.return_line_item_id FROM productsorder p WHERE p.id = $2`,
      [id, po]
    );
  }
  return id;
}
/** The accepted legacy agreements of the fixtures (500: no return identity; 700: unsettled, no agreement). */
async function agreements() {
  for (const [orderId, rows] of [["200", [21]], ["300", [31]], ["400", [41]], ["410", [411]], ["420", [421]], ["600", [61]], ["600", [62]]] as const) {
    await legacySubmission(orderId, [...rows]);
  }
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

/**
 * The import-evidence then import-record steps (after 0018, before 0019; Rev 5
 * R5-4): the capture, then the record from the captured evidence. One report:
 * the record's, with the capture's evidence counts.
 */
const cutover = async (write: boolean) => {
  const c = await import("@/lib/parcels/cutover");
  const imp = await c.runRegistrationImport(sys as any, providers, { write });
  const rec = await c.runRegistrationRecord(sys as any, { write });
  return { ...rec, evidenceRead: imp.evidenceRead, evidenceWritten: imp.evidenceWritten, capture: imp.capture, importOk: imp.ok };
};
/** The payments phase (after 0023). */
const payments = async (write: boolean) =>
  (await import("@/lib/parcels/cutover")).runPaymentEvidence(sys as any, providers, { write });
/** The final check (every migration applied). */
const final = async () => (await import("@/lib/parcels/cutover")).checkFinal();
const ops = () => import("@/lib/parcels/ops");

// Rev 7.1 changes 3 + 4: every terminal decision is a reviewed decision file
// through `dispose --decision` (lib/parcels/dispositions.ts).
const disposeFile = async (text: string, write = true) =>
  (await import("@/lib/parcels/dispositions")).dispose(sys as any, text, { write });
const disposeRow = async (po: number, disposition: string, extra: Parameters<typeof decisionOf>[2] = {}) =>
  (await disposeFile(fileOf(await rowDecision(env.pg as any, po, disposition, extra))))[0];
const subjectDecision = (orderId: string, kind: "shopify_return" | "amphora_record" | "label", subjectId: string, disposition: string,
  extra: Parameters<typeof decisionOf>[2] & { carried?: string[] } = {}) =>
  decisionOf(
    kind === "shopify_return"
      ? { kind, order_id: orderId, subject_id: subjectId }
      : { kind, order_id: orderId, subject_id: subjectId, carried_returns: extra.carried ?? [] },
    disposition,
    extra
  );
const disposeSubject = async (...args: Parameters<typeof subjectDecision>) => (await disposeFile(fileOf(subjectDecision(...args))))[0];
/** A notification decision names the mapped key the person reviewed. */
const notificationDecision = (orderId: string, key: string, extra: Parameters<typeof decisionOf>[2] = {}) =>
  decisionOf({ kind: "notification", order_id: orderId, key }, "unbindable", extra);

/** The runbook's migrations after 0018, applied to this test's database as far as `prefix`. */
const AFTER_0018 = runbookMigrations().slice(runbookMigrations().indexOf("0018_parcel_registrations.sql") + 1);
let applied = 0;
async function advanceThrough(prefix: string) {
  const upto = AFTER_0018.findIndex((f) => f.startsWith(prefix));
  if (upto < 0) throw new Error(`no migration ${prefix}`);
  await applyMigrations(env.pg, AFTER_0018.slice(applied, upto + 1));
  applied = Math.max(applied, upto + 1);
}
const lastMigration = () => AFTER_0018[AFTER_0018.length - 1].slice(0, 4);

/** Import: evidence, the operator's decisions, then every decision recorded by the historical import writer. */
async function decideAndImport() {
  await cutover(true); // evidence first (the sheet reads it)
  await publishCensus([]); // the residual-census step: the decide sheet is printed on it
  const decided = await (await ops()).decide(sys as any, await operatorSheet(), "santi", { write: true });
  const imported = await cutover(true);
  return { decided, imported };
}
/** On to 0023 and the payments phase's Stripe evidence. */
async function toPayments() {
  await advanceThrough("0023");
  return payments(true);
}
const csvOf = async (rows: Array<Record<string, string>>) => {
  const { SHEET_COLUMNS } = await ops();
  return [SHEET_COLUMNS.join(","), ...rows.map((r) => SHEET_COLUMNS.map((c) => (r as any)[c]).join(","))].join("\n") + "\n";
};

/** The sheet at this test's runbook boundary: `decide` before drizzle/0023, `bind` from it (the test's own schema state). */
const printSheet = async (order?: string) =>
  (await ops()).sheet({ stage: AFTER_0018.slice(0, applied).some((f) => f.startsWith("0023")) ? "bind" : "decide", order });

/**
 * Addendum S2: how the person groups the S2 fixture orders' subjects (by stable
 * ids: each parcel's decision id is its lead return's line id).
 *   900  #314165's shape: ONE Amphora parcel carrying both returns.
 *   910  a SELF return (own tracking) and a later AMPHORA return: two parcels.
 *   920  two SELF returns in one SELF parcel.
 */
const S2_GROUPING: Record<string, (r: Record<string, string>) => { parcel: string; method: string; amphora: string; lead: string }> = {
  "900": () => ({ parcel: "900-1", method: "AMPHORA", amphora: "SHP 900", lead: gid("900a") }),
  "910": (r) =>
    r.subject_id === gid("910a") || r.subject_id === "RET 911"
      ? { parcel: "910-S", method: "SELF", amphora: "RET 911", lead: gid("910a") }
      : { parcel: "910-A", method: "AMPHORA", amphora: "RET 910", lead: gid("910b") },
  "920": () => ({ parcel: "920-1", method: "SELF", amphora: "", lead: gid("920a") }),
};

/** Addendum A4: a person's decision differing from the suggestion, set by one test (cleared after each). */
const S2_DECIDED: Record<string, (r: Record<string, string>) => { parcel: string; method: string; amphora: string; lead: string }> = {};

/** The operator's sheet: the suggestion taken, edited where a human must decide. */
async function operatorSheet(): Promise<string> {
  const { sheet, parseSheet, SHEET_COLUMNS } = await ops();
  const rows = parseSheet(await printSheet());
  // The operator groups 600's two returns into one parcel: ONE of the issued decision ids names it.
  const merged = rows.find((r) => r.order_id === "600" && r.subject_kind === "shopify_return")?.decision_id ?? "";
  for (const r of rows) {
    if (r.subject_kind === "row") continue; // facts, not subjects (Rev 7 B5)
    r.parcel = r.order_id === "600" ? "600-1" : r.suggested_parcel;
    if (r.order_id === "600" && r.subject_kind !== "submission") r.decision_id = merged;
    if (r.order_id === "600") {
      r.method = "AMPHORA";
      r.amphora_return_id = "RET 600";
    }
    if (["400", "410", "420"].includes(r.order_id)) r.method = "SELF";
    // Addendum S2 fixtures (present only in their own tests), each grouped by the person by its stable ids.
    const group = S2_DECIDED[r.order_id] ?? S2_GROUPING[r.order_id];
    if (group && r.subject_kind !== "submission") {
      const parcel = group(r);
      r.parcel = parcel.parcel;
      r.method = parcel.method;
      r.amphora_return_id = parcel.amphora;
      r.decision_id = rows.find((x) => x.order_id === r.order_id && x.subject_kind === "shopify_return" && x.subject_id === parcel.lead)!.decision_id;
    }
    // No record and no label: the operator names the parcel and its lane (F-R5-3: the sheet
    // suggests nothing decide would refuse — here `method (none)`).
    if (r.order_id === "700" && r.subject_kind !== "submission") {
      r.parcel = "700-1";
      r.method = "CORREOS";
    }
    // R1 round 2 (P1-1): the operator ACCEPTS the suggestions by copying them
    // into the decision columns (bind never reads a suggestion).
    if (!r.notification && r.suggested_notification) r.notification = r.suggested_notification;
    if (r.subject_kind === "submission" && !r.payment && r.suggested_payment) r.payment = r.suggested_payment;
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

/**
 * The full cutover, phase by phase at each boundary, to a state where every
 * postcondition holds: import (0018) → 0019–0023 → payments + bind → the
 * rest → final.
 */
async function cutOver() {
  const { decided, imported } = await decideAndImport();
  await disposeRow(51, "not-a-return");
  await disposeRow(71, "paid-outside");
  await disposeSubject("700", "shopify_return", gid("700"), "historical-settled");
  const gate = await cutover(true);
  await toPayments();
  // The sheet now lists each legacy submission: its payment is decided by its id.
  const bound = await (await ops()).bind(sys as any, await operatorSheet(), "santi", { write: true });
  const paid = await payments(true);
  await advanceThrough(lastMigration());
  return { decided, imported, gate, bound, paid, report: await final() };
}

beforeAll(() => undefined);
beforeEach(async () => {
  env = settlementDatabase({ through: "0018" });
  await env.ready;
  applied = 0;
  world.returns = {};
  world.amphora = [];
  world.reads = 0;
  world.intents = {};
  await fixtures();
  await agreements();
});

describe("cutover-registrations — dry run", () => {
  it("reads every order, lists what blocks, and writes nothing", async () => {
    const report = await cutover(false);
    expect(report.orders).toBe(8);
    expect(world.reads).toBe(8);
    // Rev 5 R5-4: the dry capture reads every order and captures nothing; the
    // record phase refuses while any census order is not captured.
    expect(report.capture).toEqual({ captured: 0, alreadyCaptured: 0, failed: [], drift: [] });
    expect(report.importOk).toBe(true);
    expect(report.ok).toBe(false);
    expect((report as any).phase).toBe("record");
    expect(report.decisions).toEqual([]);
    expect(await q(`SELECT count(*)::int AS n FROM cutover_evidence`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 0 }]);
  });
});

describe("Rev 5: the capture (import-evidence), ownership, drift and the record phase", () => {
  const imp = async (write: boolean, order?: string) =>
    (await import("@/lib/parcels/cutover")).runRegistrationImport(sys as any, providers, { write, order });
  const rec = async (write: boolean) => (await import("@/lib/parcels/cutover")).runRegistrationRecord(sys as any, { write });

  it("R5-3: an order whose only return state is a sent notification (key, or nudge alone) is in the census and captured", async () => {
    await q(`INSERT INTO orders (id, order_number, last_tracking_key) VALUES ('800', '#800', 'accepted')`);
    await q(`INSERT INTO orders (id, order_number, tracking_nudge_stage) VALUES ('810', '#810', 1)`);
    await q(`INSERT INTO orders (id, order_number) VALUES ('820', '#820')`); // nothing: not in the census
    const report = await imp(true);
    expect(report.ok).toBe(true);
    const captured = (await q(`SELECT subject_id FROM cutover_evidence WHERE subject_kind = 'order_returns' ORDER BY 1`)).map((r) => r.subject_id);
    expect(captured).toEqual(expect.arrayContaining(["800", "810"]));
    expect(captured).not.toContain("820");
    expect((await q(`SELECT order_id, key FROM notification_history WHERE order_id IN ('800', '810') ORDER BY 1`))).toEqual([
      { order_id: "800", key: "accepted" }, { order_id: "810", key: null },
    ]);
  });

  it("R5-4: Amphora is read ONCE for the census (all names, then all owned ids), owned by order_id only", async () => {
    const calls: string[][] = [];
    const spy = { ...providers, amphoraByOrderNames: async (names: string[]) => (calls.push(names), providers.amphoraByOrderNames(names)) };
    // Listed under #300's name but another Amphora order's record: never captured; an external_id never routes.
    world.amphora.push({ ...record("RET 999", "999"), name: "#300" }, { ...record("RET 301", "300"), external_id: "999" });
    const report = await (await import("@/lib/parcels/cutover")).runRegistrationImport(sys as any, spy, { write: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["#200", "#300", "#400", "#410", "#420", "#500", "#600", "#700"]);
    expect(report.ok).toBe(true);
    expect((await q(`SELECT subject_id, order_id FROM cutover_evidence WHERE subject_kind = 'amphora_record' ORDER BY 1`))).toEqual([
      { subject_id: "RET 300", order_id: "300" }, { subject_id: "RET 301", order_id: "300" }, { subject_id: "RET 400", order_id: "400" },
      { subject_id: "RET 410", order_id: "410" }, { subject_id: "RET 420", order_id: "420" }, { subject_id: "RET 600", order_id: "600" },
    ]);
  });

  it("R5-4a: a by-id read that does not answer an id asked fails ONLY its order's capture; the record refuses until it is captured", async () => {
    const missing = { ...providers, amphoraByIds: async (ids: string[]) => (await providers.amphoraByIds(ids)).filter((r) => r.id !== "RET 300") };
    const report = await (await import("@/lib/parcels/cutover")).runRegistrationImport(sys as any, missing, { write: true });
    expect(report.ok).toBe(false);
    expect(report.capture!.failed).toEqual([{ orderId: "300", reason: "amphora-by-id-mismatch", detail: "record RET 300 missing from its by-id read" }]);
    expect((await q(`SELECT count(*)::int AS n FROM cutover_evidence WHERE order_id = '300'`))).toEqual([{ n: 0 }]);
    expect((await q(`SELECT count(*)::int AS n FROM order_return_snapshots WHERE order_id = '300'`))).toEqual([{ n: 0 }]);
    const blocked = await rec(true);
    expect(blocked.ok).toBe(false);
    expect(blocked.capture!.failed.map((f) => [f.orderId, f.reason])).toEqual([["300", "not-captured"]]);
    // Re-run with a complete read: only 300 is captured now; the others are not rewritten.
    const again = await imp(true);
    expect(again.capture).toMatchObject({ captured: 1, alreadyCaptured: 7, failed: [], drift: [] });
  });

  it("R5-3a: an unreadable Shopify answer fails its order's capture and stores nothing for it", async () => {
    const flaky = { ...providers, orderReturns: async (gidOf: string) => (gidOf.endsWith("/400") ? { ok: false as const, error: "HTTP 502" } : providers.orderReturns(gidOf)) };
    const report = await (await import("@/lib/parcels/cutover")).runRegistrationImport(sys as any, flaky, { write: true });
    expect(report.capture!.failed).toEqual([{ orderId: "400", reason: "shopify-unreadable", detail: "HTTP 502" }]);
    expect((await q(`SELECT count(*)::int AS n FROM cutover_evidence WHERE order_id = '400'`))).toEqual([{ n: 0 }]);
  });

  it("R5-D1 = A: a throttled listing (http 429) is the reader's typed failure: the pass stops, nothing is stored", async () => {
    const { AmphoraListingUnreadable } = await import("@/lib/server/amphoraListing");
    const throttled = {
      ...providers,
      amphoraByOrderNames: async () => {
        throw new AmphoraListingUnreadable({ kind: "http", status: 429, code: "ERR_BAD_REQUEST", path: "/returns", resource: "returns", page: 1, detail: "http 429", tenant: "t", caller: "parcel-cutover-census" });
      },
    };
    await expect((await import("@/lib/parcels/cutover")).runRegistrationImport(sys as any, throttled, { write: true })).rejects.toThrow(/http 429/);
    expect(await q(`SELECT count(*)::int AS n FROM cutover_evidence`)).toEqual([{ n: 0 }]);
  });

  it("R5-4b: drift is membership, ownership or a decision fact — a moved Amphora status is not", async () => {
    expect((await imp(true)).ok).toBe(true);
    world.amphora = world.amphora.map((r) => (r.id === "RET 300" ? { ...r, internal_status: "PROCESSED", carrier_number: "1Z" } : r));
    expect((await imp(false)).capture!.drift).toEqual([]);
    world.returns["200"] = [...world.returns["200"], { id: gid("201"), status: "OPEN", lines: manifestOf([21]) }];
    world.amphora = world.amphora.map((r) => (r.id === "RET 400" ? { ...r, items: [{ sku: "X", product_id: null, quantity: 2, quantity_received: 0 }] } : r));
    const drifted = await imp(false);
    expect(drifted.ok).toBe(false);
    expect(drifted.capture!.drift).toEqual([
      { orderId: "200", drift: [`new shopify_return:${gid("201")}`] },
      { orderId: "400", drift: ["changed amphora_record:RET 400"] },
    ]);
  });
});

describe("Rev 7 B5 / R6-6: the decide sheet's facts, stable decision ids, status evidence and drift", { timeout: 30_000 }, () => {
  const cut = async () => import("@/lib/parcels/cutover");
  const parsed = async (text?: string) => (await ops()).parseSheet(text ?? (await printSheet()));
  // F-R4-2 (M3): a sheet of one order is decided in that order's scope (--order); others are not omitted by it.
  const decide = async (rows: any[], write = true) => {
    const orders = Array.from(new Set(rows.map((r) => r.order_id)));
    return (await ops()).decide(sys as any, await csvOf(rows), "santi", { write, order: orders.length === 1 ? orders[0] : undefined });
  };

  it("prints each return's captured status and one fact line per row: its state and its published census class", async () => {
    await q(`UPDATE productsorder SET refunded = true WHERE id = 41`);
    await q(`INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request, state)
             SELECT gen_random_uuid(), id, 'exchange_order', 'x', '{411}', '{}', 'done' FROM return_submissions WHERE order_id = '410'`);
    await cutover(true);
    await publishCensus([{ productsorderId: 71, orderId: "700", admits: true, basis: "unpaid", capCents: 5000, cls: "unpaid", reason: null, facts: {} }]);
    const rows = await parsed();
    expect(rows.filter((r) => r.subject_kind === "shopify_return").every((r) => r.shopify_status === "OPEN")).toBe(true);
    const facts = Object.fromEntries(rows.filter((r) => r.subject_kind === "row").map((r) => [r.subject_id, [r.row_state, r.residual]]));
    // Rows a submission owns are outside the residual population (no class); 51 claims no return, so it has no line.
    expect(facts).toEqual({
      21: ["open", ""], 31: ["open", ""], 41: ["refunded", ""], 411: ["done", ""], 421: ["open", ""], 61: ["open", ""], 62: ["open", ""], 71: ["open", "admits:unpaid:5000"],
    });
  });

  it("row-is-informational: a fact line carrying a decision is refused by decide AND bind, with or without a parcel, and never joins one", async () => {
    await cutover(true);
    await publishCensus([]);
    const rows = await parsed(await operatorSheet());
    const of300 = rows.filter((r) => r.order_id === "300");
    const edited = of300.map((r) => (r.subject_kind === "row" ? { ...r, parcel: "300-1", method: "AMPHORA" } : r));
    const out = await decide(edited);
    expect(out[0]).toMatchObject({ orderId: "300", refused: ["row-is-informational:31:parcel+method"] });
    // Codex code review 8: the refused line refuses its order — the parcel is not decided.
    expect(out[1]).toMatchObject({ parcel: "300-1", refused: ["order-not-decided:300:row-is-informational:31:parcel+method"] });
    expect(await q(`SELECT 1 FROM parcel_decisions`)).toEqual([]);
    // Without the line's decision columns the parcel is decided from its subjects alone.
    expect((await decide(of300))[0]).toMatchObject({ parcel: "300-1", result: "decided" });
    const [{ subjects }] = await q(`SELECT evidence -> 'subjects' AS subjects FROM parcel_decisions`);
    expect([...subjects].sort()).toEqual(["amphora_record:RET 300", `shopify_return:${gid("300")}`]);
    const bound = await (await ops()).bind(sys as any, await csvOf(of300.map((r) => (r.subject_kind === "row" ? { ...r, payment: "free" } : r))), "santi", { write: true });
    expect(bound[0].refused).toEqual(["row-is-informational:31:payment"]);
  });

  it("rule 4: a decision is its id — the same sheet replays it; another payload or label under the id is refused; no id, or two, decides nothing", async () => {
    await cutover(true);
    await publishCensus([]);
    const of300 = (await parsed(await operatorSheet())).filter((r) => r.order_id === "300" && r.subject_kind !== "row");
    const id = of300[0].decision_id;
    expect(new Set(of300.map((r) => r.decision_id))).toEqual(new Set([id]));
    expect((await decide(of300.map((r) => ({ ...r, decision_id: "" }))))[0].refused).toEqual(["decision_id: one stable id (a uuid) on every row of the parcel (found none)"]);
    expect((await decide(of300.map((r, n) => (n ? r : { ...r, decision_id: randomUUID() }))))[0].refused[0]).toMatch(/^decision_id: one stable id/);
    const [first] = await decide(of300);
    expect(first).toMatchObject({ decisionId: id, result: "decided" });
    expect((await decide(of300))[0]).toMatchObject({ decisionId: id, result: "decided", refused: [] });
    expect((await decide(of300.map((r) => ({ ...r, method: "CORREOS" }))))[0].refused).toEqual([`the rows' parcel differs from decision ${id} as recorded`]);
    expect((await decide(of300.map((r) => ({ ...r, parcel: "300-9" }))))[0].refused).toEqual([`decision ${id} was recorded as parcel 300-1, not 300-9`]);
    // The id of another order's decision is refused, not adopted.
    const of200 = (await parsed(await operatorSheet())).filter((r) => r.order_id === "200" && r.subject_kind !== "row");
    expect((await decide(of200.map((r) => ({ ...r, decision_id: id }))))[0].refused).toContain(`decision ${id} is order 300's`);
    expect(await q(`SELECT id::text FROM parcel_decisions`)).toEqual([{ id }]);
    // Re-printed, the recorded id and the run it was decided on come back.
    const again = (await parsed()).filter((r) => r.order_id === "300" && r.subject_kind !== "row");
    expect(again.every((r) => r.decision_id === id && r.census_run_id === of300[0].census_run_id)).toBe(true);
  });

  it("return-not-open: a CANCELED or DECLINED return is decided by nobody — dry or written", async () => {
    world.returns["200"][0].status = "CANCELED";
    world.returns["300"][0].status = "DECLINED";
    await cutover(true);
    await publishCensus([]);
    // F-R5-3: the sheet suggests neither (it shows why); the person groups each order's subjects as one parcel anyway.
    const raw = await parsed(await operatorSheet());
    const label200 = raw.find((r) => r.order_id === "200" && r.subject_kind === "label")!.subject_id;
    const grouping: Record<string, { id: string; method: string; amphora: string; label: string; why: string }> = {
      "200": { id: randomUUID(), method: "CORREOS", amphora: "", label: label200, why: "return-not-open:CANCELED" },
      "300": { id: randomUUID(), method: "AMPHORA", amphora: "RET 300", label: "", why: "return-not-open:DECLINED" },
    };
    const rows = raw.map((r) => {
      const g = grouping[r.order_id];
      if (!g || r.subject_kind === "row" || r.subject_kind === "submission") return r;
      expect([r.suggested_parcel, r.suggestion_refused]).toEqual(["", g.why]);
      return { ...r, parcel: `${r.order_id}-1`, decision_id: g.id, method: g.method, amphora_return_id: g.amphora, label_id: g.label };
    });
    for (const write of [false, true]) {
      const out = await decide(rows, write);
      expect(out.find((d) => d.orderId === "200")!.refused).toEqual(["return-not-open:CANCELED"]);
      expect(out.find((d) => d.orderId === "300")!.refused).toEqual(["return-not-open:DECLINED"]);
    }
    expect(await q(`SELECT id FROM parcel_decisions WHERE order_id IN ('200', '300')`)).toEqual([]);
  });

  it("a return Shopify answers with no status is not captured", async () => {
    world.returns["200"][0].status = "";
    const report = await (await cut()).runRegistrationImport(sys as any, providers, { write: true });
    expect(report.capture!.failed).toEqual([{ orderId: "200", reason: "shopify-unreadable", detail: `return ${gid("200")} answered with no status` }]);
  });

  it("status drift: a registered or a disposed return must keep the status it was decided on; an undecided one need not", async () => {
    world.returns["700"][0].status = "CLOSED";
    await cutover(true);
    for (const o of ["200", "700"]) world.returns[o][0].status = world.returns[o][0].status === "OPEN" ? "CLOSED" : "OPEN";
    const verify = async () => (await cut()).runEvidenceVerify(providers, {});
    expect((await verify()).capture!.drift).toEqual([]);
    world.returns["200"][0].status = "OPEN";
    world.returns["700"][0].status = "CLOSED";
    await decideAndImport();
    expect((await disposeSubject("700", "shopify_return", gid("700"), "closed-without-refund")).refused).toEqual([]);
    expect((await verify()).ok).toBe(true);
    world.returns["200"][0].status = "CANCELED";
    world.returns["700"][0].status = "OPEN";
    const drifted = await verify();
    expect(drifted.ok).toBe(false);
    expect(drifted.capture!.drift).toEqual([
      { orderId: "200", drift: [`status shopify_return:${gid("200")}: decided on OPEN, now CANCELED`] },
      { orderId: "700", drift: [`status shopify_return:${gid("700")}: decided on CLOSED, now OPEN`] },
    ]);
  });
});

describe("F-R4-2 (M3/M4/M5): an order is decided whole — every subject placed once, method and numbers agreeing, one number one parcel", { timeout: 30_000 }, () => {
  const parsed = async (text?: string) => (await ops()).parseSheet(text ?? (await printSheet()));
  const decide = async (rows: any[], write = true, order?: string) => (await ops()).decide(sys as any, await csvOf(rows), "santi", { write, order });
  /** 600's subject lines (two returns and RET 600), each placed by `place`. */
  const lines600 = async (place: (r: any) => Partial<Record<string, string>> | null) =>
    (await parsed()).filter((r) => r.order_id === "600" && r.subject_kind !== "row" && r.subject_kind !== "submission").map((r) => ({ ...r, parcel: "", ...(place(r) ?? {}) }));
  const dryEqualsWrite = async (rows: any[]) => {
    const dry = await decide(rows, false, "600");
    const written = await decide(rows, true, "600");
    expect(dry.map((o) => o.refused)).toEqual(written.map((o) => o.refused));
    return written;
  };

  it("M5: an order of several subjects gets no grouping suggestion — every subject line its own fresh decision id — and the sheet shows each subject's facts", async () => {
    await cutover(true);
    await publishCensus([]);
    const rows = await parsed();
    const of600 = rows.filter((r) => r.order_id === "600" && r.subject_kind !== "row");
    expect(of600.map((r) => r.suggested_parcel)).toEqual(["", "", ""]);
    expect(new Set(of600.map((r) => r.decision_id)).size).toBe(3);
    // A single-return order keeps its one suggestion.
    expect(new Set(rows.filter((r) => r.order_id === "300" && r.subject_kind !== "row").map((r) => r.suggested_parcel))).toEqual(new Set(["300-1"]));
    expect(rows.find((r) => r.order_id === "600" && r.subject_kind === "shopify_return")!.skus).not.toBe("");
    const line = rows.find((r) => r.order_id === "600" && r.subject_kind === "row")!;
    expect([line.return_gid, line.return_line_item_id, line.quantity]).toEqual([gid("600a"), rli(61), "1"]);
  });

  it("M3 (#313322's shape): two parcels of one return each, the Amphora record placed nowhere — the order is refused whole, dry as written", async () => {
    await cutover(true);
    await publishCensus([]);
    const ids = [randomUUID(), randomUUID()];
    const rows = await lines600((r) =>
      r.subject_kind === "shopify_return" ? { parcel: r.subject_id === gid("600a") ? "600-A" : "600-B", decision_id: r.subject_id === gid("600a") ? ids[0] : ids[1], method: "CORREOS", amphora_return_id: "" } : null
    );
    const out = await dryEqualsWrite(rows);
    expect(out.map((o) => o.refused)).toEqual([["subject-unplaced:amphora_record:RET 600"], ["subject-unplaced:amphora_record:RET 600"]]);
    expect(await q(`SELECT 1 FROM parcel_decisions`)).toEqual([]);
    // A parcel naming the record in its column without the record's own line: the lines ARE the parcel.
    const named = rows.map((r) => (r.subject_id === gid("600a") ? { ...r, method: "AMPHORA", amphora_return_id: "RET 600" } : r));
    expect((await decide(named, false, "600")).map((o) => o.refused[0])).toEqual(["parcel-subject-mismatch:600-A", "order-not-decided:600:600-A"]);
  });

  it("M3: the scope is every captured order — one the sheet leaves out entirely is refused order-omitted", async () => {
    await cutover(true);
    await publishCensus([]);
    const rows = (await parsed()).filter((r) => r.order_id === "300").map((r) => (r.subject_kind === "row" ? r : { ...r, parcel: r.suggested_parcel }));
    const out = await decide(rows, false);
    expect(out.filter((o) => o.refused[0]?.startsWith("order-omitted:")).map((o) => o.orderId)).toEqual(
      expect.arrayContaining(["200", "400", "410", "420", "600"])
    );
    expect(out.find((o) => o.orderId === "300")!.refused).toEqual([]);
  });

  it("M4 (#314165's shape): two parcels resolving to one carrier number are refused parcel-number-shared; one parcel decides", async () => {
    await q(`UPDATE orders SET locator = 'PQ-600', return_method = 'SELF' WHERE id = '600'`);
    world.amphora = world.amphora.map((r) => (r.id === "RET 600" ? { ...r, carrier: "DHP", carrier_number: "PQ600" } : r));
    await cutover(true);
    await publishCensus([]);
    const [a, b] = [randomUUID(), randomUUID()];
    const split = await lines600((r) =>
      r.subject_id === gid("600b")
        ? { parcel: "600-B", decision_id: b, method: "SELF", amphora_return_id: "" }
        : { parcel: "600-A", decision_id: a, method: "AMPHORA", amphora_return_id: "RET 600" }
    );
    expect((await dryEqualsWrite(split)).map((o) => o.refused)).toEqual([["parcel-number-shared:PQ600"], ["parcel-number-shared:PQ600"]]);
    const one = await lines600(() => ({ parcel: "600-1", decision_id: a, method: "AMPHORA", amphora_return_id: "RET 600" }));
    expect((await decide(one, true, "600")).map((o) => o.result)).toEqual(["decided"]);
    const [d] = await q(`SELECT evidence ->> 'number_key' AS key FROM parcel_decisions`);
    expect(d.key).toBe("PQ600");
    // The same order again under new ids: already decided.
    const again = await lines600(() => ({ parcel: "600-1", decision_id: b, method: "AMPHORA", amphora_return_id: "RET 600" }));
    expect((await decide(again, false, "600"))[0].refused).toEqual(["order-already-decided:600"]);
  });

  it("M4: a method the subjects contradict, and a number another order's decision claims, are refused; one bad parcel refuses its order", async () => {
    world.amphora = world.amphora.map((r) =>
      r.id === "RET 600" ? { ...r, carrier: "UPS", carrier_number: "1Z-SAME" } : r.id === "RET 300" ? { ...r, carrier: "UPS", carrier_number: "1ZSAME" } : r
    );
    await cutover(true);
    await publishCensus([]);
    const [a, b] = [randomUUID(), randomUUID()];
    const mismatched = await lines600((r) =>
      r.subject_id === gid("600b")
        ? { parcel: "600-B", decision_id: b, method: "CORREOS", amphora_return_id: "" }
        : { parcel: "600-A", decision_id: a, method: "CORREOS", amphora_return_id: "RET 600" }
    );
    expect((await decide(mismatched, false, "600")).map((o) => o.refused[0])).toEqual([
      "parcel-method-mismatch:CORREOS-record-carried-by-UPS",
      "order-not-decided:600:600-A",
    ]);
    // 300 claims 1ZSAME first; 600's record holds the same number.
    const of300 = (await parsed()).filter((r) => r.order_id === "300" && r.subject_kind !== "row").map((r) => ({ ...r, parcel: r.suggested_parcel }));
    expect((await decide(of300, true, "300")).map((o) => o.result)).toEqual(["decided"]);
    const one = await lines600(() => ({ parcel: "600-1", decision_id: a, method: "AMPHORA", amphora_return_id: "RET 600" }));
    expect((await dryEqualsWrite(one)).map((o) => o.refused)).toEqual([["number-claimed:1ZSAME"]]);
  });

  it("Codex code review 6: two orders of one file claiming one number, or two parcels sharing a decision id, refuse every claimant — dry as written", async () => {
    world.amphora = world.amphora.map((r) =>
      r.id === "RET 600" ? { ...r, carrier: "UPS", carrier_number: "1Z-SAME" } : r.id === "RET 300" ? { ...r, carrier: "UPS", carrier_number: "1ZSAME" } : r
    );
    await cutover(true);
    await publishCensus([]);
    const of300 = (await parsed()).filter((r) => r.order_id === "300" && r.subject_kind !== "row").map((r) => ({ ...r, parcel: r.suggested_parcel }));
    const id600 = randomUUID();
    const one600 = await lines600(() => ({ parcel: "600-1", decision_id: id600, method: "AMPHORA", amphora_return_id: "RET 600" }));
    const outcomes = async (write: boolean) =>
      (await decide([...of300, ...one600], write)).filter((o) => o.orderId === "300" || o.orderId === "600").map((o) => [o.orderId, o.refused]);
    const expected = [["300", ["number-claimed-in-file:1ZSAME"]], ["600", ["number-claimed-in-file:1ZSAME"]]];
    expect(await outcomes(false)).toEqual(expected);
    expect(await outcomes(true)).toEqual(expected);
    expect(await q(`SELECT 1 FROM parcel_decisions`)).toEqual([]);
    // One id on two parcels of 600: no allocation.
    const a = randomUUID();
    const sharedId = await lines600((r) =>
      r.subject_id === gid("600b") ? { parcel: "600-B", decision_id: a, method: "CORREOS", amphora_return_id: "" } : { parcel: "600-A", decision_id: a, method: "AMPHORA", amphora_return_id: "RET 600" }
    );
    expect((await dryEqualsWrite(sharedId)).map((o) => o.refused)).toEqual([[`decision-id-shared:${a}`], [`decision-id-shared:${a}`]]);
    expect(await q(`SELECT 1 FROM parcel_decisions`)).toEqual([]);
  });

  it("Codex code review 7: a replay names the order's whole recorded decision set", async () => {
    await cutover(true);
    await publishCensus([]);
    const [a, b] = [randomUUID(), randomUUID()];
    const both = await lines600((r) =>
      r.subject_id === gid("600b") ? { parcel: "600-B", decision_id: b, method: "CORREOS", amphora_return_id: "" } : { parcel: "600-A", decision_id: a, method: "AMPHORA", amphora_return_id: "RET 600" }
    );
    expect((await decide(both, true, "600")).map((o) => o.result)).toEqual(["decided", "decided"]);
    expect((await decide(both, false, "600")).map((o) => o.result)).toEqual(["decided", "decided"]);
    // Only 600-A again: 600-B's recorded decision is left out.
    const onlyA = both.map((r) => (r.parcel === "600-B" ? { ...r, parcel: "" } : r));
    expect((await decide(onlyA, false, "600")).map((o) => o.refused)).toEqual([[`order-partly-replayed:600:${b}`]]);
  });

  it("Codex code review 8: a refused fact line of an order refuses that order's parcels too", async () => {
    await cutover(true);
    await publishCensus([]);
    const of300 = (await parsed()).filter((r) => r.order_id === "300").map((r) => (r.subject_kind === "row" ? { ...r, method: "CORREOS" } : { ...r, parcel: r.suggested_parcel }));
    const out = await decide(of300, true, "300");
    const parcelOutcome = out.find((o) => o.parcel === "300-1")!;
    expect(parcelOutcome.refused[0]).toMatch(/^order-not-decided:300:row-is-informational:/);
    expect(await q(`SELECT 1 FROM parcel_decisions`)).toEqual([]);
  });

  it("Codex code review 10: the sheet shows a return registered as a member of a recorded decision, not only through a link", async () => {
    await cutover(true);
    await publishCensus([]);
    const [d] = await q(`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence) VALUES (gen_random_uuid(), '600', $1::jsonb, 'santi', '{}') RETURNING id`, [
      JSON.stringify({ returns: [gid("600a")], method: "CORREOS", amphoraReturnId: null, labelId: null }),
    ]);
    const [reg] = await q(`INSERT INTO parcel_registrations (order_id, origin, state, decision_id) VALUES ('600', 'legacy', 'live', $1) RETURNING id`, [d.id]);
    const line = (await parsed()).find((r) => r.order_id === "600" && r.subject_kind === "shopify_return" && r.subject_id === gid("600a"))!;
    expect(line.recorded).toBe(`registration:${reg.id}`);
  });
});

describe("F-R5-3: the sheet suggests only a parcel decide accepts — the same planOrder and order verdict", { timeout: 30_000 }, () => {
  const parsed = async (text?: string) => (await ops()).parseSheet(text ?? (await printSheet()));
  const decide = async (rows: any[], write = true, order?: string) => (await ops()).decide(sys as any, await csvOf(rows), "santi", { write, order });
  const subjects = (rows: any[], order: string) => rows.filter((r) => r.order_id === order && r.subject_kind !== "row" && r.subject_kind !== "submission");
  /** 300 as #311477 / #311800 / #314471: a Correos label, and the Amphora record carried by GLS under another number. */
  const glsAndLabel = async (lane: string | null) => {
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('300', 'PQ300', 'x')`);
    // The customer was told about the label: a notification history the refused grouping must not suggest binding.
    await q(`UPDATE orders SET last_tracking_key = 'in_transit', last_tracking_locator = 'PQ300' WHERE id = '300'`);
    if (lane) await q(`UPDATE return_submissions SET return_method = $1 WHERE order_id = '300'`, [lane]);
    world.amphora = world.amphora.map((r) => (r.id === "RET 300" ? { ...r, carrier: "GLS", carrier_number: "GLS-300" } : r));
    await cutover(true);
    await publishCensus([]);
  };

  it.each([
    ["AMPHORA", "parcel-method-mismatch:label-with-record-carried-by-GLS"],
    ["CORREOS", "parcel-method-mismatch:CORREOS-record-carried-by-GLS"],
    ["SELF", "parcel-method-mismatch:SELF-with-label"],
    [null, "parcel-method-mismatch:label-with-record-carried-by-GLS"],
  ])("a label beside a GLS-carried record, owner lane %s: no suggestion, one fresh id per subject, the refusal shown", async (lane, refusal) => {
    await glsAndLabel(lane);
    const of300 = subjects(await parsed(), "300");
    expect(of300.map((r) => r.subject_kind).sort()).toEqual(["amphora_record", "label", "shopify_return"]);
    expect(of300.map((r) => r.suggested_parcel)).toEqual(["", "", ""]);
    expect(new Set(of300.map((r) => r.decision_id)).size).toBe(3);
    expect(of300.map((r) => r.suggestion_refused)).toEqual([refusal, refusal, refusal]);
    // Each line carries only its own subject's facts.
    for (const r of of300) {
      expect(r.amphora_return_id).toBe(r.subject_kind === "amphora_record" ? "RET 300" : "");
      expect(r.label_id).toBe(r.subject_kind === "label" ? r.subject_id : "");
      // The method is a decision input: ungrouped, the person chooses it.
      expect(r.method).toBe("");
    }
    expect(await q(`SELECT key FROM notification_history WHERE order_id = '300'`)).toEqual([{ key: "in_transit" }]);
    // No payment or notification suggestion rides on a refused grouping.
    expect((await parsed()).filter((r) => r.order_id === "300").every((r) => !r.suggested_notification && !r.suggested_payment)).toBe(true);
    // The grouping the count rule used to suggest is still refused by decide.
    const id = randomUUID();
    const old = of300.map((r) => ({ ...r, parcel: "300-1", decision_id: id, method: lane ?? "AMPHORA", amphora_return_id: "RET 300", label_id: of300.find((x) => x.subject_kind === "label")!.subject_id }));
    expect((await decide(old, false, "300"))[0].refused).toEqual([refusal]);
  });

  it("a Correos record and a label with different numbers: no suggestion (parcel-numbers-disagree)", async () => {
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('300', 'PQ300', 'x')`);
    world.amphora = world.amphora.map((r) => (r.id === "RET 300" ? { ...r, carrier: "CORREOS", carrier_number: "PQ-OTHER" } : r));
    await cutover(true);
    await publishCensus([]);
    const of300 = subjects(await parsed(), "300");
    expect(of300.map((r) => r.suggested_parcel)).toEqual(["", "", ""]);
    expect(new Set(of300.map((r) => r.suggestion_refused))).toEqual(new Set(["parcel-numbers-disagree:PQ300/PQOTHER"]));
  });

  it("a Correos record and a label with equal canonical numbers: suggested, and decides as printed", async () => {
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('300', 'PQ300', 'x')`);
    world.amphora = world.amphora.map((r) => (r.id === "RET 300" ? { ...r, carrier: "CORREOS", carrier_number: "pq-300" } : r));
    await cutover(true);
    await publishCensus([]);
    const of300 = subjects(await parsed(), "300");
    expect(new Set(of300.map((r) => [r.suggested_parcel, r.method, r.suggestion_refused].join("|")))).toEqual(new Set(["300-1|AMPHORA|"]));
    expect((await decide(of300.map((r) => ({ ...r, parcel: r.suggested_parcel })), true, "300")).map((d) => d.result)).toEqual(["decided"]);
    expect(await q(`SELECT evidence ->> 'number_key' AS key FROM parcel_decisions WHERE order_id = '300'`)).toEqual([{ key: "PQ300" }]);
  });

  it("a CORREOS lane whose record is carried by Correos but the order's frozen locator is another number: no suggestion", async () => {
    await q(`UPDATE orders SET locator = 'PQ999' WHERE id = '300'`);
    await q(`UPDATE return_submissions SET return_method = 'CORREOS' WHERE order_id = '300'`);
    world.amphora = world.amphora.map((r) => (r.id === "RET 300" ? { ...r, carrier: "CORREOS", carrier_number: "PQ300" } : r));
    await cutover(true);
    await publishCensus([]);
    expect(new Set(subjects(await parsed(), "300").map((r) => r.suggestion_refused))).toEqual(new Set(["parcel-numbers-disagree:PQ300/PQ999"]));
  });

  it("decide's order verdict, read by the sheet: a CANCELED return, a manifest mismatch, a disposed or registered subject, a number a live registration holds", async () => {
    world.returns["200"][0].status = "CANCELED";
    world.returns["410"][0].lines = manifestOf([411, 419]);
    world.amphora = world.amphora.map((r) => (r.id === "RET 420" ? { ...r, carrier: "UPS", carrier_number: "1Z-420" } : r));
    await cutover(true);
    await publishCensus([]);
    // Live registrations (each a legacy registration of its own decision): one holds RET 400, one the number 1Z420.
    for (const [o, record, locator] of [["400", "RET 400", null], ["500", null, "1Z420"]] as const) {
      const [d] = await q(`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence) VALUES (gen_random_uuid(), $1, '{"returns": [], "method": "AMPHORA"}'::jsonb, 'santi', '{}') RETURNING id`, [o]);
      await q(`INSERT INTO parcel_registrations (order_id, origin, state, decision_id, amphora_return_id, locator, carrier) VALUES ($1, 'legacy', 'live', $2, $3, $4, $5)`,
        [o, d.id, record, locator, locator ? "UPS" : null]);
    }
    expect((await disposeSubject("300", "shopify_return", gid("300"), "historical-settled")).refused).toEqual([]);
    const rows = await parsed();
    const why = (o: string) => Array.from(new Set(subjects(rows, o).map((r) => [r.suggested_parcel, r.suggestion_refused].join("|"))));
    expect(why("200")).toEqual(["|return-not-open:CANCELED"]);
    expect(why("300")).toEqual([`|decision-subject-disposed:shopify_return:${gid("300")}`]);
    expect(why("400")).toEqual(["|subject-registered:amphora_record:RET 400"]);
    expect(why("410")).toEqual([`|manifest-mismatch:${gid("410")}:${rli(419)}`]);
    expect(why("420")).toEqual(["|number-claimed:1Z420"]);
    // 700 has no lane to print (no record, no label, no owner lane): decide refuses a parcel without a method.
    expect(why("700")).toEqual(["|method (none)"]);
  });

  it("two candidates claiming one carrier number are both refused (number-claimed-in-file) — also when one of them has a manifest mismatch", async () => {
    world.amphora = world.amphora.map((r) =>
      r.id === "RET 300" ? { ...r, carrier: "UPS", carrier_number: "1Z-SAME" } : r.id === "RET 400" ? { ...r, carrier: "UPS", carrier_number: "1ZSAME" } : r
    );
    world.returns["400"][0].lines = manifestOf([41, 49]);
    await cutover(true);
    await publishCensus([]);
    const rows = await parsed();
    for (const o of ["300", "400"]) {
      expect(new Set(subjects(rows, o).map((r) => [r.suggested_parcel, r.suggestion_refused].join("|")))).toEqual(new Set(["|number-claimed-in-file:1ZSAME"]));
    }
  });

  it.each([["200", "before"], ["420", "after"]])("a recorded decision of order %s named 300-1 (its lines %s 300's) keeps its name; 300 is not suggested", async (other) => {
    await cutover(true);
    await publishCensus([]);
    const printed = subjects(await parsed(), other);
    const payload = other === "200"
      ? { returns: [gid("200")], method: "CORREOS", amphoraReturnId: null, labelId: Number(printed.find((r) => r.subject_kind === "label")!.subject_id) }
      : { returns: [gid("420")], method: "SELF", amphoraReturnId: "RET 420", labelId: null };
    const [d] = await q(
      `INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
       VALUES (gen_random_uuid(), $1, $2::jsonb, 'santi', jsonb_build_object('sheetParcel', '300-1', 'subjects', $3::jsonb, 'census', jsonb_build_object('run_id', $4::text)))
       RETURNING id::text AS id`,
      [other, JSON.stringify(payload), JSON.stringify(printed.map((r) => `${r.subject_kind}:${r.subject_id}`)), printed[0].census_run_id]
    );
    const rows = await parsed();
    expect(subjects(rows, other).every((r) => r.parcel === "300-1" && r.decision_id === d.id)).toBe(true);
    const of300 = subjects(rows, "300");
    expect(of300.map((r) => r.suggested_parcel)).toEqual(["", ""]);
    expect(of300.every((r) => r.suggestion_refused !== "")).toBe(true);
  });

  it("the whole printed sheet, every suggestion taken (only suggested_parcel copied), decides every suggested order — dry and written, unscoped", async () => {
    await cutover(true);
    await publishCensus([]);
    const rows = await parsed();
    const suggested = Array.from(new Set(rows.filter((r) => r.subject_kind !== "row" && r.suggested_parcel).map((r) => r.order_id))).sort();
    expect(suggested).toEqual(["200", "300", "400", "410", "420"]);
    const taken = rows.map((r) => (r.subject_kind !== "row" && !r.parcel && r.suggested_parcel ? { ...r, parcel: r.suggested_parcel } : r));
    for (const write of [false, true]) {
      const out = await decide(taken, write);
      for (const o of suggested) expect(out.filter((d) => d.orderId === o).map((d) => d.refused)).toEqual([[]]);
    }
    // Stored as printed: the issued id, the payload and the census run.
    for (const o of suggested) {
      const lines = subjects(rows, o);
      const [d] = await q(`SELECT id::text AS id, payload, evidence -> 'census' ->> 'run_id' AS run, evidence ->> 'number_key' AS key FROM parcel_decisions WHERE order_id = $1`, [o]);
      expect(d.id).toBe(lines[0].decision_id);
      expect(d.run).toBe(lines[0].census_run_id);
      expect(d.payload).toEqual({
        returns: lines.filter((r) => r.subject_kind === "shopify_return").map((r) => r.subject_id),
        method: lines[0].method, amphoraReturnId: lines[0].amphora_return_id || null, labelId: lines[0].label_id ? Number(lines[0].label_id) : null,
      });
      // The fixtures' records carry no number; 200's parcel is its Correos label's.
      expect(d.key).toBe(o === "200" ? "PQ200" : null);
    }
  });

  it.each(["300-1", "X-9"])("Codex code review P2-1: a partly recorded order (parcel %s) prints its other subject ungrouped — taking every suggestion never joins it to the recorded parcel", async (name) => {
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('300', 'PQ300', 'x')`);
    await cutover(true);
    await publishCensus([]);
    const printed = subjects(await parsed(), "300");
    const labelId = printed.find((r) => r.subject_kind === "label")!.subject_id;
    const [d] = await q(
      `INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
       VALUES (gen_random_uuid(), '300', $1::jsonb, 'santi', jsonb_build_object('sheetParcel', $2::text, 'subjects', $3::jsonb, 'census', jsonb_build_object('run_id', $4::text)))
       RETURNING id::text AS id`,
      [JSON.stringify({ returns: [gid("300")], method: "AMPHORA", amphoraReturnId: "RET 300", labelId: null }), name,
       JSON.stringify([`shopify_return:${gid("300")}`, "amphora_record:RET 300"]), printed[0].census_run_id]
    );
    const rows = await parsed();
    const of300 = subjects(rows, "300");
    const label = of300.find((r) => r.subject_kind === "label")!;
    expect([label.suggested_parcel, label.parcel, label.method]).toEqual(["", "", ""]);
    expect(label.decision_id).not.toBe(d.id);
    expect(of300.filter((r) => r.subject_kind !== "label").every((r) => r.parcel === name && r.decision_id === d.id)).toBe(true);
    // Every suggestion taken: the recorded parcel replays; only the label is left to place.
    const taken = rows.filter((r) => r.order_id === "300").map((r) => (r.subject_kind !== "row" && !r.parcel && r.suggested_parcel ? { ...r, parcel: r.suggested_parcel } : r));
    expect((await decide(taken, false, "300")).map((o) => o.refused)).toEqual([[`subject-unplaced:label:${labelId}`]]);
  });

  it("Codex code review P2-2: a recorded parcel with a linked legacy submission replays unchanged after the census is republished", async () => {
    await decideAndImport();
    const before = await q(`SELECT id::text AS id, evidence -> 'census' ->> 'run_id' AS run FROM parcel_decisions WHERE order_id = '300'`);
    await publishCensus([]);
    const of300 = (await parsed()).filter((r) => r.order_id === "300" && r.subject_kind !== "row");
    expect(of300.some((r) => r.subject_kind === "submission")).toBe(true);
    expect(new Set(of300.map((r) => [r.decision_id, r.census_run_id].join("|")))).toEqual(new Set([`${before[0].id}|${before[0].run}`]));
    for (const write of [false, true]) expect((await decide(of300, write, "300")).map((o) => [o.decisionId, o.refused])).toEqual([[before[0].id, []]]);
    expect(await q(`SELECT id::text AS id, evidence -> 'census' ->> 'run_id' AS run FROM parcel_decisions WHERE order_id = '300'`)).toEqual(before);
  });
});

describe("Rev 5 code review: capture consistency, Amphora contradictions, the cutoff verify, decision ownership", () => {
  const cut = async () => import("@/lib/parcels/cutover");
  const imp = async (write: boolean, p: any = providers) => (await cut()).runRegistrationImport(sys as any, p, { write });
  const verify = async (p: any = providers) => (await cut()).runEvidenceVerify(p, {});

  it("P1-1: a subject already stored under ANOTHER order refuses the whole capture — no evidence, marker or snapshot commits", async () => {
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('999', 'shopify_return', $1, '{}'::jsonb)`, [gid("300")]);
    const report = await imp(true);
    expect(report.capture!.failed).toEqual([{ orderId: "300", reason: "capture-conflict", detail: "capture-conflict:300" }]);
    expect(await q(`SELECT count(*)::int AS n FROM cutover_evidence WHERE order_id = '300'`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM order_return_snapshots WHERE order_id = '300'`)).toEqual([{ n: 0 }]);
    expect(report.ok).toBe(false);
  });

  it("P1-1: the same subject stored with a different payload, or a stored subject this read did not see, refuses the capture", async () => {
    const [ret] = world.returns["200"];
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('200', 'shopify_return', $1, '{"stale":true}'::jsonb)`, [ret.id]);
    await q(`INSERT INTO cutover_evidence (order_id, subject_kind, subject_id, payload) VALUES ('400', 'amphora_record', 'RET 4999', '{}'::jsonb)`);
    const report = await imp(true);
    expect(report.capture!.failed.map((f) => [f.orderId, f.detail]).sort()).toEqual([["200", "capture-conflict:200"], ["400", "capture-stale-member:400"]]);
    expect(await q(`SELECT subject_id FROM cutover_evidence WHERE subject_kind = 'order_returns' AND order_id IN ('200', '400')`)).toEqual([]);
  });

  it("P1-2: an id answered by id but not asked fails its census owner; one no census order owns rejects the acquisition", async () => {
    const extra = (r: any) => ({ ...providers, amphoraByIds: async (ids: string[]) => [...(await providers.amphoraByIds(ids)), r] });
    const owned = await imp(false, extra(record("RET 3001", "300")));
    expect(owned.capture!.failed).toEqual([{ orderId: "300", reason: "amphora-by-id-mismatch", detail: "record RET 3001 answered by id but not asked" }]);
    await expect(imp(false, extra(record("RET 9001", "9001")))).rejects.toThrow(/Amphora acquisition rejected: record RET 9001 answered by id but not asked/);
  });

  it("P1-2: one id seen with two owners across name reads fails BOTH owners; equal records in another key order are one record", async () => {
    const split = {
      ...providers,
      amphoraByOrderNames: async (names: string[]) => {
        const rows = await providers.amphoraByOrderNames(names);
        const r300 = rows.find((r: any) => r.id === "RET 300")!;
        const reordered = Object.fromEntries(Object.entries(r300).reverse());
        return [...rows, reordered, { ...r300, order_id: "SHP 400" }];
      },
    };
    const report = await imp(false, split);
    expect(report.capture!.failed.map((f) => f.orderId).sort()).toEqual(["300", "400"]);
    const reorderedOnly = {
      ...providers,
      amphoraByOrderNames: async (names: string[]) => {
        const rows = await providers.amphoraByOrderNames(names);
        return [...rows, Object.fromEntries(Object.entries(rows.find((r: any) => r.id === "RET 300")!).reverse())];
      },
    };
    expect((await imp(false, reorderedOnly)).capture!.failed).toEqual([]);
  });

  it("P1-3: verify fails a census order never captured and a captured order that left the census; dry import does not certify it", async () => {
    expect((await imp(true)).ok).toBe(true);
    expect((await verify()).ok).toBe(true);
    await q(`INSERT INTO orders (id, order_number, last_tracking_key) VALUES ('880', '#880', 'accepted')`);
    await q(`UPDATE orders SET last_tracking_key = NULL, tracking_nudge_stage = 0, locator = NULL WHERE id = '500'`);
    await q(`UPDATE productsorder SET confirmed = false WHERE order_id = '500'`);
    await q(`DELETE FROM return_labels WHERE order_id = '500'`);
    await q(`DELETE FROM return_shipments WHERE order_id = '500'`);
    const report = await verify();
    expect(report.ok).toBe(false);
    expect(report.capture!.failed.map((f) => [f.orderId, f.reason]).sort()).toEqual([["500", "left-census"], ["880", "not-captured"]]);
    const run = await (await import("@/lib/parcels/cutoverRegistrationsCli")).runCutoverRegistrations(["--phase", "verify"], sys as any, providers);
    expect(run.exitCode).toBe(1);
    await expect((await import("@/lib/parcels/cutoverRegistrationsCli")).runCutoverRegistrations(["--phase", "verify", "--write"], sys as any, providers)).rejects.toThrow(/verify and final are read-only/);
  });

  it("P2: a scoped record refuses while ANY census order is uncaptured", async () => {
    const missing = { ...providers, orderReturns: async (g: string) => (g.endsWith("/400") ? { ok: false as const, error: "HTTP 502" } : providers.orderReturns(g)) };
    await imp(true, missing);
    const scoped = await (await cut()).runRegistrationRecord(sys as any, { write: true, order: "200" });
    expect(scoped.ok).toBe(false);
    expect(scoped.capture!.failed.map((f) => [f.orderId, f.reason])).toEqual([["400", "not-captured"]]);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 0 }]);
  });

  /**
   * Review 2826ba8 P1-5: a duplicate is a real one — a second Amphora record of
   * order 300 for the same physical parcel (the same carrier number on both).
   */
  const twinOf300 = () => {
    world.amphora = [
      ...world.amphora.map((r) => (r.id === "RET 300" ? { ...r, carrier_number: "1Z300" } : r)),
      { ...record("RET 301", "300"), carrier_number: "1Z300" },
    ];
  };

  it("P1-4: a disposition proves its subject is the order's; a second, different disposition is refused, not reported done", async () => {
    twinOf300();
    await imp(true);
    const captured = (await q(`SELECT payload FROM cutover_evidence WHERE subject_kind = 'amphora_record' AND subject_id = 'RET 300'`))[0].payload;
    const facts = { reviewed: captured, duplicate_of: { subject_kind: "amphora_record", subject_id: "RET 301" } };
    expect((await disposeSubject("200", "amphora_record", "RET 300", "duplicate-record", { facts, carried: [gid("300")] })).result)
      .toBe("refused: subject-not-of-order:amphora_record:RET 300");
    const first = subjectDecision("300", "amphora_record", "RET 300", "duplicate-record", { facts, carried: [gid("300")] });
    expect((await disposeFile(fileOf(first)))[0].result).toBe("disposed amphora_record RET 300 as duplicate-record");
    // Replay by decision id (change 4): the same decision is already recorded; the same id changed is refused.
    expect((await disposeFile(fileOf(first)))[0]).toMatchObject({ result: `amphora_record RET 300: decision ${first.decision_id} was already recorded`, refused: [] });
    expect((await disposeFile(fileOf({ ...first, note: "edited" })))[0].result).toBe(`refused: decision-id-reused:${first.decision_id}`);
    // A different decision on a disposed subject is refused, not reported done.
    expect((await disposeSubject("300", "amphora_record", "RET 300", "historical-settled", { facts: { reviewed: captured }, carried: [gid("300")] })).result)
      .toBe("refused: subject-already-disposed:amphora_record:RET 300");
  });

  it("P1-4: a decision some of whose subjects were disposed is held (partially-disposed), never recorded", async () => {
    twinOf300();
    await imp(true);
    const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
    await recordParcelDecision(sys as any, { decisionId: randomUUID(), orderId: "300", payload: { returns: [gid("300")], method: "AMPHORA", amphoraReturnId: "RET 300", labelId: null }, decidedBy: "santi", censusRunId: await publishedRun(env.pg as any), evidence: {} });
    // The decision is recorded but not yet in a registration: a person may still dispose one of its subjects.
    const captured = (await q(`SELECT payload FROM cutover_evidence WHERE subject_kind = 'amphora_record' AND subject_id = 'RET 300'`))[0].payload;
    const twin = { reviewed: captured, duplicate_of: { subject_kind: "amphora_record", subject_id: "RET 301" } };
    expect((await disposeSubject("300", "amphora_record", "RET 300", "duplicate-record", { facts: twin, carried: [gid("300")] })).result)
      .toBe("disposed amphora_record RET 300 as duplicate-record");
    const report = await (await cut()).runRegistrationRecord(sys as any, { write: true, order: "300" });
    expect(report.decisions.map((d) => [d.orderId, d.outcome])).toEqual([["300", "held:partially-disposed"]]);
    expect(report.ok).toBe(false);
  });
});

describe("cutover-registrations — the decided cutover", () => {
  it("every shape ends in a parcel or a disposition, and every postcondition holds — each phase at its boundary", async () => {
    const { decided, imported, gate, paid, report } = await cutOver();
    // D1-A: deciding records nothing; the import phase records through the historical import writer.
    expect(decided.map((d) => [d.parcel, d.result])).toEqual(
      [
        ...["200-1", "300-1", "400-1", "410-1", "420-1", "600-1"].map((p) => [p, "decided"]),
        // Rev 7 B5: the decision writer itself proves the manifest, so a mismatch is refused where the person decides.
        ["700-1", `refused: manifest-mismatch:${gid("700")}:${rli(79)}`],
      ]
    );
    // Decisions run ORDER BY decided_at, id: one decide run shares decided_at, so the order between them is the
    // random ids' — compared as a set, each with its order.
    expect(imported.decisions.map((d) => [d.orderId, d.outcome.split(" ")[0]]).sort()).toEqual([
      ["200", "recorded"], ["300", "recorded"], ["400", "recorded"], ["410", "recorded"], ["420", "recorded"], ["600", "recorded"],
    ]);
    expect(gate.postconditions).toEqual({ b: [], c: [], d: [], e: [], f: [], g: [], h: [] });
    expect(gate.ok).toBe(true);
    expect(paid.postconditions).toEqual({ j: [], k: [] });
    expect(report.postconditions).toEqual({ a: [], b: [], c: [], d: [], e: [], f: [], g: [], h: [], i: [], j: [], k: [], l: [], m: [], n: [] });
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
    expect((await payments(true)).opsItems.unboundPayments).toEqual([]);
  });

  it("Q1 / F4: a payment is SUGGESTED only on the submission row of an order with one legacy submission and one Stripe payment — never prefilled as a decision", async () => {
    world.intents.pi_600 = intent("pi_600");
    await q(`UPDATE orders SET stripe_payment_intent = 'pi_600' WHERE id = '600'`);
    await cutover(true);
    await publishCensus([]);
    const { parseSheet } = await ops();
    // Before any parcel is recorded no submission is linked to one: no payment cell at all.
    expect(parseSheet(await printSheet()).every((r) => r.payment === "" && r.suggested_payment === "" && r.subject_kind !== "submission")).toBe(true);
    await decideAndImport();
    await toPayments();
    const rows = parseSheet(await printSheet());
    const pay = (o: string) => rows.filter((r) => r.order_id === o && r.subject_kind === "submission").map((r) => r.suggested_payment);
    // R1 round 2 (P1-1): the decision column stays empty until a person writes it.
    expect(rows.filter((r) => r.subject_kind === "submission").every((r) => r.payment === "")).toBe(true);
    expect(pay("300")).toEqual(["pi_300"]);
    expect(pay("600")).toEqual(["", ""]); // two submissions: a human binds each
    expect(pay("200")).toEqual([""]); // no PaymentIntent: nothing to suggest
    expect(rows.filter((r) => r.subject_kind !== "submission").every((r) => r.payment === "" && r.suggested_payment === "")).toBe(true);
    // Each submission row names a real legacy submission, suggested into its return's parcel.
    const subs = await q(`SELECT id::text FROM return_submissions WHERE order_id = '300'`);
    expect(rows.filter((r) => r.order_id === "300" && r.subject_kind === "submission").map((r) => [r.subject_id, r.suggested_parcel]))
      .toEqual([[subs[0].id, "300-1"]]);
  });

  it("Codex F4 repro: refund and credit submissions sharing one registration and Shopify return each get their own binding", async () => {
    await decideAndImport();
    await toPayments();
    const { bind, sheet, parseSheet, SHEET_COLUMNS } = await ops();
    // Legacy reconstruction's mixed tender: a second (credit) submission in 300's return and registration.
    const [a] = await q(`SELECT s.id, k.registration_id, k.shopify_return_id FROM return_submissions s
                           JOIN registration_links k ON k.submission_id = s.id WHERE s.order_id = '300'`);
    const [b] = await q(
      `INSERT INTO return_submissions (order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, accepted_at)
       SELECT order_id, state, provenance, 'credit', return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, accepted_at FROM return_submissions WHERE id = $1 RETURNING id`,
      [a.id]
    );
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
             SELECT registration_id, $2, order_id, shopify_return_id, decided_by, decision_id FROM registration_links WHERE submission_id = $1`,
      [a.id, b.id]);
    const rows = parseSheet(await printSheet()).filter((r) => r.order_id === "300");
    for (const r of rows) {
      r.parcel = r.suggested_parcel;
      if (r.subject_kind === "submission") r.payment = r.subject_id === a.id ? "pi_300" : "free";
    }
    expect(rows.filter((r) => r.subject_kind === "submission").map((r) => r.subject_id).sort()).toEqual([a.id, b.id].sort());
    const csv = [SHEET_COLUMNS.join(","), ...rows.map((r) => SHEET_COLUMNS.map((c) => r[c]).join(","))].join("\n") + "\n";
    const [out] = await bind(sys as any, csv, "santi", { write: true });
    expect(out.result).toContain(`payment ${a.id}: paid pi_300`);
    expect(out.result).toContain(`payment ${b.id}: free`);
    expect(await q(`SELECT s.tender, s.payment_provenance, p.stripe_payment_intent FROM return_submissions s
                      LEFT JOIN order_payments p ON p.id = s.payment_id WHERE s.order_id = '300' ORDER BY s.tender`)).toEqual([
      { tender: "credit", payment_provenance: "free", stripe_payment_intent: null },
      { tender: "refund", payment_provenance: "paid", stripe_payment_intent: "pi_300" },
    ]);
  });

  it("F4: a submission row that is not a legacy submission of the parcel's returns is refused", async () => {
    await decideAndImport();
    await toPayments();
    const { bind, sheet, parseSheet, SHEET_COLUMNS } = await ops();
    const [foreign] = await q(`SELECT id FROM return_submissions WHERE order_id = '200'`);
    const rows = parseSheet(await printSheet()).filter((r) => r.order_id === "300");
    for (const r of rows) {
      r.parcel = r.suggested_parcel;
      if (r.subject_kind === "submission") Object.assign(r, { subject_id: foreign.id, payment: "free" });
    }
    const csv = [SHEET_COLUMNS.join(","), ...rows.map((r) => SHEET_COLUMNS.map((c) => r[c]).join(","))].join("\n") + "\n";
    expect((await bind(sys as any, csv, "santi", { write: true }))[0].result).toMatch(/^refused: submission .* is not a legacy submission/);
    expect(await q(`SELECT payment_provenance FROM return_submissions WHERE id = $1`, [foreign.id])).toEqual([{ payment_provenance: null }]);
  });

  it("Q1: a payment that is not this order's succeeded Stripe read is refused and writes nothing", async () => {
    await decideAndImport();
    await toPayments();
    const { bind, parseSheet } = await ops();
    // On a Shopify return row a payment is refused outright (F4: it is decided per submission).
    const onReturn = parseSheet(await operatorSheet()).filter((r) => r.order_id === "300");
    onReturn.forEach((r) => r.subject_kind === "shopify_return" && (r.payment = "pi_300"));
    expect((await bind(sys as any, await csvOf(onReturn), "santi", { write: true }))[0].result).toMatch(/payment on a shopify_return row/);
    const rows = parseSheet(await operatorSheet()).filter((r) => r.order_id === "300");
    const [sub300] = await q(`SELECT id FROM return_submissions WHERE order_id = '300'`);
    rows.forEach((r) => r.subject_kind === "submission" && (r.payment = "pi_other"));
    expect((await bind(sys as any, await csvOf(rows), "santi", { write: true }))[0].result).toMatch(/^refused: payment pi_other is not a Stripe payment read/);
    // Read, but not succeeded: the binding is refused.
    await q(`UPDATE cutover_evidence SET payload = jsonb_set(payload, '{status}', '"canceled"') WHERE subject_id = 'pi_300'`);
    rows.forEach((r) => r.subject_kind === "submission" && (r.payment = "pi_300"));
    expect((await bind(sys as any, await csvOf(rows), "santi", { write: true }))[0].result)
      .toMatch(new RegExp(`^payment ${sub300.id}: refused: payment-no-succeeded-stripe-evidence:pi_300`));
    expect(await q(`SELECT count(*)::int AS n FROM order_payments`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT payment_provenance FROM return_submissions WHERE order_id = '300'`)).toEqual([{ payment_provenance: null }]);
    expect((await payments(true)).postconditions.j).toContainEqual(expect.objectContaining({ problem: "paid-state submission with no payment and not free" }));
  });

  it("R1-A7: the regenerated sheet carries each recorded decision by id with its grouping; bind acts on exactly that membership; refusals exit the CLI 1", async () => {
    await cutOver();
    const { sheet, parseSheet, bind, unresolvedOf } = await ops();
    const rows = parseSheet(await printSheet()).filter((r) => r.order_id === "600");
    const [decision] = await q(`SELECT id::text AS id FROM parcel_decisions WHERE order_id = '600' AND evidence ->> 'sheetParcel' = '600-1'`);
    // The operator grouped 600a and 600b (suggested 600-1 and 600-2) into ONE parcel: the sheet says so, by id.
    const returns = rows.filter((r) => r.subject_kind === "shopify_return");
    expect(returns.map((r) => [r.subject_id, r.parcel, r.suggested_parcel, r.decision_id])).toEqual([
      [gid("600a"), "600-1", "600-1", decision.id],
      [gid("600b"), "600-1", "600-1", decision.id],
    ]);
    expect(rows.filter((r) => r.subject_kind === "submission").every((r) => r.decision_id === decision.id)).toBe(true);

    // A subset of the recorded parcel never binds as it (containment is not identity).
    const subset = rows.filter((r) => r.subject_id !== gid("600b"));
    const [partial] = await bind(sys as any, await csvOf(subset), "santi", { write: false });
    expect(partial.result).toMatch(/^refused: .*membership differs from decision/);
    // Rows without the decision's id are refused, never matched by position or content.
    const [anonymous] = await bind(sys as any, await csvOf(rows.map((r) => ({ ...r, decision_id: "" }))), "santi", { write: false });
    expect(anonymous.result).toMatch(/^refused: no decision_id on its rows/);
    // Another parcel's id on these rows is refused.
    const [other] = await q(`SELECT id::text AS id FROM parcel_decisions WHERE order_id = '300' LIMIT 1`);
    const [wrong] = await bind(sys as any, await csvOf(rows.map((r) => ({ ...r, decision_id: other.id }))), "santi", { write: false });
    expect(wrong.result).toMatch(/^refused: .*decision .* is order 300's/);
    // R1 round 2 (P1-3): typed refusals, labelled by parcel — never read from the text.
    expect(Array.from(new Set(unresolvedOf([partial, anonymous, wrong]).map((u) => u.split(":")[0])))).toEqual(["600-1"]);
    expect([partial, anonymous, wrong].every((o) => o.refused.length > 0)).toBe(true);
    expect(partial.refused.length).toBeGreaterThan(0);

    // The exact rows, as the sheet gave them: accepted.
    const [exact] = await bind(sys as any, await csvOf(rows), "santi", { write: false });
    expect(exact.refused).toEqual([]);
    expect(unresolvedOf([exact])).toEqual([]);
  });

  it("D1-A: a binding before the parcel is recorded is refused (decide records nothing)", async () => {
    // A binding is asked for (the customer was told about 300's parcel): it cannot land before the parcel is recorded.
    await q(`UPDATE orders SET last_tracking_key = 'received', last_tracking_locator = 'X' WHERE id = '300'`);
    await cutover(true);
    await publishCensus([]);
    await (await ops()).decide(sys as any, await operatorSheet(), "santi", { write: true });
    await toPayments();
    const [out] = await (await ops()).bind(sys as any, await csvOf((await ops()).parseSheet(await operatorSheet()).filter((r) => r.order_id === "300")), "santi", { write: true });
    expect(out.result).toMatch(/the parcel is not recorded yet/);
    expect(out.refused).toContainEqual(expect.stringMatching(/the parcel is not recorded yet/));
  });

  it("Q1: an unreadable PaymentIntent stops the payments phase (no partial evidence)", async () => {
    world.intents.pi_300 = "unreadable";
    await decideAndImport();
    await advanceThrough("0023");
    await expect(payments(true)).rejects.toThrow(/Stripe PaymentIntent pi_300 unreadable/);
    expect(await q(`SELECT count(*)::int AS n FROM cutover_evidence WHERE subject_kind = 'stripe_payment'`)).toEqual([{ n: 0 }]);
  });

  it("Q1: a succeeded payment no submission owns is an ops item", async () => {
    world.intents.pi_400 = intent("pi_400");
    await q(`UPDATE orders SET stripe_payment_intent = 'pi_400' WHERE id = '400'`);
    await decideAndImport();
    await toPayments();
    // The operator decides 400's submission took no portal payment (the prefill is a suggestion).
    const { bind, parseSheet } = await ops();
    const rows = parseSheet(await operatorSheet()).map((r) => (r.order_id === "400" && r.subject_kind === "submission" ? { ...r, payment: "free" } : r));
    await bind(sys as any, await csvOf(rows), "santi", { write: true });
    expect(await q(`SELECT payment_provenance FROM return_submissions WHERE order_id = '400'`)).toEqual([{ payment_provenance: "free" }]);
    expect((await payments(true)).opsItems.unboundPayments).toEqual([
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
      .toEqual({ ok: true, text: "bound (milestone:in_transit historical)" });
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
    await decideAndImport();
    await toPayments();
    const { bind, sheet, parseSheet } = await ops();
    // 300's prefilled confirmation is cleared by the operator: left unbound.
    const rows = parseSheet(await operatorSheet()).map((r) => (r.order_id === "300" ? { ...r, notification: "" } : r));
    // R1 round 2 (P1-1): the key is a SUGGESTION, never a prefilled decision.
    const printed = parseSheet(await printSheet()).filter((r) => r.order_id === "300" && r.subject_kind !== "submission");
    expect(printed.map((r) => [r.notification, r.suggested_notification])).toEqual([["", "received"], ["", "received"]]);
    await bind(sys as any, await csvOf(rows), "santi", { write: true });
    // The final check runs on the final schema (D1-A; postcondition l needs drizzle/0037).
    await advanceThrough(lastMigration());
    const report = await final();
    expect(report.postconditions.l).toEqual([{ problem: "mapped notification neither bound nor disposed", id: "300" }]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE registration_id IS NOT NULL`)).toEqual([{ n: 0 }]);
    expect(report.opsItems.unmappedHistory).toEqual([
      { order_id: "200", key: "devuelto", locator: "PQ200", registration_id: expect.any(String) },
    ]);
    expect(report.opsItems.unboundHistory).toEqual([{ order_id: "300", key: "received", locator: "X" }]);
    // 400's nudge-only row is evidence, not an item.
    expect(await q(`SELECT key, nudge_stage FROM notification_history WHERE order_id = '400'`)).toEqual([{ key: null, nudge_stage: 1 }]);
  });

  it("Rev 4 (A7 = B): a mapped notification no parcel can be bound to blocks (l) and the gate until disposed — audited, once, never with a binding", async () => {
    await q(`UPDATE orders SET last_tracking_key = 'received', last_tracking_locator = 'X' WHERE id = '300'`);
    await q(`UPDATE orders SET last_tracking_key = 'devuelto' WHERE id = '410'`);
    await decideAndImport();
    await disposeRow(51, "not-a-return");
    await disposeRow(71, "paid-outside");
    await disposeSubject("700", "shopify_return", gid("700"), "historical-settled");
    await toPayments();
    const { bind, parseSheet } = await ops();
    // 300's history is not bound (the operator cleared the prefilled confirmation).
    await bind(sys as any, await csvOf(parseSheet(await operatorSheet()).map((r) => (r.order_id === "300" ? { ...r, notification: "" } : r))), "santi", { write: true });
    await advanceThrough(lastMigration());
    const L = { problem: "mapped notification neither bound nor disposed", id: "300" };
    expect((await final()).postconditions.l).toEqual([L]);
    const { judgeActivation, takeInventory, draftRecord } = await import("@/lib/cutover/activation");
    const record = { ...draftRecord(await takeInventory()), signedBy: "santi", evidence: "e" };
    for (const e of Object.values(record.expected)) e!.why = "reviewed";
    expect(judgeActivation(await takeInventory(), record).ownershipGaps).toEqual([{ postcondition: "l", ...L }]);

    const note = "two parcels, customer told about neither by number";
    const dispose = async (orderId: string, key: string, write = true) =>
      (await disposeFile(fileOf(notificationDecision(orderId, key, { note })), write))[0].result;
    // Refusals: unknown id, an unmapped key, a bound row, a key other than the row's — nothing written.
    expect(await dispose("999", "received")).toBe("refused: notification-not-disposable:999");
    expect(await dispose("410", "devuelto")).toBe("refused: notification-unmapped-key:410");
    expect(await dispose("200", "in_transit")).toBe("refused: notification-not-disposable:200");
    expect(await dispose("300", "in_transit")).toBe("refused: notification-not-disposable:300");
    // Dry by default.
    expect(await dispose("300", "received", false)).toMatch(/^would dispose notification 300 as unbindable/);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_dispositions WHERE subject_kind = 'notification'`)).toEqual([{ n: 0 }]);
    const decision = notificationDecision("300", "received", { note });
    expect((await disposeFile(fileOf(decision)))[0].result).toBe("disposed notification 300 as unbindable");
    expect(await q(`SELECT order_id, subject_id, notification_order_id, disposition, decided_by, decision ->> 'note' AS note, evidence ->> 'key' AS key,
                           decision_id::text AS decision_id
                      FROM parcel_dispositions WHERE subject_kind = 'notification'`)).toEqual([
      { order_id: "300", subject_id: "300", notification_order_id: "300", disposition: "unbindable", decided_by: "santi",
        note, key: "received", decision_id: decision.decision_id },
    ]);
    // The same decision again is a replay; another decision on the disposed row is refused.
    expect((await disposeFile(fileOf(decision)))[0].refused).toEqual([]);
    expect(await dispose("300", "received")).toBe("refused: notification-already-disposed:300");
    expect((await final()).postconditions.l).toEqual([]);
    expect((await final()).opsItems.unboundHistory).toEqual([]);
    expect(judgeActivation(await takeInventory(), record).pass).toBe(true);
    // Bound XOR disposed: the disposed row can no longer be bound.
    const [reg] = await q(`SELECT id FROM parcel_registrations WHERE order_id = '300'`);
    const { bindNotificationHistory } = await import("@/lib/parcels/cutover");
    expect(await bindNotificationHistory(sys as any, { orderId: "300", registrationId: reg.id, key: "received", by: "bea" })).toEqual({ ok: false, refusal: "history-disposed:300" });
    expect(await q(`SELECT registration_id FROM notification_history WHERE order_id = '300'`)).toEqual([{ registration_id: null }]);
  }, 30_000);

  it("R1 round 2 (P2-1, P2-2): bound XOR disposed holds at the database whatever writes; the dry bind decides as the write; l rejects a contradiction", async () => {
    await cutOver();
    // 200's history is bound (cutOver). A disposition written past every writer is refused by 0037's trigger.
    await expect(q(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by, decision_id, decision)
                    VALUES ('200', 'notification', '200', '200', 'unbindable', '{}', 'x', gen_random_uuid(), '{}'::jsonb)`)).rejects.toThrow(/notification-bound:200/);
    // A disposed row cannot be bound by a direct write either.
    await q(`INSERT INTO notification_history (order_id, key, nudge_stage, source) VALUES ('300', 'received', 0, 'orders')
             ON CONFLICT (order_id) DO UPDATE SET key = 'received', registration_id = NULL, bound_by = NULL, bound_at = NULL`);
    const { bind, parseSheet, sheet } = await ops();
    expect((await disposeFile(fileOf(notificationDecision("300", "received"))))[0].refused).toEqual([]);
    const [reg300] = await q(`SELECT id FROM parcel_registrations WHERE order_id = '300'`);
    await expect(q(`UPDATE notification_history SET registration_id = $1, bound_by = 'x', bound_at = now() WHERE order_id = '300'`, [reg300.id]))
      .rejects.toThrow(/history-disposed:300/);
    // P2-2: the dry bind of the disposed row refuses exactly as the write does (typed).
    const rows = parseSheet(await printSheet("300")).map((r) => (r.subject_kind === "submission" ? r : { ...r, notification: "received" }));
    const [dry] = await bind(sys as any, await csvOf(rows), "santi", { write: false });
    const [wet] = await bind(sys as any, await csvOf(rows), "santi", { write: true });
    expect(dry.refused).toEqual(["notification: history-disposed:300"]);
    expect(wet.refused).toEqual(dry.refused);
    // P2-1: a contradiction written with the triggers off is still rejected by l (and so by the gate).
    await q(`ALTER TABLE notification_history DISABLE TRIGGER notification_history_binding_exclusive`);
    await q(`UPDATE notification_history SET registration_id = $1, bound_by = 'x', bound_at = now() WHERE order_id = '300'`, [reg300.id]);
    await q(`ALTER TABLE notification_history ENABLE TRIGGER notification_history_binding_exclusive`);
    expect((await final()).postconditions.l).toEqual([{ problem: "notification both bound and disposed", id: "300" }]);
  }, 30_000);

  it("Rev 4 (0037): a disposition has exactly one target per kind", async () => {
    await advanceThrough(lastMigration());
    await q(`INSERT INTO notification_history (order_id, key, nudge_stage, source) VALUES ('300', 'received', 0, 'orders')`);
    const bad = (sql: string) => expect(q(sql)).rejects.toThrow(/parcel_dispositions_(target|disposition|notification)/);
    // A notification disposition must name its row, as its subject too.
    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by, decision_id, decision) VALUES ('300', 'notification', '300', 'unbindable', '{}', 's', gen_random_uuid(), '{}'::jsonb)`);
    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by, decision_id, decision) VALUES ('300', 'notification', '301', '300', 'unbindable', '{}', 's', gen_random_uuid(), '{}'::jsonb)`);
    // Another kind names no notification, and only its own dispositions.
    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by, decision_id, decision) VALUES ('300', 'label', '7', '300', 'never-shipped', '{}', 's', gen_random_uuid(), '{}'::jsonb)`);
    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by, decision_id, decision) VALUES ('300', 'label', '7', 'unbindable', '{}', 's', gen_random_uuid(), '{}'::jsonb)`);
    // The reference is a real history row.
    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by, decision_id, decision) VALUES ('999', 'notification', '999', '999', 'unbindable', '{}', 's', gen_random_uuid(), '{}'::jsonb)`);
    await q(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by, decision_id, decision) VALUES ('300', 'notification', '300', '300', 'unbindable', '{}', 's', gen_random_uuid(), '{}'::jsonb)`);
  }, 30_000);

  it("Q4: history bound to one parcel cannot be bound to another of the order", async () => {
    await cutOver();
    const [d] = await q(`INSERT INTO parcel_decisions (order_id, payload, decided_by, evidence) VALUES ('200', '{"kind":"test"}', 'santi', '{}') RETURNING id`);
    const [other] = await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, order_id, origin, state, decision_id) VALUES ('es', 'order-record', '200', 'legacy', 'live', $1) RETURNING id`, [d.id]);
    const { bindNotificationHistory } = await import("@/lib/parcels/cutover");
    expect(await bindNotificationHistory(sys as any, { orderId: "200", registrationId: other.id, key: "in_transit", by: "bea" }))
      .toEqual({ ok: false, refusal: "history-not-bindable:200" });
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
    // Codex P2-3: 400's attempt keeps its id and verification; with no submitted stamp, submitted_at falls back to the verification.
    expect(await q(`SELECT id, state, decided_by, source, submitted_at = '2026-10-02T10:00:00Z'::timestamptz AS fallback,
                           decided_at = '2026-10-02T10:00:00Z'::timestamptz AS decided FROM tracking_attempts WHERE id = $1`, [ATTEMPT_400]))
      .toEqual([{ id: ATTEMPT_400, state: "verified", decided_by: "ops", source: "legacy_order", fallback: true, decided: true }]);
  });

  it("--write twice is identical (the import phase, at its boundary)", async () => {
    await decideAndImport();
    const first = await state();
    const again = await cutover(true);
    expect(again.evidenceWritten).toBe(0);
    // Every decision is recorded (the undecidable manifest was refused at `decide`): nothing is pending.
    expect(again.decisions).toEqual([]);
    expect(await state()).toEqual(first);
  });
});

describe("Addendum S2 = A: one parcel carries lines of several submissions; the SELF lane and the legacy attempt's owner are the submission's own record", { timeout: 60_000 }, () => {
  const ATTEMPT_910 = "91091091-0910-4910-8910-000000000910";
  const ATTEMPT_920 = "92092092-0920-4920-8920-000000000920";
  const ATTEMPT_930 = "93093093-0930-4930-8930-000000000930";
  const ATTEMPT_940 = "94094094-0940-4940-8940-000000000940";
  const ATTEMPT_950 = "95095095-0950-4950-8950-000000000950";
  const ATTEMPT_960 = "96096096-0960-4960-8960-000000000960";
  afterEach(() => {
    for (const k of Object.keys(S2_DECIDED)) delete S2_DECIDED[k];
  });
  const items = (...skus: string[]) => skus.map((sku) => ({ sku, quantity: "1", quantity_received: "1" }));

  /** #314165: ONE Amphora parcel (DHL) booked for the AMPHORA submission, carrying its return AND the later SELF submission's; the order's method overwritten to SELF, its locator Amphora's number, no customer tracking. Both rows settled by hand. */
  async function shape314165() {
    await order("900", { method: "SELF", locator: "JJD-900", carrier: "DHP" });
    await q(`UPDATE orders SET tracking_submitted_at = NULL WHERE id = '900'`);
    await row(91, "900", gid("900a"));
    await row(92, "900", gid("900b"));
    await q(`UPDATE productsorder SET refunded = true WHERE id IN (91, 92)`);
    world.returns["900"] = [
      { id: gid("900a"), status: "CLOSED", lines: manifestOf([91]) },
      { id: gid("900b"), status: "CLOSED", lines: manifestOf([92]) },
    ];
    world.amphora.push({ ...record("SHP 900", "900"), carrier: "DHP", carrier_number: "JJD900", items: [...items("SKU-91", "SKU-92"), { sku: "SKU-90", quantity: "1", quantity_received: "0" }] });
    return { amphoraSub: await legacySubmission("900", [91], "refund", "AMPHORA"), selfSub: await legacySubmission("900", [92], "refund", "SELF") };
  }

  it("#314165's shape: one registration, two links, each line owned by its own submission, two AMPHORA shipments, two historical reservations, no attempt — every postcondition holds", async () => {
    const { amphoraSub, selfSub } = await shape314165();
    const { decided, report } = await cutOver();
    expect(decided.filter((d) => d.orderId === "900").map((d) => [d.parcel, d.result])).toEqual([["900-1", "decided"]]);
    expect(report.postconditions).toEqual({ a: [], b: [], c: [], d: [], e: [], f: [], g: [], h: [], i: [], j: [], k: [], l: [], m: [], n: [] });
    const regs = await q(`SELECT id, amphora_return_id, locator, carrier FROM parcel_registrations WHERE order_id = '900'`);
    expect(regs).toEqual([{ id: expect.any(String), amphora_return_id: "SHP 900", locator: "JJD900", carrier: "DHP" }]);
    const reg = regs[0].id;
    expect((await q(`SELECT submission_id FROM registration_links WHERE registration_id = $1 ORDER BY submission_id`, [reg])).map((r) => r.submission_id).sort())
      .toEqual([amphoraSub, selfSub].sort());
    expect(await q(`SELECT productsorder_id, submission_id FROM parcel_lines WHERE registration_id = $1 ORDER BY productsorder_id`, [reg])).toEqual([
      { productsorder_id: 91, submission_id: amphoraSub },
      { productsorder_id: 92, submission_id: selfSub },
    ]);
    // Each submission keeps its own lane; both travel in the one Amphora parcel.
    expect(await q(`SELECT s.id, s.return_method, sh.method, sh.registration_id FROM return_submissions s JOIN return_shipments sh ON sh.submission_id = s.id
                     WHERE s.order_id = '900' ORDER BY s.return_method`)).toEqual([
      { id: amphoraSub, return_method: "AMPHORA", method: "AMPHORA", registration_id: reg },
      { id: selfSub, return_method: "SELF", method: "AMPHORA", registration_id: reg },
    ]);
    expect(await q(`SELECT productsorder_id, source FROM receipt_reservations WHERE registration_id = $1 ORDER BY productsorder_id`, [reg])).toEqual([
      { productsorder_id: 91, source: "historical" },
      { productsorder_id: 92, source: "historical" },
    ]);
    expect(await q(`SELECT t.id FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id WHERE sh.order_id = '900'`)).toEqual([]);
    expect(report.opsItems.legacySelfAwaitingTracking.filter((x: any) => x.order_id === "900")).toEqual([]);
  });

  it("the decide sheet shows what the grouping is decided from: each row's owner with its own method, the record's items, the order's tracking evidence", async () => {
    const { amphoraSub, selfSub } = await shape314165();
    await cutover(true);
    await publishCensus([]);
    const rows = (await ops()).parseSheet(await printSheet("900"));
    const facts = Object.fromEntries(rows.filter((r) => r.subject_kind === "row").map((r) => [r.subject_id, r.owner_method]));
    expect(facts).toEqual({ 91: `${amphoraSub}:AMPHORA`, 92: `${selfSub}:SELF` });
    expect(rows.find((r) => r.subject_kind === "amphora_record")!.skus).toBe("SKU-91:1/1 SKU-92:1/1 SKU-90:1/0");
    // No customer attempt on #314165: the tracking evidence is empty though the order holds a locator.
    expect(rows.filter((r) => r.subject_kind !== "row").map((r) => r.order_tracking)).toEqual(["", "", ""]);
    expect(rows.find((r) => r.subject_kind === "amphora_record")!.order_locator).toBe("JJD-900");
    // A SELF order with a customer attempt shows its id, stamps and verifier.
    const of400 = (await ops()).parseSheet(await printSheet("400")).find((r) => r.subject_kind === "shopify_return")!;
    expect(of400.order_tracking).toMatch(new RegExp(`^attempt ${ATTEMPT_400} submitted 2026-10-01.* verified 2026-10-02.* by ops$`));
  });

  it("A1: a SELF return's tracking survives a later AMPHORA submission overwriting the order's method — the attempt lands on the SELF submission's own shipment", async () => {
    await order("910", { method: "AMPHORA", locator: "TRK910", carrier: "NACEX", attempt: ATTEMPT_910 });
    await row(911, "910", gid("910a"));
    await row(912, "910", gid("910b"));
    world.returns["910"] = [
      { id: gid("910a"), status: "OPEN", lines: manifestOf([911]) },
      { id: gid("910b"), status: "OPEN", lines: manifestOf([912]) },
    ];
    // The SELF return's Amphora ticket carries the customer's number; the AMPHORA return's record its DHL number.
    world.amphora.push({ ...record("RET 911", "910"), carrier: "NACEX", carrier_number: "TRK910", items: items("SKU-911") });
    world.amphora.push({ ...record("RET 910", "910"), carrier: "DHP", carrier_number: "JJD910", items: items("SKU-912") });
    const selfSub = await legacySubmission("910", [911], "refund", "SELF");
    await legacySubmission("910", [912], "refund", "AMPHORA");
    const { report } = await cutOver();
    expect(report.postconditions.g).toEqual([]);
    expect(await q(`SELECT t.id, t.locator, t.source, sh.submission_id, sh.method FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id
                     WHERE sh.order_id = '910'`)).toEqual([{ id: ATTEMPT_910, locator: "TRK910", source: "legacy_order", submission_id: selfSub, method: "SELF" }]);
    expect(report.ok).toBe(true);
  });

  it("A1: two submissions recorded SELF that may take tracking — the attempt has no owner, nothing is imported, and g lists the live attempt", async () => {
    await order("920", { method: "SELF", locator: "TRK920", carrier: "NACEX", attempt: ATTEMPT_920 });
    await row(921, "920", gid("920a"));
    await row(922, "920", gid("920b"));
    world.returns["920"] = [
      { id: gid("920a"), status: "OPEN", lines: manifestOf([921]) },
      { id: gid("920b"), status: "OPEN", lines: manifestOf([922]) },
    ];
    await legacySubmission("920", [921], "refund", "SELF");
    await legacySubmission("920", [922], "refund", "SELF");
    const { gate } = await cutOver();
    expect(await q(`SELECT t.id FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id WHERE sh.order_id = '920'`)).toEqual([]);
    expect(gate.postconditions.g).toContainEqual(expect.objectContaining({ problem: "legacy attempt not imported", id: "920" }));
  });

  /** One SELF return whose customer's Amphora ticket carries the customer's number (#313359 and the 18 of rehearsal 4). */
  async function selfWithTicket(id: string, attempt: string, ticketNumber: string, subMethod = "SELF") {
    await order(id, { method: "SELF", locator: `TRK${id}`, carrier: "NACEX", attempt, verifiedBy: "ops" });
    await row(Number(id) + 1, id, gid(`${id}a`));
    world.returns[id] = [{ id: gid(`${id}a`), status: "OPEN", lines: manifestOf([Number(id) + 1]) }];
    world.amphora.push({ ...record(`RET ${id}`, id), carrier: "NACEX", carrier_number: ticketNumber, items: items(`SKU-${Number(id) + 1}`) });
    return legacySubmission(id, [Number(id) + 1], "refund", subMethod);
  }

  it("A2 (A4): a single SELF return with an Amphora ticket is SUGGESTED in its owner's own lane (SELF), and taking it imports the attempt", async () => {
    const sub = await selfWithTicket("930", ATTEMPT_930, "TRK930");
    await cutover(true);
    await publishCensus([]);
    const rows = (await ops()).parseSheet(await printSheet("930"));
    expect(rows.filter((r) => r.subject_kind !== "row").map((r) => [r.subject_kind, r.method, r.amphora_return_id])).toEqual([
      ["amphora_record", "SELF", "RET 930"],
      ["shopify_return", "SELF", "RET 930"],
    ]);
    expect(rows.find((r) => r.subject_kind === "row")!.owner_method).toBe(`${sub}:SELF`);
    expect(rows[0].order_tracking).toMatch(new RegExp(`^attempt ${ATTEMPT_930} submitted .* verified .* by ops$`));
    const { report } = await cutOver();
    expect(report.postconditions.g).toEqual([]);
    expect(await q(`SELECT t.id, t.state, t.decided_by, sh.submission_id, sh.method FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id
                     WHERE sh.order_id = '930'`)).toEqual([{ id: ATTEMPT_930, state: "verified", decided_by: "ops", submission_id: sub, method: "SELF" }]);
  });

  it("A4: the same return decided AMPHORA leaves its customer's attempt without a SELF-lane destination — g lists it (rehearsal 4's 18 dropped attempts)", async () => {
    await selfWithTicket("930", ATTEMPT_930, "TRK930");
    S2_DECIDED["930"] = () => ({ parcel: "930-1", method: "AMPHORA", amphora: "RET 930", lead: gid("930a") });
    const { gate } = await cutOver();
    expect(await q(`SELECT t.id FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id WHERE sh.order_id = '930'`)).toEqual([]);
    expect(gate.postconditions.g).toContainEqual(expect.objectContaining({ problem: "legacy attempt not imported", id: "930" }));
  });

  it("A4: a parcel whose carrier number contradicts the order's tracking is no destination — nothing imported, g lists it", async () => {
    await selfWithTicket("940", ATTEMPT_940, "OTHER940");
    S2_DECIDED["940"] = () => ({ parcel: "940-1", method: "SELF", amphora: "RET 940", lead: gid("940a") });
    const { gate } = await cutOver();
    expect(await q(`SELECT locator FROM parcel_registrations WHERE order_id = '940'`)).toEqual([{ locator: "OTHER940" }]);
    expect(await q(`SELECT t.id FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id WHERE sh.order_id = '940'`)).toEqual([]);
    expect(gate.postconditions.g).toContainEqual(expect.objectContaining({ problem: "legacy attempt not imported", id: "940" }));
  });

  it("A4: reconciled history — the only submission recorded SELF is a reconciliation record, which takes no tracking — carries no obligation", async () => {
    const sub = await selfWithTicket("950", ATTEMPT_950, "TRK950");
    await q(`UPDATE return_submissions SET state = 'reconciled' WHERE id = $1`, [sub]);
    await q(`UPDATE submission_lines SET submission_state = 'reconciled' WHERE submission_id = $1`, [sub]);
    S2_DECIDED["950"] = () => ({ parcel: "950-1", method: "AMPHORA", amphora: "RET 950", lead: gid("950a") });
    const { report } = await cutOver();
    expect(await q(`SELECT t.id FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id WHERE sh.order_id = '950'`)).toEqual([]);
    expect(report.postconditions.g.filter((r: any) => r.id === "950")).toEqual([]);
  });

  it("A4 provenance (Codex P1-1): an Amphora number that replaced the customer's locator is not the customer's tracking — nothing imported, g lists it", async () => {
    // The customer's verified attempt A survives an AMPHORA submission; Amphora's webhook then wrote ITS number (JJD960) into the order's locator.
    await order("960", { method: "AMPHORA", locator: "JJD960", carrier: "DHP", attempt: ATTEMPT_960, verifiedBy: "ops" });
    await row(961, "960", gid("960a"));
    await row(962, "960", gid("960b"));
    world.returns["960"] = [
      { id: gid("960a"), status: "OPEN", lines: manifestOf([961]) },
      { id: gid("960b"), status: "OPEN", lines: manifestOf([962]) },
    ];
    // The SELF return's Amphora ticket has no number; the AMPHORA return's record holds JJD960.
    world.amphora.push({ ...record("RET 961", "960"), carrier: null, carrier_number: null, items: items("SKU-961") });
    world.amphora.push({ ...record("RET 960", "960"), carrier: "DHP", carrier_number: "JJD960", items: items("SKU-962") });
    await legacySubmission("960", [961], "refund", "SELF");
    await legacySubmission("960", [962], "refund", "AMPHORA");
    S2_DECIDED["960"] = (r) =>
      r.subject_id === gid("960a") || r.subject_id === "RET 961"
        ? { parcel: "960-S", method: "SELF", amphora: "RET 961", lead: gid("960a") }
        : { parcel: "960-A", method: "AMPHORA", amphora: "RET 960", lead: gid("960b") };
    const { gate } = await cutOver();
    expect(await q(`SELECT t.id FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id WHERE sh.order_id = '960'`)).toEqual([]);
    expect(gate.postconditions.g).toContainEqual(expect.objectContaining({ problem: "legacy attempt not imported", id: "960" }));
  });

  it("A4 (Codex P2-1): an attempt id already stored on another shipment is not inserted again — the record phase completes and g lists it", async () => {
    // 970's snapshot names 400's attempt id: whichever order imports it first, the other is listed, nothing throws.
    await order("970", { method: "SELF", locator: "TRK970", carrier: "NACEX", attempt: ATTEMPT_400 });
    await row(971, "970", gid("970a"));
    world.returns["970"] = [{ id: gid("970a"), status: "OPEN", lines: manifestOf([971]) }];
    world.amphora.push({ ...record("RET 970", "970"), carrier: "NACEX", carrier_number: "TRK970", items: items("SKU-971") });
    await legacySubmission("970", [971], "refund", "SELF");
    const { gate } = await cutOver();
    expect(await q(`SELECT count(*)::int AS n FROM tracking_attempts WHERE id = $1`, [ATTEMPT_400])).toEqual([{ n: 1 }]);
    expect(gate.postconditions.g.filter((r: any) => r.problem === "legacy attempt not imported").map((r: any) => r.id)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^(400|970)$/)])
    );
  });

  it("A4: the imported attempt must keep what the order recorded — a verified attempt stored as under review does not satisfy g", async () => {
    await cutOver();
    expect((await final()).postconditions.g).toEqual([]);
    await q(`ALTER TABLE tracking_attempts DISABLE TRIGGER USER`);
    await q(`UPDATE tracking_attempts SET state = 'submitted', decided_by = NULL, decided_at = NULL WHERE id = $1`, [ATTEMPT_400]);
    await q(`ALTER TABLE tracking_attempts ENABLE TRIGGER USER`);
    expect((await final()).postconditions.g).toContainEqual(expect.objectContaining({ problem: "legacy attempt not imported", id: "400" }));
  });

  it("A1: the attempt's own id must be found with its number, source and owner's shipment — a conflicting attempt does not satisfy it", async () => {
    await cutOver();
    const ok = await final();
    expect(ok.postconditions.g).toEqual([]);
    await q(`ALTER TABLE tracking_attempts DISABLE TRIGGER USER`);
    await q(`UPDATE tracking_attempts SET locator = 'OTHER410' WHERE id = $1`, [ATTEMPT_410]);
    await q(`UPDATE tracking_attempts SET source = 'amphora_override' WHERE id = $1`, [ATTEMPT_400]);
    await q(`ALTER TABLE tracking_attempts ENABLE TRIGGER USER`);
    const g = (await final()).postconditions.g;
    expect(g).toContainEqual(expect.objectContaining({ problem: "legacy attempt not imported", id: "400" }));
    expect(g).toContainEqual(expect.objectContaining({ problem: "legacy attempt not imported", id: "410" }));
  });
});

describe("cutover-registrations — each postcondition fails on its seeded violation", () => {
  const failsOn = async (letter: string) => {
    const report = await final();
    expect(report.ok).toBe(false);
    expect(report.postconditions[letter].length).toBeGreaterThan(0);
  };
  beforeEach(async () => {
    expect((await cutOver()).report.ok).toBe(true);
  });

  it("(m) Q5 = A: a W4 approval exists — the cutover carries none", async () => {
    await q(`INSERT INTO legacy_terms_approvals (submission_id, productsorder_id, return_id, returned_cents, pay_cents, approved_by, evidence)
             SELECT sl.submission_id, sl.productsorder_id, 'gid://shopify/Return/9', sl.returned_cents, 0, 'santi', 'stated' FROM submission_lines sl LIMIT 1`);
    await failsOn("m");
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
               returned_cents, carried_cents, replacement_cents, pay_cents, stripe_funded_cents)
             VALUES ('44444444-4444-4444-8444-000000000001', 'accepted', 23, 'li-23', 1, 'DEVOLUCIÓN', 5000, 5000, 0, 5000, 0)`);
    await failsOn("b");
  });

  it("(c) F-R4-2: two live registrations share a carrier number (any orders, canonical)", async () => {
    const regs = await q(`SELECT id FROM parcel_registrations WHERE state = 'live' ORDER BY id LIMIT 2`);
    await q(`ALTER TABLE parcel_registrations DISABLE TRIGGER USER`);
    await q(`UPDATE parcel_registrations SET locator = 'pq-1', carrier = coalesce(carrier, 'CORREOS') WHERE id = $1`, [regs[0].id]);
    await q(`UPDATE parcel_registrations SET locator = 'PQ1', carrier = coalesce(carrier, 'CORREOS') WHERE id = $1`, [regs[1].id]);
    await q(`ALTER TABLE parcel_registrations ENABLE TRIGGER USER`);
    const report = await final();
    expect(report.postconditions.c.map((r: any) => Object.values(r)[0])).toContain("live registrations share a carrier number");
  });

  it("(g) F-R4-2: a SELF order whose only attempt carries another number has no attempt for its tracking", async () => {
    await q(`UPDATE tracking_attempts SET locator = 'OTHER' WHERE shipment_id IN (SELECT id FROM return_shipments WHERE order_id = '400')`).catch(async () => {
      await q(`ALTER TABLE tracking_attempts DISABLE TRIGGER USER`);
      await q(`UPDATE tracking_attempts SET locator = 'OTHER' WHERE shipment_id IN (SELECT id FROM return_shipments WHERE order_id = '400')`);
      await q(`ALTER TABLE tracking_attempts ENABLE TRIGGER USER`);
    });
    const report = await final();
    expect(report.postconditions.g).toContainEqual(expect.objectContaining({ problem: "SELF locator with no attempt", id: "400" }));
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
    const report = await final();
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
    const report = await final();
    expect(report.postconditions.c).toContainEqual(expect.objectContaining({ problem: "manifest line not in its return's registration", detail: rli(31) }));
  });

  it("(c) Codex F7: a return in a registration AND disposed is not exactly one", async () => {
    // Rev 5 code review (P1-4): the command refuses it (the return travels in a recorded registration)…
    expect(
      (await disposeSubject("300", "shopify_return", gid("300"), "duplicate-record")).result
    ).toMatch(/^refused: subject-registered/);
    // …so the violation is seeded directly, and c still reports it.
    await q(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by, decision_id, decision)
             VALUES ('300', 'shopify_return', $1, 'duplicate-record', '{}'::jsonb, 'santi', gen_random_uuid(), '{}'::jsonb)`, [gid("300")]);
    const report = await final();
    expect(report.postconditions.c).toContainEqual(expect.objectContaining({ problem: "shopify return: 1 registrations + 1 dispositions", subject: gid("300") }));
  });

  it("(c) F-B8R3-2: with two bound labels, each label counts only its own registration", async () => {
    // Order 300's parcel gets a label too: every label is in exactly one registration, so c holds.
    const [reg300] = await q(`SELECT id FROM parcel_registrations WHERE order_id = '300' AND superseded_at IS NULL`);
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, registration_id) VALUES ('300', 'PQ300', 'x', $1)`, [reg300.id]);
    const report = await final();
    expect(report.postconditions.c.filter((p: any) => String(p.problem).startsWith("label:"))).toEqual([]);
    // A label of a superseded parcel still counts 0, not another label's registration.
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64) VALUES ('300', 'PQ301', 'x')`);
    const after = await final();
    expect(after.postconditions.c.filter((p: any) => String(p.problem).startsWith("label:"))).toEqual([
      expect.objectContaining({ problem: "label: 0 registrations + 0 dispositions", detail: "300" }),
    ]);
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
    const report = await final();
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
    expect((await checkPostconditions("final")).j).toEqual([{ problem: "snapshot PaymentIntent with no Stripe evidence", id: "300" }]);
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
    let report = await final();
    expect(report.postconditions.i).toEqual([{ problem: "not classified", id: 25 }]);
    // The census (reconcile-legacy --population residual-census --write) finds €40 admissible.
    const { residualCensusPopulation } = await import("@/lib/settlement/reconcile");
    expect(residualCensusPopulation([{ productsorderId: 25 }, { productsorderId: 21 }], { owned: new Set([21]), disposed: new Set() }))
      .toEqual([{ productsorderId: 25 }]);
    await publishCensus([{ productsorderId: 25, orderId: "200", admits: true, basis: "swap", capCents: 4000, cls: "paid", reason: null, facts: {} }]);
    report = await final();
    expect(report.postconditions.i).toEqual([{ problem: "admitted residual undecided", id: 25 }]);
    // Decided: no payment, recorded with evidence.
    expect((await disposeRow(25, "no-payment-decided", { note: "customer agreed" })).result).toMatch(/^disposed/);
    report = await final();
    expect(report.postconditions.i).toEqual([]);
  });
});

// ── D1-A: the cutover SEQUENCE, each step at its schema boundary ─────────────
// The runbook (lib/cutover/runbook.ts) run on PGlite with the files that ship:
// legacy paid and free submissions, a legacy EXCHANGE basket (no hold at import;
// the ONE owner of historical stock initialization, the backfill after 0029,
// plans it and is complete afterwards), historical notifications bound after
// 0023, a tracking collision stopped before 0021, and the activation inventory
// seeing the cutover's own durable work.
describe("D1-A: the cutover sequence, step by step", () => {
  const V = "gid://shopify/ProductVariant/88";
  /** A legacy exchange: Amphora record, Shopify return, a CAMBIO row. */
  async function legacyExchange() {
    await order("800");
    await q(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
         action, confirmed, return_id, return_line_item_id, refunded, credit, new_variant_id)
       VALUES (81, '800', 'li-81', 'p', 't', 'M', 'v', '50.00', 1, true, 'CAMBIO', true, $1, $2, false, false, $3)`,
      [gid("800"), rli(81), V]
    );
    world.returns["800"] = [{ id: gid("800"), status: "OPEN", lines: manifestOf([81]) }];
    world.amphora.push(record("RET 800", "800"));
    await legacySubmission("800", [81]);
  }
  const tableExists = async (t: string) => (await q(`SELECT to_regclass($1) IS NOT NULL AS ok`, [t]))[0].ok;

  it("import at 0018 starts no stock hold; after 0029 the backfill plans the legacy exchange's hold, writes it, and plans nothing more", async () => {
    await legacyExchange();
    stock.available = {};
    const { imported } = await decideAndImport();
    expect(imported.decisions.map((d: any) => d.outcome.split(" ")[0]).filter((o: string) => o === "recorded")).toHaveLength(7);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions WHERE order_id = '800'`)).toEqual([{ n: 1 }]);
    // The import writer runs on 0018's schema: there is no hold table to write, and it wrote no language.
    expect(await tableExists("amphora_stock_holds")).toBe(false);
    expect(await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'return_submissions' AND column_name = 'email_locale'`)).toEqual([]);

    await disposeRow(51, "not-a-return");
    await disposeRow(71, "paid-outside");
    await disposeSubject("700", "shopify_return", gid("700"), "historical-settled");
    expect((await cutover(true)).ok).toBe(true);
    await toPayments();
    await (await ops()).bind(sys as any, await operatorSheet(), "santi", { write: true });
    expect((await payments(true)).ok).toBe(true);
    await advanceThrough(lastMigration());

    // 0030's census gave every imported submission its language.
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions WHERE email_locale IS NULL`)).toEqual([{ n: 0 }]);
    // stock-backfill: ONE owner of historical stock initialization.
    const { planBackfill, writeBackfill } = await import("@/lib/stockHolds/backfill");
    const { systemTarget } = await import("@/lib/server/identity");
    const [exchange] = await q(`SELECT id FROM return_submissions WHERE order_id = '800'`);
    expect(await q(`SELECT count(*)::int AS n FROM amphora_stock_holds`)).toEqual([{ n: 0 }]);
    const plan = await planBackfill();
    expect(plan).toMatchObject({ ok: true, decisions: [{ verdict: "hold", line: { submissionId: exchange.id, productsorderId: 81 } }] });
    await writeBackfill((o) => systemTarget(o, "backfill-stock-holds"), (plan as any).decisions);
    // Completeness postcondition: the second dry run plans nothing.
    expect(await planBackfill()).toEqual({ ok: true, decisions: [] });
    // The hold's reserve is durable work, undispatched: nothing executed.
    const [hold] = await q(`SELECT id, state FROM amphora_stock_holds WHERE submission_id = $1`, [exchange.id]);
    expect(hold.state).toBe("requested");
    const [reserve] = await q(`SELECT id, state FROM shipment_effects WHERE stock_hold_id = $1 AND kind = 'amphora_reserve'`, [hold.id]);
    expect(reserve.state).toBe("undispatched");

    expect((await final()).ok).toBe(true);

    // D4-A: the activation inventory sees the cutover's own work; unsigned, it blocks resume.
    const { judgeActivation, takeInventory, draftRecord } = await import("@/lib/cutover/activation");
    const inv = await takeInventory();
    expect(inv.populations.find((p) => p.id === "stock-holds")!.items).toContain(String(hold.id));
    expect(inv.populations.find((p) => p.id === "lifecycle-effects")!.items).toContain(String(reserve.id));
    expect(judgeActivation(inv, { signedBy: "santi", evidence: "e", expected: {} }).pass).toBe(false);
    const record = draftRecord(inv);
    for (const e of Object.values(record.expected)) e!.why = "reviewed";
    expect(judgeActivation(await takeInventory(), { ...record, signedBy: "santi", evidence: "e" }).pass).toBe(true);
  });

  it("Rev 4 (A6b = B): an APPROVED residual's new submission blocks the gate until residual-payments re-prints the sheet and binds it", async () => {
    // A refunded sibling in 200's parcel: the import leaves it unowned (a residual).
    await row(22, "200", gid("200"));
    await q(`UPDATE productsorder SET refunded = true WHERE id = 22`);
    world.returns["200"] = [{ id: gid("200"), status: "OPEN", lines: manifestOf([21, 22]) }];
    await decideAndImport();
    await disposeRow(51, "not-a-return");
    await disposeRow(71, "paid-outside");
    await disposeSubject("700", "shopify_return", gid("700"), "historical-settled");
    expect((await cutover(true)).ok).toBe(true);
    await toPayments();
    await (await ops()).bind(sys as any, await operatorSheet(), "santi", { write: true });
    expect((await payments(true)).ok).toBe(true);
    await advanceThrough(lastMigration());

    // residual-decisions: the census admits row 22, Santi approves it (the approval file names no payment).
    await publishCensus([{ productsorderId: 22, orderId: "200", admits: true, basis: "unpaid", capCents: 5000, cls: "unpaid", reason: null, facts: {} }]);
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const approved = await recordApprovedLegacySubmission(sys as any, [{ productsorderId: 22, basis: "unpaid", amountCents: 3000, capCents: 5000, approvedBy: "santi" }]);
    expect(approved).toEqual({ ok: true, submissionId: expect.any(String) });
    const residual = (approved as { ok: true; submissionId: string }).submissionId;

    // Unbound: postcondition j and the activation gate both refuse.
    expect((await final()).postconditions.j).toEqual([{ problem: "paid-state submission with no payment and not free", id: residual }]);
    const { judgeActivation, takeInventory, draftRecord } = await import("@/lib/cutover/activation");
    const record = draftRecord(await takeInventory());
    for (const e of Object.values(record.expected)) e!.why = "reviewed";
    const signedRecord = { ...record, signedBy: "santi", evidence: "e" };
    const blocked = judgeActivation(await takeInventory(), signedRecord);
    expect(blocked.pass).toBe(false);
    expect(blocked.ownershipGaps).toEqual([{ postcondition: "j", problem: "paid-state submission with no payment and not free", id: residual }]);

    // residual-payments: the re-printed sheet lists the new submission with its parcel's decision_id; a person fills its payment.
    const { sheet, parseSheet, bind } = await ops();
    const rows = parseSheet(await printSheet("200"));
    const newRow = rows.find((r) => r.subject_kind === "submission" && r.subject_id === residual)!;
    const [reg] = await q(`SELECT decision_id FROM parcel_registrations WHERE order_id = '200'`);
    expect(newRow).toMatchObject({ parcel: "200-1", decision_id: String(reg.decision_id), payment: "" });
    const filled = rows.map((r) => (r.subject_id === residual ? { ...r, payment: "free" } : r));
    const bound = await bind(sys as any, await csvOf(filled), "santi", { write: true });
    expect((await ops()).unresolvedOf(bound)).toEqual([]);
    expect(await q(`SELECT payment_provenance, payment_bound_by FROM return_submissions WHERE id = $1`, [residual]))
      .toEqual([{ payment_provenance: "free", payment_bound_by: "santi" }]);
    expect((await payments(true)).ok).toBe(true);
    expect((await final()).ok).toBe(true);
    expect(judgeActivation(await takeInventory(), signedRecord).pass).toBe(true);
  }, 30_000);

  it("R1 round 2: the runbook through the REAL CLI parsers, full sheets — a SELF parcel with an Amphora ticket, a deliberately unbound notification, an approved residual", async () => {
    const dir = mkdtempSync(join(tmpdir(), "f4-cutover-cli-"));
    const file = (name: string) => join(dir, name);
    const { systemTarget } = await import("@/lib/server/identity");
    const regOps = async (...argv: string[]) => (await import("@/lib/parcels/registrationOpsCli")).runRegistrationOps(argv, systemTarget);
    const cutoverCli = async (...argv: string[]) =>
      (await import("@/lib/parcels/cutoverRegistrationsCli")).runCutoverRegistrations(argv, sys as any, providers);
    const { parseSheet } = await ops();
    /** A person edits the printed sheet (the WHOLE sheet, every order). */
    const edit = async (name: string, fn: (r: any) => any) => {
      writeFileSync(file(name), await csvOf(parseSheet(readFileSync(file(name), "utf8")).map(fn)));
    };
    // The census: 300's history (`received`) will deliberately stay unbound; 200 gets a refunded sibling (the residual).
    await q(`UPDATE orders SET last_tracking_key = 'received', last_tracking_locator = 'X' WHERE id = '300'`);
    await row(22, "200", gid("200"));
    await q(`UPDATE productsorder SET refunded = true WHERE id = 22`);
    world.returns["200"] = [{ id: gid("200"), status: "OPEN", lines: manifestOf([21, 22]) }];

    // import-evidence → decide → import-record.
    // Rev 5 R5-4: the capture exits 0 once every census order is captured; the record phase refuses until then.
    expect((await cutoverCli("--phase", "record")).exitCode).toBe(1);
    expect((await cutoverCli("--phase", "import", "--write")).exitCode).toBe(0);
    // residual-census: no decide sheet without a published run.
    await expect(regOps("sheet", "--stage", "decide", "--out", file("decide.csv"))).rejects.toThrow(/no published residual census run/);
    await publishCensus([]);
    expect((await regOps("sheet", "--stage", "decide", "--out", file("decide.csv"))).exitCode).toBe(0);
    const merged = parseSheet(readFileSync(file("decide.csv"), "utf8")).find((r) => r.order_id === "600")!.decision_id;
    await edit("decide.csv", (r) =>
      r.subject_kind === "row"
        ? r
        : {
            ...r,
            parcel: r.order_id === "600" ? "600-1" : r.order_id === "700" ? "700-1" : r.suggested_parcel,
            decision_id: r.order_id === "600" ? merged : r.decision_id,
            method: ["400", "410", "420"].includes(r.order_id) ? "SELF" : r.order_id === "700" ? "CORREOS" : r.order_id === "600" ? "AMPHORA" : r.method,
            amphora_return_id: r.order_id === "600" ? "RET 600" : r.amphora_return_id,
          }
    );
    // 700's manifest lists a line no row of ours carries: refused (exit 1), everything else decided.
    const undecided = await regOps("decide", "--file", file("decide.csv"), "--by", "santi", "--write");
    expect(undecided.exitCode).toBe(1);
    expect(undecided.errors.join("\n")).toContain(`manifest-mismatch:${gid("700")}:${rli(79)}`);
    // The person leaves 700 out of every parcel: F-R4-2 (M3) — its return is unplaced, so 700 is refused
    // until it is disposed (dispositions are fixed placements, recorded before the parcels).
    await edit("decide.csv", (r) => (r.order_id === "700" ? { ...r, parcel: "" } : r));
    const unplaced = await regOps("decide", "--file", file("decide.csv"), "--by", "santi", "--write");
    expect(unplaced.exitCode).toBe(1);
    expect(unplaced.errors.join("\n")).toContain(`subject-unplaced:shopify_return:${gid("700")}`);
    writeFileSync(
      file("decisions.json"),
      fileOf(
        await rowDecision(env.pg as any, 51, "not-a-return"),
        await rowDecision(env.pg as any, 71, "paid-outside"),
        subjectDecision("700", "shopify_return", gid("700"), "historical-settled")
      )
    );
    expect((await regOps("dispose", "--decision", file("decisions.json"), "--by", "santi")).exitCode).toBe(0);
    expect((await regOps("dispose", "--decision", file("decisions.json"), "--by", "santi", "--write")).exitCode).toBe(0);
    // The same sheet again replays each decision by its id; 700 has nothing left to decide.
    expect((await regOps("decide", "--file", file("decide.csv"), "--by", "santi", "--write")).exitCode).toBe(0);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_decisions`)).toEqual([{ n: 6 }]);
    const recorded = await cutoverCli("--phase", "record", "--write", "--json", file("record.json"));
    expect(recorded.exitCode).toBe(0);
    // R5-5: the whole report, every row, as JSON.
    expect(JSON.parse(readFileSync(file("record.json"), "utf8")).phase).toBe("record");
    // evidence-drift: nothing changed since the capture.
    expect((await cutoverCli("--phase", "import")).exitCode).toBe(0);

    // payment-evidence → bind, on the RE-PRINTED full sheet.
    await advanceThrough("0023");
    expect((await cutoverCli("--phase", "payments", "--write")).exitCode).toBe(1); // j: nothing bound yet
    expect((await regOps("sheet", "--stage", "bind", "--out", file("bind.csv"))).exitCode).toBe(0);
    const printed = parseSheet(readFileSync(file("bind.csv"), "utf8"));
    // P1-2: the recorded SELF parcel comes back as SELF with its Amphora ticket — nobody re-edits it.
    expect(printed.filter((r) => r.order_id === "400" && r.subject_kind !== "submission").map((r) => [r.method, r.amphora_return_id]))
      .toEqual([["SELF", "RET 400"], ["SELF", "RET 400"]]);
    // P1-1: suggestions only in their own columns.
    expect(printed.every((r) => r.payment === "" && r.notification === "")).toBe(true);
    await edit("bind.csv", (r) => ({
      ...r,
      // accept every suggestion but 300's notification (ownership unknown)…
      notification: r.order_id === "300" ? "" : r.suggested_notification,
      payment: r.subject_kind === "submission" ? r.suggested_payment || "free" : "",
    }));
    const bound = await regOps("bind", "--file", file("bind.csv"), "--by", "santi", "--write");
    expect(bound.errors).toEqual([]);
    expect(bound.exitCode).toBe(0);
    expect((await cutoverCli("--phase", "payments")).exitCode).toBe(0);

    // The rest of the schema, then residual-decisions: the census, the approval file (its argv through the script's parser).
    await advanceThrough(lastMigration());
    const run = await publishCensus([{ productsorderId: 22, orderId: "200", admits: true, basis: "unpaid", capCents: 5000, cls: "unpaid", reason: null, facts: {} }]);
    const { CUTOVER_RUNBOOK } = await import("@/lib/cutover/runbook");
    const step = CUTOVER_RUNBOOK.find((st) => st.kind === "step" && st.id === "residual-decisions") as any;
    const approveArgv = Array.from(String(step.runs).matchAll(/scripts\/reconcile-legacy\.ts ([^;]*)/g))[1][1].trim().split(/\s+/)
      .map((w: string) => (w === "<approvals.csv>" ? file("approvals.csv") : w.replace(/^<(.+)>$/, "$1")));
    const { parseReconcileLegacyArgs } = await import("@/lib/settlement/reconcileArgs");
    const parsed = parseReconcileLegacyArgs(approveArgv);
    writeFileSync(file("approvals.csv"), `productsorder_id,amount_cents,approved_by,census_run_id\n22,3000,santi,${run}\n`);
    const { parseApprovalFile } = await import("@/lib/settlement/reconcile");
    const approvals = parseApprovalFile(readFileSync(parsed.approveFile!, "utf8"));
    if (!approvals.ok) throw new Error(approvals.error);
    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
    const approved = await recordApprovedLegacySubmission(sys as any, approvals.rows.map((a) => ({ ...a, basis: "unpaid" as const, capCents: 5000 })));
    expect(approved).toEqual({ ok: true, submissionId: expect.any(String) });
    const residual = (approved as { ok: true; submissionId: string }).submissionId;

    // residual-payments: re-print the FULL sheet. 300's cleared notification does not come back as a decision.
    expect((await regOps("sheet", "--stage", "bind", "--out", file("residual.csv"))).exitCode).toBe(0);
    const again = parseSheet(readFileSync(file("residual.csv"), "utf8"));
    expect(again.filter((r) => r.order_id === "300").every((r) => r.notification === "")).toBe(true);
    expect(again.find((r) => r.subject_id === residual)).toMatchObject({ payment: "" });
    // Every bound submission carries its RECORDED payment; the operator only writes the new one.
    expect(again.filter((r) => r.subject_kind === "submission" && r.subject_id !== residual).every((r) => r.payment !== "")).toBe(true);
    await edit("residual.csv", (r) => (r.subject_id === residual ? { ...r, payment: "free" } : r));
    expect((await regOps("bind", "--file", file("residual.csv"), "--by", "santi", "--write")).exitCode).toBe(0);
    expect(await q(`SELECT registration_id FROM notification_history WHERE order_id = '300'`)).toEqual([{ registration_id: null }]);
    expect((await cutoverCli("--phase", "payments")).exitCode).toBe(0);

    // P1-3: a nested binding refusal (a conflicting payment on a bound submission) exits 1.
    const conflicting = again.find((r) => r.order_id === "300" && r.subject_kind === "submission")!;
    expect(conflicting.payment).toBe("pi_300");
    await edit("residual.csv", (r) => (r.subject_id === conflicting.subject_id ? { ...r, payment: "free" } : r));
    const refusedRun = await regOps("bind", "--file", file("residual.csv"), "--by", "santi", "--write");
    expect(refusedRun.exitCode).toBe(1);
    expect(refusedRun.errors.join("\n")).toMatch(/payment-bound-otherwise/);

    // notification-dispositions → final.
    const finalRun = await cutoverCli("--phase", "final");
    expect(finalRun.exitCode).toBe(1);
    expect(finalRun.report.postconditions.l).toEqual([{ problem: "mapped notification neither bound nor disposed", id: "300" }]);
    const unbindable = notificationDecision("300", "received", { note: "ownership unknown" });
    writeFileSync(file("notifications.json"), fileOf(unbindable));
    expect((await regOps("dispose", "--decision", file("notifications.json"), "--by", "santi")).exitCode).toBe(0);
    expect((await regOps("dispose", "--decision", file("notifications.json"), "--by", "santi", "--write")).exitCode).toBe(0);
    // Another decision about the same row is refused: exit 1.
    writeFileSync(file("again.json"), fileOf(notificationDecision("300", "received", { note: "again" })));
    expect((await regOps("dispose", "--decision", file("again.json"), "--by", "santi", "--write")).exitCode).toBe(1);
    expect((await cutoverCli("--phase", "final")).exitCode).toBe(0);
    const { judgeActivation, takeInventory, draftRecord } = await import("@/lib/cutover/activation");
    const record = { ...draftRecord(await takeInventory()), signedBy: "santi", evidence: "e" };
    for (const e of Object.values(record.expected)) e!.why = "reviewed";
    expect(judgeActivation(await takeInventory(), record).pass).toBe(true);
  }, 60_000);

  it("a tracking collision under 0021's canonical key stops 0021 (nothing changed); releasing the number by hand lets it apply", async () => {
    await decideAndImport();
    await advanceThrough("0020");
    // Order 410's attempt verified as NACEX "TRK-400": 0020's key (whitespace only) differs from
    // order 400's TRK400, 0021's canonical key collides.
    expect(await q(`SELECT count(*)::int AS n FROM tracking_attempts WHERE locator = 'TRK400' AND state = 'verified'`)).toEqual([{ n: 1 }]);
    const [other] = await q(
      `UPDATE tracking_attempts SET locator = 'TRK-400', carrier = 'NACEX', state = 'verified', decided_by = 'ops', decided_at = now()
        WHERE locator = 'TRK410' RETURNING id`
    );
    await expect(advanceThrough("0021")).rejects.toThrow(/0021: two attempts claim the same carrier number/);
    expect(await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'tracking_attempts' AND column_name = 'auto_check'`)).toEqual([]);

    // The runbook's abort: registration-ops release-number, then 0021 again.
    const { releaseTrackingNumber } = await import("@/lib/selfTracking");
    const { systemTarget } = await import("@/lib/server/identity");
    expect(await releaseTrackingNumber(systemTarget("410", "registration-ops"), String(other.id), "santi", "duplicate spelling of TRK400")).toBe(true);
    await advanceThrough("0021");
    expect(await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'tracking_attempts' AND column_name = 'auto_check'`)).toHaveLength(1);
  });
});
