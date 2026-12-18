import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import type { AmphoraReturnsListing } from "@/lib/server/amphoraListing";
import type { OrderReturnsRead } from "@/lib/operator/shopifyOrderReturns";

// scripts/cancel-stray-submission.ts against the REAL migrations (PGlite):
// cancel-stray plan §5 as amended by REV 2/REV 3. The command writes only the
// submission (state, audit, sequence) and one ops_alerts row per stray, for
// every stray of the order at once or not at all.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()
  )
);

// The REAL Amphora reader runs in one test below, over a faked HTTP layer.
const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, request: http.request } };
});

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const lib = () => import("@/lib/operator/strayCancellation");

const ORDER = "13586298732870";
const CREATED = new Date("2026-11-20T09:00:00Z");
const FLI = (n: number) => `gid://shopify/FulfillmentLineItem/${n}`;
const V = "gid://shopify/ProductVariant/11";

// ── providers ────────────────────────────────────────────────────────────────
type World = {
  shopify: Record<string, OrderReturnsRead>;
  amphora: AmphoraReturnsListing;
  shopifyCalls: string[];
  amphoraCalls: Date[];
  /** Runs inside the Shopify read: "something changed between the read and the write". */
  during?: () => Promise<unknown>;
};
let world: World;
const okShopify = (returns: Array<{ id: string; status: string; lines: Array<string | null> }> = [], createdAt = CREATED): OrderReturnsRead => ({
  ok: true,
  orderCreatedAt: createdAt,
  returns,
});
const okAmphora = (records: Array<{ id: string; order_id: string; external_id: string | null; internal_status: string }> = []): AmphoraReturnsListing => ({
  ok: true,
  // A validated listing record carries every key R6 requires (lib/server/amphoraListing.ts).
  records: records.map((r) => ({
    name: null, time: null, time_approved: null, time_received: null, time_processed: null,
    time_carrier_delivered: null, carrier: null, carrier_number: null, carrier_url: null, items: [], ...r,
  })),
  pages: 1,
  createdAfter: "2026-11-19T09:00:00",
});
const providers = {
  orderReturns: async (id: string) => {
    world.shopifyCalls.push(id);
    if (world.during) {
      const f = world.during;
      world.during = undefined;
      await f();
    }
    return world.shopify[id] ?? okShopify();
  },
  amphoraReturnsSince: async (since: Date) => {
    world.amphoraCalls.push(since);
    return world.amphora;
  },
};

// ── seed ─────────────────────────────────────────────────────────────────────
async function seedOrder(id = ORDER, markers: Record<string, unknown> = {}) {
  await q(`INSERT INTO orders (id, order_number, return_method) VALUES ($1, $2, 'SELF') ON CONFLICT DO NOTHING`, [id, `#${id.slice(-6)}`]);
  for (const [col, val] of Object.entries(markers)) await q(`UPDATE orders SET "${col}" = $2 WHERE id = $1`, [id, val]);
}
async function seedRow(po: number, orderId = ORDER, over: Record<string, unknown> = {}) {
  await q(
    `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity,
       changed, action, confirmed, return_id, return_line_item_id, new_variant_id)
     VALUES ($1, $2, 'li', 'p', 't', 'M', 'v', '50.00', 1, true, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
    [po, orderId, over.action ?? "DEVOLUCIÓN", over.confirmed ?? false, over.return_id ?? null, over.return_line_item_id ?? null, over.new_variant_id ?? null]
  );
}
type LineSeed = { po: number; fli?: string | null; rli?: string | null; action?: "DEVOLUCIÓN" | "CAMBIO" };
async function seedStray(over: Record<string, unknown> = {}, lines: LineSeed[] = [{ po: 1, fli: FLI(1) }], orderId = ORDER) {
  const id = randomUUID();
  await q(
    `INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
       charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
       owed_cents, residual_cents, accepted_at, holder, provenance, stripe_session_id, stripe_payment_intent)
     VALUES ($1, $2, $3, 'refund', $4, 0, 0, 0, $10::int, $11::int, $10::int - $11::int, $5, 0, GREATEST(0, $10::int - $11::int), 0, now(), $6, $7, $8, $9)`,
    [
      id,
      orderId,
      over.state ?? "accepted",
      over.method ?? "SELF",
      over.charge ?? 0,
      over.holder ?? null,
      over.provenance ?? "agreed",
      over.session ?? null,
      over.intent ?? null,
      // A charged agreement owes Stripe its shortfall (0006 shortfall CHECK).
      over.charge ? 0 : 5000,
      over.charge ?? 0,
    ]
  );
  for (const l of lines) {
    const cambio = l.action === "CAMBIO";
    await q(
      `INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity, action, new_variant_id,
         returned_cents, replacement_cents, pay_cents, stripe_funded_cents, fulfillment_line_item_id, return_line_item_id, carried_cents)
       VALUES ($1, $2, 'gid://shopify/LineItem/1', 1, $3, $4, 5000, 0, 5000, 0, $5, $6, 5000)`,
      [id, l.po, l.action ?? "DEVOLUCIÓN", cambio ? V : null, l.fli === undefined ? FLI(l.po) : l.fli, l.rli ?? null]
    );
  }
  return id;
}

const snapshot = async () => ({
  orders: await q(`SELECT * FROM orders ORDER BY id`),
  rows: await q(`SELECT * FROM productsorder ORDER BY id`),
  subs: await q(`SELECT * FROM return_submissions ORDER BY id`),
  lines: await q(`SELECT * FROM submission_lines ORDER BY submission_id, productsorder_id`),
  alerts: await q(`SELECT dedupe_key, subject, body FROM ops_alerts ORDER BY dedupe_key`),
  ops: await q(`SELECT * FROM settlement_operations ORDER BY id`),
});
const subOf = async (id: string) =>
  (await q(`SELECT state, cancelled_by, cancel_evidence, admission_seq, holder FROM return_submissions WHERE id = $1`, [id]))[0];

const DECISION = { by: "santi", evidence: "#313359: returnCreate refused (customer REQUESTED R1)", barrier: "paused 09:00Z by santi; drained 09:05Z, no cron/webhook in logs" };
const cancel = async (write: boolean, d = DECISION, orderId = ORDER) => (await lib()).cancelStrays(sys, orderId, d, { write }, providers);

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  world = { shopify: {}, amphora: okAmphora(), shopifyCalls: [], amphoraCalls: [] };
});

describe("cancel-stray: the eligible lone free SELF stray", () => {
  it("dry run writes nothing; --write cancels it, audits it, alerts once, bumps the sequence, leaves orders and rows byte-equal", async () => {
    await seedOrder();
    await seedRow(1);
    const id = await seedStray();
    const before = await snapshot();

    const dry = await cancel(false);
    expect(dry.kind).toBe("dry-run");
    expect(await snapshot()).toEqual(before);
    const { describeOutcome } = await lib();
    const printed = describeOutcome(dry);
    expect(printed.exitCode).toBe(0);
    expect(printed.lines.at(-1)).toMatch(/^DRY: nothing written/);
    expect(printed.lines.filter((l) => l.startsWith("  ✗"))).toEqual([]);
    // The Amphora read starts a day before the order existed (its creation, from Shopify).
    expect(world.amphoraCalls).toEqual([new Date("2026-11-19T09:00:00Z")]);

    const done = await cancel(true);
    expect(done).toMatchObject({ kind: "cancelled", alerts: 1 });
    expect(await subOf(id)).toEqual({ state: "cancelled", cancelled_by: "santi", cancel_evidence: DECISION.evidence, admission_seq: 1, holder: null });
    const after = await snapshot();
    expect(after.orders).toEqual(before.orders);
    expect(after.rows).toEqual(before.rows);
    expect(after.lines).toEqual(before.lines);
    expect(after.ops).toEqual([]);
    expect(after.alerts).toHaveLength(1);
    expect(after.alerts[0]).toMatchObject({ dedupe_key: `stray-cancelled:${id}`, subject: `STRAY SUBMISSION CANCELLED — #732870` });
    for (const part of ["By:         santi", `Evidence:   ${DECISION.evidence}`, `Barrier:    ${DECISION.barrier}`, "no return touches its lines", "none bound to this order"]) {
      expect(after.alerts[0].body).toContain(part);
    }
  });

  it("replay: a second --write writes nothing, adds no alert, and says who cancelled it (exit 0)", async () => {
    await seedOrder();
    await seedRow(1);
    const id = await seedStray();
    await cancel(true);
    const before = await snapshot();
    const again = await cancel(true);
    expect(again).toEqual({ kind: "already-cancelled", orderId: ORDER, previous: [{ submissionId: id, by: "santi", evidence: DECISION.evidence }] });
    expect(await snapshot()).toEqual(before);
    const { describeOutcome } = await lib();
    expect(describeOutcome(again)).toEqual({ lines: [`already cancelled by santi: ${DECISION.evidence} (submission ${id})`], exitCode: 0 });
  });

  it("exchange demand: a stray CAMBIO is open demand before and gone after", async () => {
    await seedOrder();
    await seedRow(1, ORDER, { action: "CAMBIO", new_variant_id: V });
    const id = await seedStray({}, [{ po: 1, action: "CAMBIO" }]);
    const { openExchangeDemand } = await import("@/lib/settlement/ledger");
    expect((await openExchangeDemand()).map((d) => d.submissionId)).toEqual([id]);
    expect((await cancel(true)).kind).toBe("cancelled");
    expect(await openExchangeDemand()).toEqual([]);
  });
});

describe("cancel-stray: siblings", () => {
  it("#313359: three strays on one row are cancelled together, the row's selection untouched", async () => {
    await seedOrder();
    await seedRow(1, ORDER, { action: "CAMBIO", new_variant_id: V });
    const ids = [await seedStray(), await seedStray(), await seedStray()];
    const before = await snapshot();
    const done = await cancel(true);
    expect(done).toMatchObject({ kind: "cancelled", alerts: 3 });
    for (const id of ids) expect((await subOf(id)).state).toBe("cancelled");
    const after = await snapshot();
    expect(after.rows).toEqual(before.rows);
    expect(after.orders).toEqual(before.orders);
    expect(after.alerts.map((a: any) => a.dedupe_key).sort()).toEqual(ids.map((i) => `stray-cancelled:${i}`).sort());
  });

  it("an awaiting_payment sibling on the same row is neither a stray nor touched", async () => {
    await seedOrder();
    await seedRow(1);
    const stray = await seedStray();
    const awaiting = await seedStray({ state: "awaiting_payment" });
    const before = await snapshot();
    expect(await cancel(true)).toMatchObject({ kind: "cancelled", alerts: 1 });
    expect((await subOf(stray)).state).toBe("cancelled");
    const after = await snapshot();
    expect(after.subs.find((s: any) => s.id === awaiting)).toEqual(before.subs.find((s: any) => s.id === awaiting));
    expect(after.rows).toEqual(before.rows);
    expect(after.lines).toEqual(before.lines);
  });

  it("all or nothing: one refused stray refuses the order, names it, and nothing is written", async () => {
    await seedOrder();
    await seedRow(1);
    await seedRow(2);
    const good = await seedStray();
    const charged = await seedStray({ intent: "pi_1" }, [{ po: 2 }]);
    const before = await snapshot();
    const out = await cancel(true);
    expect(out.kind).toBe("refused");
    if (out.kind !== "refused") return;
    expect(out.reason).toBe("1 of 2 stray(s) refused: nothing is cancelled");
    expect(out.cases.find((c) => c.submissionId === good)!.refusals).toEqual([]);
    expect(out.cases.find((c) => c.submissionId === charged)!.refusals).toEqual(["charged:charge_cents=0 intent=pi_1"]);
    expect(await snapshot()).toEqual(before);
  });

  it("a complete sibling is never a stray; its booking marker refuses the order's strays", async () => {
    await seedOrder(ORDER, { locator: "PQ123", return_submitted_at: new Date() });
    await seedRow(1, ORDER, { confirmed: true, return_id: "gid://shopify/Return/5", return_line_item_id: "gid://shopify/ReturnLineItem/5" });
    await seedRow(2);
    const live = await seedStray({ method: "CORREOS" }, [{ po: 1, rli: "gid://shopify/ReturnLineItem/5" }]);
    const stray = await seedStray({}, [{ po: 2 }]);
    const out = await cancel(true);
    expect(out.kind).toBe("refused");
    if (out.kind !== "refused") return;
    expect(out.cases.map((c) => c.submissionId)).toEqual([stray]);
    expect(out.cases[0].refusals).toEqual(["self-marker-present:return_submitted_at, locator"]);
    expect((await subOf(live)).state).toBe("accepted");
  });
});

describe("cancel-stray: every refusal, named", () => {
  const refusalOf = async (seed: () => Promise<unknown>) => {
    await seed();
    const before = await snapshot();
    const out = await cancel(true);
    expect(await snapshot()).toEqual(before);
    expect(out.kind).toBe("refused");
    return out.kind === "refused" ? out.cases.flatMap((c) => c.refusals) : [];
  };
  const base = async () => {
    await seedOrder();
    await seedRow(1);
  };

  it.each([
    ["held:settlement", { holder: "settlement" }],
    ["held:cancellation", { holder: "cancellation" }],
    ["held:manual", { holder: "manual" }],
    ["legacy:legacy", { provenance: "legacy" }],
    ["charged:charge_cents=500", { charge: 500 }],
    ["charged:charge_cents=0 session=cs_1", { session: "cs_1" }],
    ["charged:charge_cents=0 intent=pi_1", { intent: "pi_1" }],
    ["lane-not-self:CORREOS", { method: "CORREOS" }],
    ["lane-not-self:AMPHORA", { method: "AMPHORA" }],
  ])("%s", async (refusal, over) => {
    expect(await refusalOf(async () => (await base(), seedStray(over)))).toEqual([refusal]);
  });

  it("return-recorded: a line already carries its Shopify return line (partial identity)", async () => {
    const r = await refusalOf(async () => {
      await base();
      await seedRow(2);
      await seedStray({}, [{ po: 1 }, { po: 2, rli: "gid://shopify/ReturnLineItem/9" }]);
    });
    expect(r).toEqual(["return-recorded:row 2 gid://shopify/ReturnLineItem/9"]);
  });

  it.each([
    ["an operation", `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, request) VALUES (gen_random_uuid(), $1::uuid, 'process_refund', 'money:' || $1::text, '{}')`, "1 operation(s)"],
    ["an open hold", `INSERT INTO settlement_holds (id, submission_id, cause, detail) VALUES (gen_random_uuid(), $1, 'operator', '{}')`, "1 hold(s)"],
    [
      "a released hold",
      `INSERT INTO settlement_holds (id, submission_id, cause, detail, resolution, resolved_by, evidence, resolved_at)
       VALUES (gen_random_uuid(), $1, 'operator', '{}', 'release', 'santi', 'x', now())`,
      "1 hold(s)",
    ],
    [
      "an approval",
      `INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by) VALUES (1, $1, 'unpaid', 1, 1, 'santi')`,
      "1 approval(s)",
    ],
  ])("settlement-touched: %s", async (_, insert, found) => {
    const r = await refusalOf(async () => {
      await base();
      const id = await seedStray();
      await q(insert, [id]);
    });
    expect(r).toEqual([`settlement-touched:${found}`]);
  });

  it("foreign-line: a line names another order's row", async () => {
    const r = await refusalOf(async () => {
      await base();
      await seedOrder("999");
      await seedRow(7, "999");
      await seedStray({}, [{ po: 1 }, { po: 7 }]);
    });
    expect(r).toEqual(["foreign-line:row 7"]);
  });

  it.each([
    ["confirmed", { confirmed: true }, "row 1 confirmed"],
    ["carrying a return", { return_id: "gid://shopify/Return/3" }, "row 1 return gid://shopify/Return/3"],
  ])("row-confirmed-unattributed: its row is %s and no live submission holds it", async (_, row, found) => {
    const r = await refusalOf(async () => {
      await seedOrder();
      await seedRow(1, ORDER, row);
      await seedStray();
    });
    expect(r).toEqual([`row-confirmed-unattributed:${found}`]);
  });

  it.each([
    ["return_submitted_at", new Date()],
    ["locator", "PQ1"],
    ["carrier", "UPS"],
    ["carrier_url", "https://t"],
    ["return_status", "PENDING"],
    ["tracking_submitted_at", new Date()],
    ["tracking_submission_id", randomUUID()],
    ["tracking_verified_at", new Date()],
    ["tracking_verified_by", "ops"],
    ["last_tracking_key", "accepted"],
    ["last_tracking_locator", "PQ1"],
  ])("self-marker-present: the order's %s is set (residual SELF marker — never cleared, never attributed)", async (col, val) => {
    const r = await refusalOf(async () => {
      await seedOrder(ORDER, { [col]: val });
      await seedRow(1);
      await seedStray();
    });
    expect(r).toEqual([`self-marker-present:${col}`]);
  });

  it("shopify: REQUESTED, DECLINED, CANCELED and returns on other lines do not refuse", async () => {
    await base();
    await seedStray();
    world.shopify[ORDER] = okShopify([
      { id: "gid://shopify/Return/1", status: "REQUESTED", lines: [FLI(1)] },
      { id: "gid://shopify/Return/2", status: "DECLINED", lines: [FLI(1)] },
      { id: "gid://shopify/Return/3", status: "CANCELED", lines: [FLI(1)] },
      { id: "gid://shopify/Return/4", status: "CLOSED", lines: [FLI(5)] },
    ]);
    const out = await cancel(false);
    expect(out.kind).toBe("dry-run");
    if (out.kind !== "dry-run") return;
    expect(out.cases[0].touching.map((r) => `${r.id} ${r.status} ${r.ours}`)).toEqual([
      "gid://shopify/Return/1 REQUESTED false",
      "gid://shopify/Return/2 DECLINED false",
      "gid://shopify/Return/3 CANCELED false",
    ]);
  });

  it.each([
    ["OPEN", [FLI(1)], [{ fli: FLI(1) }]],
    ["CLOSED", [FLI(1)], [{ fli: FLI(1) }]],
    ["SOMETHING_NEW", [FLI(1)], [{ fli: FLI(1) }]],
    // A return line whose fulfillment line item is unknown could be ours.
    ["OPEN", [null], [{ fli: FLI(1) }]],
    // A stray line without a fulfillment line item: any live return on the order could be its.
    ["OPEN", [FLI(5)], [{ fli: null }]],
  ])("shopify-return-unrecorded: a %s return %j vs stray lines %j", async (status, returnLines, strayLines) => {
    const r = await refusalOf(async () => {
      await base();
      await seedStray({}, strayLines.map((l) => ({ po: 1, fli: l.fli })));
      world.shopify[ORDER] = okShopify([{ id: "gid://shopify/Return/9", status, lines: returnLines as Array<string | null> }]);
    });
    expect(r).toEqual([`shopify-return-unrecorded:gid://shopify/Return/9 ${status}`]);
  });

  it("shopify-unreadable: no answer refuses — and the Amphora read cannot be bounded either", async () => {
    const r = await refusalOf(async () => {
      await base();
      await seedStray();
      world.shopify[ORDER] = { ok: false, reason: "order 1 returns page 2: no answer (timeout)" };
    });
    expect(r).toEqual([
      "shopify-unreadable:order 1 returns page 2: no answer (timeout)",
      "shopify-return-unrecorded:not read",
      "amphora-unreadable:not read: the order's creation time is unknown (Shopify unreadable)",
      "amphora-record-present:not read",
    ]);
    expect(world.amphoraCalls).toEqual([]);
  });

  it("amphora-unreadable: an incomplete or failed listing refuses", async () => {
    const r = await refusalOf(async () => {
      await base();
      await seedStray();
      world.amphora = { ok: false, reason: "GET /returns page 3: Request failed with status code 502" };
    });
    expect(r).toEqual(["amphora-unreadable:GET /returns page 3: Request failed with status code 502", "amphora-record-present:not read"]);
  });

  it.each([
    ["our own SELF registration (external_id)", { id: "RET 1", order_id: `SHP ${ORDER}`, external_id: ORDER, internal_status: "PENDING" }],
    ["Amphora's Shopify-channel record", { id: `SHP ${ORDER}`, order_id: `SHP ${ORDER}`, external_id: null, internal_status: "PENDING" }],
  ])("amphora-record-present: %s", async (_, record) => {
    const r = await refusalOf(async () => {
      await base();
      await seedStray();
      world.amphora = okAmphora([record, { id: "RET 2", order_id: "SHP 1", external_id: "1", internal_status: "FINISHED" }]);
    });
    expect(r).toEqual([`amphora-record-present:${record.id} PENDING external_id=${record.external_id ?? "null"}`]);
  });

  it.each([
    ["no next_url at all", { return_orders: [] }],
    ["an empty next_url", { return_orders: [], next_url: "" }],
  ])("Codex P1: an Amphora listing with %s never cancels (the real reader)", async (_, body) => {
    process.env.AMPHORA_API_KEY = "amphora-key";
    process.env.AMPHORA_TENANT_ID = "Shameless";
    process.env.AMPHORA_COMPANY_API_URL = "https://api.amphora.test/prod-integrations-api";
    http.request.mockReset();
    http.request.mockResolvedValue({ data: body });
    const { readAmphoraReturnsSince } = await import("@/lib/server/amphoraListing");
    const original = providers.amphoraReturnsSince;
    providers.amphoraReturnsSince = async (since) => readAmphoraReturnsSince(since);
    try {
      const r = await refusalOf(async () => {
        await base();
        await seedStray();
      });
      expect(r).toEqual([expect.stringMatching(/^amphora-unreadable:GET \/returns page 1: .*next_url/), "amphora-record-present:not read"]);
    } finally {
      providers.amphoraReturnsSince = original;
    }
  });

  it("blank --by, --evidence, and --barrier on --write are refused before any read", async () => {
    await base();
    await seedStray();
    const { cancelStrays } = await lib();
    for (const [d, write, reason] of [
      [{ ...DECISION, by: " \t" }, false, /--by/],
      [{ ...DECISION, evidence: "" }, false, /--evidence/],
      [{ ...DECISION, barrier: "  " }, true, /--barrier/],
    ] as const) {
      expect(await cancelStrays(sys, ORDER, d, { write }, providers)).toEqual({ kind: "invalid", reason: expect.stringMatching(reason) });
    }
    // The barrier is not asked of a dry run.
    expect((await cancelStrays(sys, ORDER, { ...DECISION, barrier: "" }, { write: false }, providers)).kind).toBe("dry-run");
    expect(world.shopifyCalls).toEqual([ORDER]);
  });

  it("an unknown order, a non-numeric id, and an order with no stray are refused", async () => {
    expect(await cancel(true, DECISION, "1")).toEqual({ kind: "invalid", reason: "order-not-found: no order 1" });
    expect((await cancel(true, DECISION, "1; DROP TABLE orders")).kind).toBe("invalid");
    await base();
    expect(await cancel(true)).toEqual({ kind: "invalid", reason: `no-stray: order ${ORDER} has no accepted submission without its return identity` });
  });
});

describe("cancel-stray: the CAS — anything changed between the read and the write writes nothing", () => {
  const raced = async (change: (ids: string[]) => Promise<unknown>, strays = 1) => {
    await seedOrder();
    for (let i = 1; i <= strays; i += 1) await seedRow(i);
    const ids: string[] = [];
    for (let i = 1; i <= strays; i += 1) ids.push(await seedStray({}, [{ po: i }]));
    world.during = () => change(ids);
    let before: Awaited<ReturnType<typeof snapshot>> | null = null;
    const original = providers.amphoraReturnsSince;
    // Snapshot after the change, i.e. exactly what a lost CAS must leave behind.
    providers.amphoraReturnsSince = async (since) => {
      before = await snapshot();
      return original(since);
    };
    try {
      const out = await cancel(true);
      expect(out.kind).toBe("changed-meanwhile");
      expect(await snapshot()).toEqual(before);
      const { describeOutcome } = await lib();
      expect(describeOutcome(out).exitCode).toBe(1);
    } finally {
      providers.amphoraReturnsSince = original;
    }
    return ids;
  };

  it.each([
    ["settlement took it (holder + sequence)", (ids: string[]) => q(`UPDATE return_submissions SET holder = 'settlement', admission_seq = admission_seq + 1 WHERE id = $1`, [ids[0]])],
    ["its sequence moved", (ids: string[]) => q(`UPDATE return_submissions SET admission_seq = admission_seq + 1 WHERE id = $1`, [ids[0]])],
    ["a hold opened on it", (ids: string[]) => q(`INSERT INTO settlement_holds (id, submission_id, cause, detail) VALUES (gen_random_uuid(), $1, 'operator', '{}')`, [ids[0]])],
    ["its return was recorded", (ids: string[]) => q(`UPDATE submission_lines SET return_line_item_id = 'gid://shopify/ReturnLineItem/1' WHERE submission_id = $1`, [ids[0]])],
    ["the SELF booking claimed the order", () => q(`UPDATE orders SET return_submitted_at = now() WHERE id = $1`, [ORDER])],
    ["a customer cancelled it", (ids: string[]) => q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [ids[0]])],
    [
      "a new stray was accepted on the order",
      async () => {
        await seedRow(9);
        await seedStray({}, [{ po: 9 }]);
      },
    ],
  ])("%s", async (_, change) => {
    await raced(change);
  });

  it("batch rollback: the second stray's CAS loses, so the first is not cancelled either and no alert is queued", async () => {
    const ids = await raced((ids) => q(`UPDATE return_submissions SET admission_seq = admission_seq + 1 WHERE id = $1`, [ids[1]]), 2);
    for (const id of ids) expect((await subOf(id)).state).toBe("accepted");
    expect(await q(`SELECT * FROM ops_alerts`)).toEqual([]);
  });
});

describe("cancel-stray --list: the census", () => {
  it("lists EVERY accepted submission without its return identity — eligible and refused — and nothing complete", async () => {
    const A = "1001";
    const B = "1002";
    await seedOrder(A);
    await seedOrder(B);
    await seedRow(1, A);
    await seedRow(2, A);
    await seedRow(3, B, { confirmed: true, return_id: "gid://shopify/Return/3", return_line_item_id: "gid://shopify/ReturnLineItem/3" });
    await seedRow(4, B);
    const eligible = await seedStray({}, [{ po: 1 }], A);
    const charged = await seedStray({ charge: 500 }, [{ po: 2 }], A);
    await seedStray({ method: "CORREOS" }, [{ po: 3, rli: "gid://shopify/ReturnLineItem/3" }], B); // complete: not listed
    const correos = await seedStray({ method: "CORREOS" }, [{ po: 4 }], B);
    await seedStray({ state: "cancelled" }, [{ po: 4 }], B); // not accepted: not listed
    world.shopify[B] = okShopify([], new Date("2026-10-01T00:00:00Z"));
    const before = await snapshot();

    const { listStrays, describeList } = await lib();
    const cases = await listStrays(providers);
    expect(await snapshot()).toEqual(before);
    // Ordered by order, then acceptance (two seeds can share a clock tick): compared as a set.
    const byId = (a: [string, string[]], b: [string, string[]]) => a[0].localeCompare(b[0]);
    expect(cases.map((c): [string, string[]] => [c.submissionId, c.refusals]).sort(byId)).toEqual(
      ([
        [eligible, []],
        [charged, ["charged:charge_cents=500"]],
        [correos, ["lane-not-self:CORREOS"]],
      ] as Array<[string, string[]]>).sort(byId)
    );
    expect(cases.map((c) => c.orderId)).toEqual([A, A, B]);
    // One Shopify read per order; ONE Amphora listing from the earliest order's bound.
    expect(world.shopifyCalls).toEqual([A, B]);
    expect(world.amphoraCalls).toEqual([new Date("2026-09-30T00:00:00Z")]);
    expect(describeList(cases).at(-1)).toBe("3 accepted submission(s) without their return identity: 1 eligible, 2 refused.");
  });
});
