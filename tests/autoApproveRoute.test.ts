import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// This route pays customers with no human in the loop. It is PUBLIC —
// middleware.ts matches only /dashboard and /login — so CRON_SECRET is the only
// thing in front of it, and an unset secret must close it rather than open it.
//
// It must also be dry by default: an operator who deploys without setting
// AUTO_APPROVE_ENABLED gets a report, not a hundred payouts.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: {} }))()));

const RECEIVED_LONG_AGO = "2026-08-17T12:56:05";

const state = {
  returns: [] as any[],
  pages: null as any[][] | null,
  pageFails: null as number | null,
  /** A row whose submission lookup throws (an evaluation error before any payout). */
  lookupThrowsOn: null as number | null,
  /** What the preview's admission read answers, per submission (manual-dry). */
  prepared: {} as Record<string, any>,
  prepareThrowsOn: null as string | null,
  prepareThrowsWith: null as unknown,
  existingOps: {} as Record<string, any[]>,
  /** Submissions other than `sub-<order>` touching the rows, by state. */
  otherSubmissions: {} as Record<string, string>,
  /** The ledger's execution eligibility per submission (lib/settlement/ledger.ts ExecutionEligibility). */
  eligibility: {} as Record<string, any>,
  ownerThrowsOn: null as number | null,
  /** Rows belong to no accepted submission: admission is asked about a prospective legacy one. */
  unowned: false,
  /** Legacy rows no accepted submission owns, with no approved terms (D4 = A): the lookup holds them. */
  unapproved: [] as number[],
  /** The kind of the one operation the mocked admission plans (a refund, or a credit's card). */
  prepareKind: "process_refund" as "process_refund" | "gift_card",
  orders: [] as any[],
  shopifyStatuses: {} as Record<string, string>,
  skus: {} as Record<string, string>,
  settleThrowsOn: null as string | null,
  /** Which variant a settle call REFUSES (returns settled:false) and with what
   *  reason. A refusal is not a throw: the payout simply did not happen. */
  settleRefusesOn: null as { variant: string; reason: string; holdId?: string } | null,
  /** Rows admission adds to the one asked for (a whole exchange). */
  siblingsOf: {} as Record<number, number[]>,
  /** A non-paid ledger status per variant (in-flight, unresolved). */
  statusOf: {} as Record<string, string>,
  /** Virtual milliseconds each settle call consumes, so the wall-clock budget
   *  can be driven without real waiting. */
  msPerSettle: 0,
};
const settled: string[] = [];
const alerts: string[] = [];
const alertBodies: string[] = [];
/** The clock the route reads. Advanced only by the settle mock below. */
const clock = { t: 0 };

// Amphora is mocked at the HTTP layer UNDER the complete reader
// (lib/server/amphoraListing.ts): the route reads every page for real.
// `state.pages`, when set, is the listing page by page; otherwise one page of
// `state.returns`. `state.pageFails` makes that page's request fail.
/** Amphora's configuration, stubbed per test and restored after it (vi.unstubAllEnvs). */
function stubAmphoraEnv() {
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", "https://api.amphora.test/prod-integrations-api");
}
const LIST = "https://api.amphora.test/prod-integrations-api/Shameless/returns";
const http = vi.hoisted(() => ({ calls: 0 }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      request: async (config: any) => {
        http.calls += 1;
        const pages: any[][] = state.pages ?? [state.returns];
        const n = config.url === LIST ? 1 : Number(new URL(config.url).searchParams.get("page"));
        if (state.pageFails === n) throw Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } });
        return { data: { return_orders: pages[n - 1], next_url: n < pages.length ? `${LIST}?page=${n + 1}` : null } };
      },
    },
  };
});
vi.mock("@/db/queries", () => ({
  getOrdersWithUnsettledReturns: async () => state.orders,
  getReturnStatusesByIds: async () => state.shopifyStatuses,
  getVariantSkusByIds: async () => state.skus,
}));
// Settlement executes a SUBMISSION (S2). Each order here has one submission,
// `sub-<order id>`; the route groups the gate's rows by it and calls
// `settleSubmission` once per submission, which reports every admitted row.
const rowVariant: Record<number, string> = {};
const rowOrder: Record<number, string> = {};
const settleCalls: Array<[string, number[]]> = [];
const settleCaps: unknown[] = [];
const lookups: number[] = [];
vi.mock("@/lib/settlement/legacy", () => ({
  LEGACY_UNAPPROVED: "legacy-unapproved",
  // Read-only since D4 = A (lib/settlement/legacy.ts): its own behaviour is
  // proven in tests/legacyAdmissionUnapproved.test.ts; here it only answers.
  submissionForRow: async (orderId: string, id: number) => {
    lookups.push(id);
    if (state.lookupThrowsOn === id) throw new Error("database blip");
    // The cron mints the order the row was selected under (F1 §10).
    if (String(orderId) !== String(rowOrder[id])) return { ok: false, held: "no-such-line" };
    // As the real one: the owner lookup first (it throws on two owners), then the D4 hold.
    if (state.ownerThrowsOn === id) throw new Error(`row ${id} belongs to 2 accepted submissions`);
    if (state.unowned || state.unapproved.includes(id)) return { ok: false, held: "legacy-unapproved" };
    return { ok: true, submissionId: `sub-${rowOrder[id]}` };
  },
}));
vi.mock("@/lib/settlement/ledger", () => ({
  submissionOfRow: async (id: number) => {
    if (state.ownerThrowsOn === id) throw new Error(`row ${id} belongs to 2 accepted submissions`);
    if (state.unowned) return null;
    return `sub-${rowOrder[id]}`;
  },
  // Every operation touching the rows: the order's own submission's, plus
  // any other submission's (a reconciliation, a cancelled one) the test names.
  operationsTouchingRows: async (ids: number[]) => {
    const subs = new Set([...ids.map((id) => `sub-${rowOrder[id]}`), ...Object.keys(state.otherSubmissions)]);
    return Array.from(subs).flatMap((sub) =>
      (state.existingOps[sub] ?? []).map((o) => ({
        submissionState: state.otherSubmissions[sub] ?? "accepted", submissionProvenance: null,
        eligibility: state.eligibility[sub] ?? { blockingHolds: [], holder: null, legacyShape: false }, ...o,
      }))
    );
  },
}));
// The preview's admission read (manual-dry). Its own behaviour is proven in
// tests/prepareAdmission.test.ts; here it only answers.
const prepareCalls: Array<[any, number[]]> = [];
const prepareOptions: unknown[] = [];
vi.mock("@/lib/settlement/admission", () => ({
  prepareAdmission: async (source: any, requested: number[], options?: unknown) => {
    prepareCalls.push([source, requested]);
    prepareOptions.push(options);
    if (state.prepareThrowsOn && source.submissionId === state.prepareThrowsOn) throw state.prepareThrowsWith ?? new Error("shopify timeout");
    // As the real one (D4 = A): rows no accepted submission owns are held, never planned.
    if (source.kind === "prospective-legacy") {
      return { kind: "held", reason: "legacy-unapproved", submissionId: null, requested, expanded: null, basket: requested,
        gaps: [], reads: [], acceptedDemand: [], stockSimulated: false, holdId: null };
    }
    return (
      state.prepared[source.submissionId] ?? {
        kind: "plan", submissionId: source.submissionId ?? null, seenSeq: 0, requested, expanded: requested, basket: requested,
        existing: [], stockSimulated: false, reverseFulfillment: [], gaps: [], reads: [], acceptedDemand: [],
        ops: [{ id: "op-1", kind: state.prepareKind, scope_key: `money:${source.submissionId ?? "new"}:${requested[0]}`, members: requested,
          after: null, amount_cents: 4500 * requested.length, currency: "EUR",
          request: state.prepareKind === "gift_card"
            ? { kind: "gift_card", variables: { input: { initialValue: "1.00" } }, check: {} }
            : { kind: "process_refund", variables: { input: { notifyCustomer: true, returnId: "gid://shopify/Return/1" } }, check: {} } }],
      }
    );
  },
}));
vi.mock("@/lib/settlement/settle", () => ({
  settleSubmission: async (cap: unknown, submissionId: string, ids: number[]) => {
    clock.t += state.msPerSettle;
    settleCaps.push(cap);
    settleCalls.push([submissionId, ids]);
    const variants = ids.map((id) => rowVariant[id]);
    if (state.settleThrowsOn && variants.includes(state.settleThrowsOn)) throw new Error("shopify down");
    // Admission admits the whole exchange from either row.
    const admitted = Array.from(new Set([...ids, ...(state.siblingsOf[ids[0]] ?? [])]));
    return {
      submissionId,
      lines: admitted.map((id) => {
        const refusal = state.settleRefusesOn;
        if (refusal && refusal.variant === rowVariant[id]) {
          return { productsorderId: id, status: refusal.reason };
        }
        settled.push(rowVariant[id]);
        return { productsorderId: id, status: state.statusOf[rowVariant[id]] ?? "paid" };
      }),
      holdId: state.settleRefusesOn?.holdId ?? null,
    };
  },
}));
// The outbox is tested on its own in tests/opsAlertOutbox.test.ts; here it
// only records what the route queued.
const queued: Array<{ dedupeKey: string; subject: string; body: string }> = [];
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlerts: async (list: any[]) => {
    queued.push(...list);
    return { failed: 0 };
  },
}));

vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async (subject: string, body: string) => {
    alerts.push(subject);
    alertBodies.push(body);
  },
}));

function rowIdOf(orderId: string, v: string) {
  const id = Number(orderId) * 10 + Number(v.slice(1));
  rowVariant[id] = v;
  rowOrder[id] = orderId;
  return id;
}

function order(id: string, variantIds: string[]) {
  return {
    id,
    orderNumber: `#${id}`,
    products: variantIds.map((v) => ({
      id: rowIdOf(id, v), variant_id: v, quantity: 1, confirmed: true, refunded: false,
      return_id: `gid://shopify/Return/${v}`, price: "50", action: "DEVOLUCIÓN", credit: false,
    })),
  };
}
/** A synthetic listing record with every key R6 requires (required-nullable ones as null). */
function amphoraReturn(orderId: string, skus: string[], over: any = {}) {
  const { items, ...rest } = over;
  return {
    id: `SHP ${orderId}`, order_id: `SHP ${orderId}`, name: `#${orderId}`, external_id: orderId,
    internal_status: "RECEIVED",
    time: null, time_approved: null, time_received: RECEIVED_LONG_AGO, time_processed: null, time_carrier_delivered: null,
    carrier: null, carrier_number: null, carrier_url: null,
    items: (items ?? skus.map((sku: string) => ({ sku, quantity: "1", quantity_received: "1" }))).map((i: any) => ({
      sku: null, product_id: null, ...i,
    })),
    ...rest,
  };
}

async function call(headers: Record<string, string> = {}, query = "") {
  const { GET } = await import("@/app/api/cron/auto-approve/route");
  return GET(new Request(`https://x.test/api/cron/auto-approve${query}`, { headers }));
}

beforeEach(() => {
  state.pages = null;
  state.pageFails = null;
  state.lookupThrowsOn = null;
  state.prepared = {};
  state.prepareThrowsOn = null;
  state.prepareThrowsWith = null;
  state.existingOps = {};
  state.otherSubmissions = {};
  state.eligibility = {};
  state.ownerThrowsOn = null;
  state.unowned = false;
  state.unapproved = [];
  state.prepareKind = "process_refund";
  prepareCalls.length = 0;
  prepareOptions.length = 0;
  http.calls = 0;
  settled.length = 0;
  alerts.length = 0;
  queued.length = 0;
  alertBodies.length = 0;
  state.siblingsOf = {};
  state.statusOf = {};
  settleCalls.length = 0;
  settleCaps.length = 0;
  lookups.length = 0;
  state.msPerSettle = 0;
  clock.t = 0;
  // The route measures its own wall clock with `Date.now()`. Driving that from
  // the settle mock is what lets a test prove the budget actually stops the
  // loop instead of only asserting the field exists.
  vi.spyOn(Date, "now").mockImplementation(() => clock.t);
  state.orders = [order("1001", ["v1"])];
  state.returns = [amphoraReturn("1001", ["SKU1"])];
  state.shopifyStatuses = { "gid://shopify/Return/v1": "OPEN" };
  state.skus = { v1: "SKU1" };
  state.settleThrowsOn = null;
  state.settleRefusesOn = null;
  stubAmphoraEnv();
  vi.stubEnv("CRON_SECRET", "s3cret");
  vi.stubEnv("AUTO_APPROVE_ENABLED", "true");
  vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", undefined);
  vi.stubEnv("AUTO_APPROVE_GRACE_DAYS", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("auto-approve cron — authorisation", () => {
  it("401s when no secret is configured, rather than running open", async () => {
    vi.stubEnv("CRON_SECRET", undefined);
    const res = await call({ authorization: "Bearer anything" });
    expect(res.status).toBe(401);
    expect(settled).toHaveLength(0);
  });

  it("401s on a wrong bearer", async () => {
    expect((await call({ authorization: "Bearer wrong" })).status).toBe(401);
    expect(settled).toHaveLength(0);
  });

  it("401s when the header is missing entirely", async () => {
    expect((await call()).status).toBe(401);
    expect(settled).toHaveLength(0);
  });
});

describe("auto-approve cron — settling", () => {
  it("settles an eligible line", async () => {
    const res = await call({ authorization: "Bearer s3cret" });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(settled).toEqual(["v1"]);
    expect(body.settled).toBe(1);
  });

  it("does not settle a return Shopify has already closed", async () => {
    state.shopifyStatuses = { "gid://shopify/Return/v1": "CLOSED" };
    const body = await (await call({ authorization: "Bearer s3cret" })).json();
    expect(settled).toHaveLength(0);
    expect(body.held).toContainEqual({ order: "#1001", reason: "shopify-not-open:CLOSED" });
  });

  it("does not settle when the warehouse is a garment short", async () => {
    state.returns = [amphoraReturn("1001", ["SKU1"], {
      items: [{ sku: "SKU1", quantity: "1", quantity_received: "0" }],
    })];
    const body = await (await call({ authorization: "Bearer s3cret" })).json();
    expect(settled).toHaveLength(0);
    expect(body.held).toContainEqual({ order: "#1001", reason: "short-receipt:SKU1" });
  });

  it("holds every line on an order when one sibling is short", async () => {
    state.orders = [order("1001", ["v1", "v2"])];
    state.skus = { v1: "SKU1", v2: "SKU2" };
    state.shopifyStatuses = {
      "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN",
    };
    state.returns = [amphoraReturn("1001", [], { items: [
      { sku: "SKU1", quantity: "1", quantity_received: "1" },
      { sku: "SKU2", quantity: "1", quantity_received: "0" },
    ] })];
    await call({ authorization: "Bearer s3cret" });
    expect(settled).toHaveLength(0);
  });

  it("holds an order with no Amphora record at all", async () => {
    state.returns = [];
    const body = await (await call({ authorization: "Bearer s3cret" })).json();
    expect(settled).toHaveLength(0);
    expect(body.held).toContainEqual({ order: "#1001", reason: "no-amphora-record" });
  });
});

function threeEligibleOrders() {
  state.orders = [order("1001", ["v1"]), order("1002", ["v2"]), order("1003", ["v3"])];
  state.skus = { v1: "SKU1", v2: "SKU2", v3: "SKU3" };
  state.shopifyStatuses = {
    "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN",
    "gid://shopify/Return/v3": "OPEN",
  };
  state.returns = [
    amphoraReturn("1001", ["SKU1"]), amphoraReturn("1002", ["SKU2"]), amphoraReturn("1003", ["SKU3"]),
  ];
}

describe("auto-approve cron — throttles", () => {
  it("stops at the per-run cap and reports the remainder", async () => {
    threeEligibleOrders();
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "2");

    const body = await (await call({ authorization: "Bearer s3cret" })).json();
    expect(settled).toHaveLength(2);
    expect(body.capped).toBe(true);
  });

  it("stops starting settlements once the wall-clock budget is spent", async () => {
    // The money bug this guards: Vercel kills the function mid-`await`, the
    // payout has happened but `refunded` was never written, and the next run
    // pays the same garment again. Refusing to START work near the edge is the
    // only thing that bounds the window.
    threeEligibleOrders();
    state.msPerSettle = 25_000; // two settlements clear 40s

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settled).toEqual(["v1", "v2"]);
    expect(body.budgetExhausted).toBe(true);
    // Distinct from the cap — nothing here hit the per-run limit.
    expect(body.capped).toBe(false);
  });

  it("reports budgetExhausted false on a run that finishes inside the budget", async () => {
    threeEligibleOrders();

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settled).toHaveLength(3);
    expect(body.budgetExhausted).toBe(false);
  });

  it("keeps the default grace period when AUTO_APPROVE_GRACE_DAYS is blank", async () => {
    // `Number("")` is 0 and `0 >= 0` passes the old guard, so a variable added
    // in the Vercel dashboard and left blank meant "no grace period at all" —
    // a fail-OPEN on a safety control. Blank must read as absent.
    vi.stubEnv("AUTO_APPROVE_GRACE_DAYS", "");
    state.returns = [
      amphoraReturn("1001", ["SKU1"], { time_received: new Date().toISOString() }),
    ];

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settled).toHaveLength(0);
    expect(body.held).toContainEqual({ order: "#1001", reason: "within-grace" });
  });

  it("keeps the default cap when AUTO_APPROVE_MAX_PER_RUN is blank", async () => {
    // Same helper, the other direction: blank used to mean a cap of 0, which
    // settled nothing at all.
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "");
    threeEligibleOrders();

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settled).toHaveLength(3);
    expect(body.capped).toBe(false);
  });

  it("is DRY when AUTO_APPROVE_ENABLED is unset — a deploy alone pays nobody", async () => {
    vi.stubEnv("AUTO_APPROVE_ENABLED", undefined);
    const body = await (await call({ authorization: "Bearer s3cret" })).json();
    expect(settled).toHaveLength(0);
    expect(body.dry).toBe(true);
    expect(body.settled).toBe(1); // reports what it WOULD have settled
  });

  it("is DRY on ?dry=1 even when armed", async () => {
    const body = await (await call({ authorization: "Bearer s3cret" }, "?dry=1")).json();
    expect(settled).toHaveLength(0);
    expect(body.dry).toBe(true);
  });

  // Only the exact string "true" arms this. Anything else — a truthy-looking
  // "1", the shouted "TRUE", or the blank value Vercel produces when someone
  // adds a variable and leaves it empty — must pay nobody.
  for (const value of ["1", "TRUE", ""]) {
    it(`is DRY when AUTO_APPROVE_ENABLED is ${JSON.stringify(value)}`, async () => {
      vi.stubEnv("AUTO_APPROVE_ENABLED", value);
      const body = await (await call({ authorization: "Bearer s3cret" })).json();
      expect(settled).toHaveLength(0);
      expect(body.dry).toBe(true);
    });
  }
});

describe("auto-approve cron — honest reporting", () => {
  it("counts a batched exchange once per line and holds nothing", async () => {
    // Settlement executes the submission, not a row: the route groups the
    // gate's rows by submission so a sibling is never asked about again and
    // reported as a failure moments after being paid.
    state.orders = [order("1001", ["v1", "v2"])];
    state.skus = { v1: "SKU1", v2: "SKU2" };
    state.shopifyStatuses = {
      "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN",
    };
    state.returns = [amphoraReturn("1001", ["SKU1", "SKU2"])];
    // Both rows belong to one submission: ONE settleSubmission call.
    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settleCalls).toEqual([["sub-1001", [10011, 10012]]]);
    // Under the cron's own capability, minted at its entry (F1 spec §11).
    expect(settleCaps).toEqual([{ job: "auto-approve" }]);
    expect(body.settled).toBe(2); // both lines are counted
    expect(body.held).toEqual([]);
  });

  it("falls back to the order id when orderNumber is null", async () => {
    const o = order("1001", ["v1"]);
    o.orderNumber = null as any;
    state.orders = [o];
    state.shopifyStatuses = { "gid://shopify/Return/v1": "CLOSED" };

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(body.held).toContainEqual({
      order: "1001",
      reason: "shopify-not-open:CLOSED",
    });
  });
});

describe("auto-approve cron — resilience", () => {
  it("keeps settling after one line throws, and alerts on it", async () => {
    state.orders = [order("1001", ["v1"]), order("1002", ["v2"])];
    state.skus = { v1: "SKU1", v2: "SKU2" };
    state.shopifyStatuses = {
      "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN",
    };
    state.returns = [amphoraReturn("1001", ["SKU1"]), amphoraReturn("1002", ["SKU2"])];
    state.settleThrowsOn = "v1";

    const body = await (await call({ authorization: "Bearer s3cret" })).json();
    expect(settled).toEqual(["v2"]);
    expect(alerts.join(" ")).toContain("AUTO-APPROVE");
    expect(body.settled).toBe(1);
  });

  it("says money may have moved only when a payout was actually attempted", async () => {
    state.settleThrowsOn = "v1";

    await call({ authorization: "Bearer s3cret" });

    expect(alerts[0]).toContain("AUTO-APPROVE FAILED");
    // The ledger makes a mid-settlement throw safe to say plainly.
    expect(alertBodies[0]).toContain("nothing is paid twice");
  });

  it("does not claim money moved when the throw came before any payout", async () => {
    // The submission lookup throws — strictly before `settleSubmission` is
    // ever entered. (A malformed Amphora payload no longer reaches the gate:
    // the complete reader refuses the whole listing.) Alerting "money may
    // have moved" here sends whoever is on call chasing a refund that never
    // happened; this repo has already done that once.
    state.lookupThrowsOn = 10011;

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settled).toHaveLength(0);
    expect(body.held).toContainEqual({ order: "#1001", reason: "threw" });
    expect(alerts[0]).toContain("AUTO-APPROVE HELD");
    expect(alertBodies[0]).toContain("NO MONEY MOVED");
    expect(alertBodies[0]).not.toContain("nothing is paid twice");
  });
});

describe("auto-approve cron — a refused payout is not a quiet one", () => {
  // The silence that stranded #311882. The gate passed the line, Shopify
  // refused the refund because the stored transaction was a FAILED payment
  // attempt, the route recorded `settle-refused:refund-failed` in a 200 body
  // and told nobody. It retried and failed every morning for five days.
  it("alerts ops when a settlement is refused", async () => {
    state.settleRefusesOn = { variant: "v1", reason: "held:rejected:process_refund" };

    await call({ authorization: "Bearer s3cret" });

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("#1001");
    expect(alerts[0]).toContain("NOT SETTLED");
  });

  // #313014, 19 Dec 2026: an operator hold taken on purpose re-sent NOT
  // SETTLED every run (hourly), on top of the hold's own one-time alert.
  it("does not re-alert a refusal by a settlement hold — the hold alerted once itself", async () => {
    state.settleRefusesOn = { variant: "v1", reason: "held:operator:hold-1", holdId: "hold-1" };

    const res = await call({ authorization: "Bearer s3cret" });
    const body = await res.json();

    expect(alerts).toHaveLength(0);
    // Still reported as held in the run's own result.
    expect(body.held).toContainEqual({ order: "#1001", reason: "held:operator:hold-1" });
  });

  it("still alerts a refusal that no hold covers", async () => {
    state.settleRefusesOn = { variant: "v1", reason: "held:rejected:process_refund" };

    await call({ authorization: "Bearer s3cret" });

    expect(alerts).toHaveLength(1);
  });

  it("names the refusal reason in the alert body", async () => {
    state.settleRefusesOn = { variant: "v1", reason: "held:no-refund-transaction:10011" };

    await call({ authorization: "Bearer s3cret" });

    expect(alertBodies[0]).toContain("no-refund-transaction");
  });

  it("says THIS run dispatched nothing when ADMISSION held it — never that no money ever moved (finding 11)", async () => {
    state.settleRefusesOn = { variant: "v1", reason: "held:no-refund-transaction:10011" };

    await call({ authorization: "Bearer s3cret" });

    // A refusal means this run sent nothing. It proves nothing about an earlier
    // run, which may have paid a sibling effect — so the alert says exactly
    // that, and points at the ledger rather than at "the customer got nothing".
    expect(alertBodies[0]).toContain("This run dispatched nothing to Shopify");
    expect(alertBodies[0]).toContain("check the order's settlement operations");
    expect(alertBodies[0]).not.toContain("NO money moved");
  });

  it("does not claim 'NO money moved' for a rejected effect — a sibling effect may be done", async () => {
    state.settleRefusesOn = { variant: "v1", reason: "held:rejected:process_goods" };

    await call({ authorization: "Bearer s3cret" });

    expect(alertBodies[0]).toContain("REJECTED");
    expect(alertBodies[0]).not.toContain("NO money moved");
  });

  it.each(["in-flight", "unresolved", "goods-pending"])(
    "does not alert or hold a %s line — the ledger owns it, and an unresolved op raised its own alert",
    async (status) => {
      state.statusOf = { v1: status };

      const body = await (await call({ authorization: "Bearer s3cret" })).json();

      expect(alerts).toHaveLength(0);
      expect(body.held).toEqual([]);
      expect(body.unfinished).toEqual([{ order: "#1001", row: 10011, status }]);
    }
  );

  it("still reports the refusal in the held list", async () => {
    state.settleRefusesOn = { variant: "v1", reason: "held:rejected:process_refund" };

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(body.held).toContainEqual({
      order: "#1001",
      reason: "held:rejected:process_refund",
    });
    expect(body.settled).toBe(0);
  });

  // Gate holds are the normal state of the sweep — 112 of them on 2026-09-14.
  // Alerting on those would bury the one that means a customer is unpaid.
  it("stays silent on an ordinary gate hold", async () => {
    state.shopifyStatuses = { "gid://shopify/Return/v1": "CLOSED" };

    await call({ authorization: "Bearer s3cret" });

    expect(alerts).toHaveLength(0);
  });

  it("does not alert, record or settle in a dry run — nothing was tried", async () => {
    state.settleRefusesOn = { variant: "v1", reason: "held:rejected:process_refund" };
    vi.stubEnv("AUTO_APPROVE_ENABLED", "false");

    await call({ authorization: "Bearer s3cret" });

    expect(alerts).toHaveLength(0);
    // A dry run makes the armed run's own lookup — read-only since D4 = A —
    // and never settles.
    expect(lookups).toEqual([10011]);
    expect(settleCalls).toHaveLength(0);
  });
});

describe("auto-approve cron — which Amphora record the gate reads", () => {
  it("holds an order with two records we created, and queues the conflict", async () => {
    state.returns = [
      amphoraReturn("1001", ["SKU1"]),
      amphoraReturn("1001", ["SKU1"], { id: "RET 179000000000000001" }),
    ];

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settled).toEqual([]);
    expect(body.held).toContainEqual({ order: "#1001", reason: "no-amphora-record" });
    expect(body.conflicts).toBe(1);
    expect(queued[0].dedupeKey).toBe("match-conflict:SHP 1001");
  });

  it("reads OUR record, not the PENDING shadow beside it (#311886's shape)", async () => {
    // With the shadow picked, the gate would hold on PENDING forever and never
    // see the warehouse count at all.
    state.returns = [
      amphoraReturn("1001", ["SKU1"], { id: "SHP 1001", external_id: null, internal_status: "PENDING" }),
      amphoraReturn("1001", ["SKU1"], { id: "RET 179000000000000001" }),
    ];

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settled).toEqual(["v1"]);
    expect(body.conflicts).toBe(0);
  });
});

// ── Plan 2026-12-14: the complete listing, wired (T "Wiring") ────────────────

describe("auto-approve cron — every Amphora page", () => {
  it("REVERT-TO-PROVE: an eligible order that exists only on page 2 reaches settleSubmission exactly once", async () => {
    state.pages = [[amphoraReturn("999", ["SKU9"], { id: "SHP 999", order_id: "SHP 999", external_id: null })], [amphoraReturn("1001", ["SKU1"])]];

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settleCalls).toEqual([["sub-1001", [10011]]]);
    expect(body.settled).toBe(1);
    expect(http.calls).toBe(2);
  });

  it("REVERT-TO-PROVE (dedupe): the cursor's inclusive boundary repeats our record on page 2 — it still settles once, with no conflict", async () => {
    const boundary = amphoraReturn("1001", ["SKU1"], { id: "RET 179000000000000001" });
    state.pages = [[boundary], [JSON.parse(JSON.stringify(boundary))]];

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(body.conflicts).toBe(0);
    expect(queued).toEqual([]);
    expect(settleCalls).toEqual([["sub-1001", [10011]]]);
  });

  it("REVERT-TO-PROVE (schema): a received count that is not a count (\"0x1\") refuses the whole run instead of paying", async () => {
    // Number("0x1") is 1: without the record schema the gate would read one
    // garment received and pay. The reader refuses the listing instead.
    state.returns = [amphoraReturn("1001", ["SKU1"], { items: [{ sku: "SKU1", quantity: "1", quantity_received: "0x1" }] })];

    const res = await call({ authorization: "Bearer s3cret" });

    expect(settleCalls).toEqual([]);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ failure: "shape", mode: "armed" });
  });

  it("a record on page 2 that contradicts makes an otherwise eligible order from page 1 NOT settle", async () => {
    state.pages = [
      [amphoraReturn("1001", ["SKU1"], { id: "RET 179000000000000001" })],
      [amphoraReturn("5", ["SKU1"], { id: "RET 179000000000000002", order_id: "SHP 5", external_id: "1001" })],
    ];

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settleCalls).toEqual([]);
    expect(body.held).toContainEqual({ order: "#1001", reason: "no-amphora-record" });
    expect(queued.map((a) => a.dedupeKey)).toEqual(["match-conflict:RET 179000000000000002"]);
  });

  it.each(["armed", "unarmed"] as const)(
    "%s: a failed page 2 does zero listing-dependent work and queues exactly one keyed alert",
    async (mode) => {
      if (mode === "unarmed") vi.stubEnv("AUTO_APPROVE_ENABLED", undefined);
      state.pages = [[amphoraReturn("1001", ["SKU1"])], [amphoraReturn("1002", ["SKU2"])]];
      state.pageFails = 2;

      const res = await call({ authorization: "Bearer s3cret" });

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: "Amphora listing unreadable", failure: "http", mode, alertsNotQueued: 0 });
      expect(settleCalls).toEqual([]);
      expect(lookups).toEqual([]);
      expect(alerts).toEqual([]);
      expect(queued.map((a) => a.dedupeKey)).toEqual([`amphora-listing:auto-approve:http:${new Date().toISOString().slice(0, 10)}`]);
    }
  );
});

describe("auto-approve cron — manual-dry (?dry=1) writes and sends nothing (D2) and shows the real decisions (D4)", () => {
  const dryCall = async () => call({ authorization: "Bearer s3cret" }, "?dry=1");

  it("on a conflict: lists what it would alert, queues nothing", async () => {
    state.returns = [amphoraReturn("1001", ["SKU1"]), amphoraReturn("1001", ["SKU1"], { id: "RET 179000000000000001" })];

    const body = await (await dryCall()).json();

    expect(body.mode).toBe("manual-dry");
    expect(body.conflictsWouldAlert).toEqual([{ kind: "ambiguous-order", amphoraId: "SHP 1001", dedupeKey: "match-conflict:SHP 1001" }]);
    expect(queued).toEqual([]);
    expect(alerts).toEqual([]);
    expect(lookups).toEqual([]);
    expect(settleCalls).toEqual([]);
  });

  it("on a throw: reports the order's error, alerts nothing", async () => {
    state.prepareThrowsOn = "sub-1001";

    const body = await (await dryCall()).json();

    expect(body.orders[0]).toMatchObject({ order: "#1001", error: { source: "preview:order", class: "Error", status: null } });
    expect(alerts).toEqual([]);
    expect(queued).toEqual([]);
    expect(settleCalls).toEqual([]);
  });

  it("on a listing failure: 502, nothing queued", async () => {
    state.pages = [[amphoraReturn("1001", ["SKU1"])], []];
    state.pageFails = 2;

    const res = await dryCall();

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Amphora listing unreadable", failure: "http", mode: "manual-dry", alertsNotQueued: 0 });
    expect(queued).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it("evaluates every outstanding order past the cap, and labels the capped forecast beside the uncapped plan", async () => {
    threeEligibleOrders();
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "2");

    const body = await (await dryCall()).json();

    expect(body.orders.map((o: any) => [o.order, o.gate.settle, o.submissions.length])).toEqual([
      ["#1001", true, 1],
      ["#1002", true, 1],
      ["#1003", true, 1],
    ]);
    expect(body.totals).toMatchObject({ evaluated: 3, gateYes: 3, plannedLines: 3, forecastLines: 2 });
    expect(body.forecast).toMatchObject({ cap: 2, capped: true, lines: 2 });
    expect(body.forecast.admissions.map((a: any) => a.order)).toEqual(["#1001", "#1002"]);
    expect(body.timingsMs).toEqual(expect.objectContaining({ listing: expect.any(Number), decisions: expect.any(Number) }));
  });

  it("reports existing ledger operations even when the gate refuses the order", async () => {
    state.shopifyStatuses = { "gid://shopify/Return/v1": "CLOSED" };
    state.existingOps["sub-1001"] = [
      { id: "op-9", submissionId: "sub-1001", kind: "gift_card", scopeKey: "credit:sub-1001:10011", members: [10011], after: null,
        amountCents: 5175, currency: "EUR", state: "dispatched", dispatchedAt: new Date("2026-12-01T10:00:00Z"), effectRef: null,
        request: { kind: "gift_card", variables: { input: { code: "SECRETCODE1234", customerId: "gid://shopify/Customer/9" } }, check: { code: "SECRETCODE1234" } },
        attempt: 1, leaseGen: 1, owner: null, leaseUntil: null, evidence: { raw: "x" }, error: null },
    ];

    const body = await (await dryCall()).json();

    expect(body.orders[0].gate).toEqual({ settle: false, reason: "shopify-not-open:CLOSED" });
    expect(body.orders[0].existing).toEqual([
      {
        submissionId: "sub-1001",
        submissionState: "accepted",
        historical: false,
        ops: [{ id: "op-9", kind: "gift_card", members: [10011], amountCents: 5175, currency: "EUR", after: null,
          scopeKey: "credit:sub-1001:10011", notification: "shopify-default", state: "dispatched",
          dispatchedAt: "2026-12-01T10:00:00.000Z", effectRef: null, readiness: "not-runnable",
          eligibility: { blockingHolds: [], holder: null, legacyShape: false }, execution: "not-claimable", refusal: null,
          correlationKey: "sub-1001|gift_card|10011|5175|EUR" }],
      },
    ]);
  });

  it("is redacted: no gift-card code, no raw Shopify request body, no customer details", async () => {
    state.existingOps["sub-1001"] = [
      { id: "op-9", submissionId: "sub-1001", kind: "gift_card", scopeKey: "credit:sub-1001:10011", members: [10011], after: null,
        amountCents: 5175, currency: "EUR", state: "done", dispatchedAt: null, effectRef: "gid://shopify/GiftCard/5",
        request: { kind: "gift_card", variables: { input: { code: "SECRETCODE1234", note: "c@example.com" } }, check: { code: "SECRETCODE1234" } },
        attempt: 1, leaseGen: 1, owner: null, leaseUntil: null, evidence: { email: "c@example.com" }, error: null },
    ];

    const text = await (await dryCall()).text();

    expect(text).not.toContain("SECRETCODE1234");
    expect(text).not.toContain("c@example.com");
    expect(text).not.toContain("variables");
    expect(text).not.toContain("gid://shopify/Return/1"); // the planned op's request body
    expect(JSON.parse(text).orders[0].submissions[0].newOps).toEqual([
      { kind: "process_refund", members: [10011], amountCents: 4500, currency: "EUR", after: null, scopeKey: "money:sub-1001:10011", notification: "notifies",
        correlationKey: "sub-1001|process_refund|10011|4500|EUR" },
    ]);
  });
});

describe("auto-approve cron — manual-dry gives admission no legacy readers (D4 = A)", () => {
  it("every admission read of the preview gets only its evidence observer: no fee table, no facts reader", async () => {
    const res = await call({ authorization: "Bearer s3cret" }, "?dry=1");
    expect(res.status).toBe(200);
    expect(prepareOptions.length).toBeGreaterThan(0);
    for (const o of prepareOptions) expect(Object.keys(o as object)).toEqual(["observe"]);
  });
});

describe("auto-approve cron — manual-dry errors are redacted (review F9)", () => {
  it("a throw whose message and HTTP body carry customer data shows only source, class and status", async () => {
    state.prepareThrowsOn = "sub-1001";
    state.prepareThrowsWith = Object.assign(new Error("Shopify said no for ana@example.test"), {
      name: "AxiosError",
      response: { status: 502, data: { customer: { email: "ana@example.test", phone: "+34600111222" } } },
    });

    const text = await (await call({ authorization: "Bearer s3cret" }, "?dry=1")).text();

    expect(text).not.toContain("ana@example.test");
    expect(text).not.toContain("+34600111222");
    expect(JSON.parse(text).orders[0].error).toEqual({ source: "preview:order", class: "AxiosError", status: 502 });
  });
});

describe("auto-approve cron — manual-dry existing operations and ownership (review F6)", () => {
  const dryCall = async () => call({ authorization: "Bearer s3cret" }, "?dry=1");
  const op = (over: Record<string, unknown>) => ({
    id: "op-x", submissionId: "sub-1001", kind: "process_refund", scopeKey: "money:x", members: [10011], after: null,
    amountCents: 4500, currency: "EUR", state: "done", dispatchedAt: null, effectRef: null, request: { kind: "process_refund" },
    attempt: 1, leaseGen: 1, owner: null, leaseUntil: null, evidence: null, error: null, ...over,
  });

  it("shows a reconciled submission's operation on the order's rows, marked historical and refused (its own state stays pending)", async () => {
    state.otherSubmissions = { "rec-1": "reconciled" };
    state.existingOps["rec-1"] = [op({ id: "op-r", submissionId: "rec-1", scopeKey: "money:rec-1:10011", state: "pending" })];

    const body = await (await dryCall()).json();

    expect(body.orders[0].existing).toEqual([
      expect.objectContaining({ submissionId: "rec-1", submissionState: "reconciled", historical: true,
        ops: [expect.objectContaining({ id: "op-r", state: "pending", readiness: "ready", execution: "refused",
          refusal: { kind: "not-accepted", submissionState: "reconciled" } })] }),
    ]);
  });

  it("an accepted submission's pending, rejected and expired-claimed operations are ready; a live claim and a done one are not runnable", async () => {
    state.existingOps["sub-1001"] = [
      op({ id: "a", scopeKey: "a", state: "pending" }),
      op({ id: "b", scopeKey: "b", state: "rejected" }),
      op({ id: "c", scopeKey: "c", state: "claimed", leaseUntil: new Date(0) }),
      op({ id: "d", scopeKey: "d", state: "claimed", leaseUntil: new Date(8.64e15) }),
      op({ id: "e", scopeKey: "e", state: "done" }),
    ];

    const body = await (await dryCall()).json();

    expect(body.orders[0].existing[0].ops.map((o: any) => [o.id, o.readiness])).toEqual([
      ["a", "ready"], ["b", "ready"], ["c", "ready"], ["d", "not-runnable"], ["e", "not-runnable"],
    ]);
  });

  it("Codex P1: a pending refund behind an exchange is ready only once the exchange is done — the production predicate, not the state alone", async () => {
    state.existingOps["sub-1001"] = [
      // Behind an exchange still pending: runs only if the exchange succeeds first.
      op({ id: "x1", scopeKey: "exchange:1", kind: "exchange_order", state: "pending" }),
      op({ id: "r1", scopeKey: "money:1", state: "pending", after: "x1" }),
      // Behind an exchange that is unresolved: this run cannot finish it.
      op({ id: "x2", scopeKey: "exchange:2", kind: "exchange_order", state: "unresolved" }),
      op({ id: "r2", scopeKey: "money:2", state: "pending", after: "x2" }),
      // Behind a done exchange: ready now.
      op({ id: "x3", scopeKey: "exchange:3", kind: "exchange_order", state: "done" }),
      op({ id: "r3", scopeKey: "money:3", state: "rejected", after: "x3" }),
    ];

    const body = await (await dryCall()).json();

    expect(body.orders[0].existing[0].ops.map((o: any) => [o.id, o.readiness])).toEqual([
      ["x1", "ready"], ["r1", "after-predecessor"],
      ["x2", "not-runnable"], ["r2", "dependency-blocked"],
      ["x3", "not-runnable"], ["r3", "ready"],
    ]);
    const exec = body.forecast.admissions[0].existingExecution;
    expect([exec.ready, exec.afterPredecessor, exec.dependencyBlocked].map((l: any[]) => l.map((o) => o.id))).toEqual([
      ["x1", "r3"], ["r1"], ["r2"],
    ]);
  });

  it("Codex P1: a blocking hold or a manual holder refuses every claimable operation this run; readiness and the op's own state are kept apart", async () => {
    state.existingOps["sub-1001"] = [op({ id: "a", scopeKey: "money:a", state: "pending" }), op({ id: "d", scopeKey: "money:d", state: "done" })];
    state.eligibility["sub-1001"] = { blockingHolds: [{ id: "hold-1", cause: "operator", resolution: "manual" }], holder: null, legacyShape: false };

    let body = await (await dryCall()).json();
    expect(body.orders[0].existing[0].ops.map((o: any) => [o.id, o.state, o.readiness, o.execution, o.refusal])).toEqual([
      ["a", "pending", "ready", "refused", { kind: "blocking-hold", holdIds: ["hold-1"] }],
      ["d", "done", "not-runnable", "not-claimable", null],
    ]);
    expect(body.forecast.admissions[0].existingExecution.ready).toEqual([]);
    expect(body.forecast.admissions[0].existingExecution.refused.map((o: any) => o.id)).toEqual(["a"]);

    state.eligibility["sub-1001"] = { blockingHolds: [], holder: "manual", legacyShape: false };
    body = await (await dryCall()).json();
    expect(body.orders[0].existing[0].ops[0]).toMatchObject({ id: "a", execution: "refused", refusal: { kind: "taken-by-hand" } });
  });

  it("Codex P1: a legacy-shape operation is refused and the hold it opens refuses every later claim; earlier ones still run", async () => {
    const legacy = { blockingHolds: [], holder: null, legacyShape: true };
    state.existingOps["sub-1001"] = [
      op({ id: "a", scopeKey: "money:a", state: "pending" }),
      op({ id: "x", scopeKey: "money:x", state: "pending", eligibility: legacy }),
      op({ id: "b", scopeKey: "money:b", state: "pending" }),
      op({ id: "c", scopeKey: "money:c", state: "pending", after: "a" }),
      op({ id: "e", scopeKey: "money:e", state: "pending", after: "x" }),
    ];

    const body = await (await dryCall()).json();

    expect(body.orders[0].existing[0].ops.map((o: any) => [o.id, o.readiness, o.execution, o.refusal])).toEqual([
      ["a", "ready", "runs-now", null],
      ["x", "ready", "refused", { kind: "legacy-shape" }],
      ["b", "ready", "refused", { kind: "legacy-plan-hold", openedBy: "x" }],
      ["c", "after-predecessor", "refused", { kind: "legacy-plan-hold", openedBy: "x" }],
      ["e", "after-predecessor", "waits-on-predecessor", null],
    ]);
    const exec = body.forecast.admissions[0].existingExecution;
    expect([exec.ready, exec.afterPredecessor, exec.dependencyBlocked, exec.refused].map((l: any[]) => l.map((o) => o.id))).toEqual([
      ["a"], [], ["e"], ["x", "b", "c"],
    ]);
  });

  it("a row two accepted submissions claim is an order error, as in the armed run — never a silent pick", async () => {
    state.ownerThrowsOn = 10011;
    vi.spyOn(console, "error").mockImplementation(() => {});

    const body = await (await dryCall()).json();

    expect(body.orders[0]).toMatchObject({ order: "#1001", error: { source: "preview:order", class: "Error" }, submissions: [] });
  });
});

describe("auto-approve cron — the capped forecast is the baseline armed traversal; rows past it are not reached, never predicted (review F5, Rev 5)", () => {
  const dryCall = async () => call({ authorization: "Bearer s3cret" }, "?dry=1");

  it("cap 1: the first order is admitted with its runnable rejected refund shown; the others are listed as not reached, with no outcome", async () => {
    threeEligibleOrders();
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "1");
    state.existingOps["sub-1001"] = [
      { id: "op-r", submissionId: "sub-1001", kind: "process_refund", scopeKey: "money:sub-1001:10011", members: [10011], after: null,
        amountCents: 4500, currency: "EUR", state: "rejected", dispatchedAt: null, effectRef: null, request: { kind: "process_refund" },
        attempt: 1, leaseGen: 1, owner: null, leaseUntil: null, evidence: null, error: null },
    ];

    const body = await (await dryCall()).json();

    expect(body.forecast.admissions.map((a: any) => [a.order, a.requested, a.countsLines, a.existingExecution.ready.map((o: any) => o.id)])).toEqual([
      ["#1001", [10011], 1, ["op-r"]],
    ]);
    expect(body.forecast.notReached).toEqual([
      { order: "#1002", orderId: "1002", rows: [10022] },
      { order: "#1003", orderId: "1003", rows: [10033] },
    ]);
    expect(body.forecast).not.toHaveProperty("contingent");
    expect(body.forecast.basis.traversal).toMatch(/not reached and not predicted/);
    expect(body.forecast.basis.notSimulated).toEqual([expect.stringMatching(/newly planned operations are not simulated against a legacy-plan hold/)]);
  });

  it("a multi-line credit submission crossing the cap: the card covers exactly the rows that fit; the third row is not reached", async () => {
    state.orders = [order("1001", ["v1", "v2", "v3"])];
    state.skus = { v1: "SKU1", v2: "SKU2", v3: "SKU3" };
    state.shopifyStatuses = { "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN", "gid://shopify/Return/v3": "OPEN" };
    state.returns = [amphoraReturn("1001", ["SKU1", "SKU2", "SKU3"])];
    state.prepareKind = "gift_card";
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "2");

    const body = await (await dryCall()).json();

    expect(body.forecast.admissions).toHaveLength(1);
    expect(body.forecast.admissions[0].submission.newOps.map((o: any) => [o.kind, o.members, o.amountCents])).toEqual([
      ["gift_card", [10011, 10012], 9000],
    ]);
    expect(body.forecast.notReached).toEqual([{ order: "#1001", orderId: "1001", rows: [10013] }]);
    expect(body.forecast.capped).toBe(true);
    // The uncapped plan still shows the whole basket.
    expect(body.orders[0].submissions[0].newOps[0]).toMatchObject({ members: [10011, 10012, 10013], amountCents: 13500 });
  });

  it("an exchange sibling admission expanded to is reached; only the row the run never asked for is not reached", async () => {
    // #1000 (one line) then #1001 (three lines); cap 2. #1001 is entered with capacity 1.
    state.orders = [order("1000", ["v1"]), order("1001", ["v1", "v2", "v3"])];
    state.skus = { v1: "SKU1", v2: "SKU2", v3: "SKU3" };
    state.shopifyStatuses = { "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN", "gid://shopify/Return/v3": "OPEN" };
    state.returns = [amphoraReturn("1000", ["SKU1"]), amphoraReturn("1001", ["SKU1", "SKU2", "SKU3"])];
    // Asking #1001 for row 10011 expands to its exchange sibling 10013.
    state.prepared["sub-1001"] = {
      kind: "plan", submissionId: "sub-1001", seenSeq: 0, requested: [10011], expanded: [10011, 10013], basket: [10011, 10012, 10013],
      existing: [], stockSimulated: false, reverseFulfillment: [], gaps: [], reads: [], acceptedDemand: [],
      ops: [{ id: "op-x", kind: "exchange_order", scope_key: "exchange:sub-1001", members: [10011, 10013], after: null, amount_cents: 0, currency: "EUR",
        request: { kind: "exchange_order", variables: { options: {} }, check: {} } }],
    };
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "2");

    const body = await (await dryCall()).json();

    expect(body.forecast.admissions.map((a: any) => [a.order, a.requested, a.submission.expanded, a.countsLines])).toEqual([
      ["#1000", [10001], [10001], 1],
      ["#1001", [10011], [10011, 10013], 2],
    ]);
    expect(body.forecast.notReached).toEqual([{ order: "#1001", orderId: "1001", rows: [10012] }]);
  });

  it("a held admission counts nothing, so the next order is reached, as in the armed run", async () => {
    threeEligibleOrders();
    state.prepared["sub-1001"] = { kind: "held", reason: "taken-by-hand", submissionId: "sub-1001", requested: [10011], expanded: null, basket: [10011], gaps: [], reads: [], acceptedDemand: [], stockSimulated: false, holdId: null };
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "1");

    const body = await (await dryCall()).json();

    expect(body.forecast.admissions.map((a: any) => [a.order, a.countsLines])).toEqual([
      ["#1001", 0],
      ["#1002", 1],
    ]);
    expect(body.forecast.notReached).toEqual([{ order: "#1003", orderId: "1003", rows: [10033] }]);
  });
});

describe("auto-approve cron — planned and existing operations share a correlation key (review F10)", () => {
  const dryCall = async () => call({ authorization: "Bearer s3cret" }, "?dry=1");

  it("a planned operation and the one a run would persist for it carry the same key; ids are never invented", async () => {
    state.existingOps["sub-1001"] = [
      { id: "6b1f-persisted", submissionId: "sub-1001", kind: "process_refund", scopeKey: "money:sub-1001:10011", members: [10011], after: null,
        amountCents: 4500, currency: "EUR", state: "done", dispatchedAt: null, effectRef: null, request: { kind: "process_refund" },
        attempt: 1, leaseGen: 1, owner: null, leaseUntil: null, evidence: null, error: null },
    ];

    const body = await (await dryCall()).json();

    const planned = body.orders[0].submissions[0].newOps[0];
    const existing = body.orders[0].existing[0].ops[0];
    expect(planned.correlationKey).toBe("sub-1001|process_refund|10011|4500|EUR");
    expect(existing.correlationKey).toBe(planned.correlationKey);
    expect(planned).not.toHaveProperty("id");
  });

  it("rows no accepted submission owns are held legacy-unapproved and plan no operation (D4 = A)", async () => {
    state.unowned = true;
    const body = await (await dryCall()).json();
    expect(body.orders[0].submissions[0]).toMatchObject({
      source: "prospective-legacy", submissionId: null, outcome: "held", heldReason: "legacy-unapproved", newOps: [],
    });
    expect(body.forecast).toMatchObject({ lines: 0, notReached: [] });
    expect(body.totals.held).toEqual({ "legacy-unapproved": 1 });
  });
});

describe("auto-approve cron — D4 = A: a legacy row with no approved terms is held before the cap (plan rev 4.1 #2)", () => {
  const legacyKeys = () => queued.filter((a) => a.dedupeKey.startsWith("legacy-unapproved:"));

  it("armed: held, never settled, one durable alert keyed by its Shopify return — no alertOps, never 'still owed'", async () => {
    state.unapproved = [10011];

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(body.held).toEqual([{ order: "#1001", reason: "held:legacy-unapproved" }]);
    expect(body.settled).toBe(0);
    expect(settleCalls).toEqual([]);
    expect(alerts).toEqual([]);
    expect(legacyKeys().map((a) => a.dedupeKey)).toEqual(["legacy-unapproved:gid://shopify/Return/v1"]);
    const [alert] = legacyKeys();
    expect(alert.body).toContain("Rows: 10011");
    expect(alert.body).toContain("no approved terms or evidence");
    expect(alert.body).not.toContain("still owed");
  });

  it("the alert's key is stable: a second armed run queues the same key, so the outbox delivers it once", async () => {
    state.unapproved = [10011];
    await call({ authorization: "Bearer s3cret" });
    await call({ authorization: "Bearer s3cret" });
    expect(legacyKeys().map((a) => a.dedupeKey)).toEqual([
      "legacy-unapproved:gid://shopify/Return/v1",
      "legacy-unapproved:gid://shopify/Return/v1",
    ]);
  });

  it("one alert per Shopify return, naming that return's rows", async () => {
    state.orders = [order("1001", ["v1", "v2"])];
    state.returns = [amphoraReturn("1001", ["SKU1", "SKU2"])];
    state.shopifyStatuses = { "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN" };
    state.skus = { v1: "SKU1", v2: "SKU2" };
    state.unapproved = [10011, 10012];

    await call({ authorization: "Bearer s3cret" });

    expect(legacyKeys().map((a) => [a.dedupeKey, a.body.includes("Rows: 10011") ? 10011 : 10012])).toEqual([
      ["legacy-unapproved:gid://shopify/Return/v1", 10011],
      ["legacy-unapproved:gid://shopify/Return/v2", 10012],
    ]);
  });

  it("a held first row cannot eat an accepted row's place under the cap", async () => {
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "1");
    state.orders = [order("1001", ["v1"]), order("1002", ["v2"])];
    state.returns = [amphoraReturn("1001", ["SKU1"]), amphoraReturn("1002", ["SKU2"])];
    state.shopifyStatuses = { "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN" };
    state.skus = { v1: "SKU1", v2: "SKU2" };
    state.unapproved = [10011];

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settled).toEqual(["v2"]);
    expect(body.settled).toBe(1);
    expect(body.held).toContainEqual({ order: "#1001", reason: "held:legacy-unapproved" });
  });

  it("within one order too: the held row is classified first and the owned sibling takes the one place", async () => {
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "1");
    state.orders = [order("1001", ["v1", "v2"])];
    state.returns = [amphoraReturn("1001", ["SKU1", "SKU2"])];
    state.shopifyStatuses = { "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN" };
    state.skus = { v1: "SKU1", v2: "SKU2" };
    state.unapproved = [10011];

    const body = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(settleCalls).toEqual([["sub-1001", [10012]]]);
    expect(body).toMatchObject({ settled: 1, capped: false });
  });

  it("dry and armed classify alike: the same lookups and holds; dry raises nothing and logs WOULD hold", async () => {
    state.orders = [order("1001", ["v1", "v2"])];
    state.returns = [amphoraReturn("1001", ["SKU1", "SKU2"])];
    state.shopifyStatuses = { "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN" };
    state.skus = { v1: "SKU1", v2: "SKU2" };
    state.unapproved = [10011];

    const armed = await (await call({ authorization: "Bearer s3cret" })).json();
    const armedLookups = [...lookups];
    lookups.length = 0;
    queued.length = 0;
    alerts.length = 0;
    vi.stubEnv("AUTO_APPROVE_ENABLED", "false");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dry = await (await call({ authorization: "Bearer s3cret" })).json();

    expect(lookups).toEqual(armedLookups);
    expect(dry.held).toEqual(armed.held);
    expect(dry.settled).toBe(armed.settled);
    expect(queued).toEqual([]);
    expect(alerts).toEqual([]);
    expect(log).toHaveBeenCalledWith("[auto-approve] WOULD hold #1001 / row 10011 (legacy-unapproved)");
    expect(log).toHaveBeenCalledWith("[auto-approve] WOULD settle #1001 / row 10012 (submission sub-1001)");
  });

  it("REVERT-TO-PROVE (rev 4.5 F1): cap 1, the first order settles and fills the cap; the second, legacy-unapproved, is still classified and alerted in the SAME run — armed, unarmed and the preview alike", async () => {
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "1");
    state.orders = [order("1001", ["v1"]), order("1002", ["v2"])];
    state.returns = [amphoraReturn("1001", ["SKU1"]), amphoraReturn("1002", ["SKU2"])];
    state.shopifyStatuses = { "gid://shopify/Return/v1": "OPEN", "gid://shopify/Return/v2": "OPEN" };
    state.skus = { v1: "SKU1", v2: "SKU2" };
    state.unapproved = [10022];

    // Armed: order 1 is settled and fills the cap; order 2's hold is known and
    // its durable alert queued in this run.
    const armed = await (await call({ authorization: "Bearer s3cret" })).json();
    expect(settled).toEqual(["v1"]);
    expect(armed).toMatchObject({ settled: 1 });
    expect(armed.held).toContainEqual({ order: "#1002", reason: "held:legacy-unapproved" });
    expect(legacyKeys().map((a) => a.dedupeKey)).toEqual(["legacy-unapproved:gid://shopify/Return/v2"]);
    const armedLookups = [...lookups];
    expect(armedLookups).toEqual([10011, 10022]);

    // Unarmed: the same lookups and holds, a WOULD hold for order 2, nothing queued.
    lookups.length = 0;
    queued.length = 0;
    vi.stubEnv("AUTO_APPROVE_ENABLED", "false");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const unarmed = await (await call({ authorization: "Bearer s3cret" })).json();
    expect(lookups).toEqual(armedLookups);
    expect(unarmed.held).toEqual(armed.held);
    expect(unarmed.settled).toBe(1);
    expect(queued).toEqual([]);
    expect(log).toHaveBeenCalledWith("[auto-approve] WOULD hold #1002 / row 10022 (legacy-unapproved)");

    // The preview: the same classifier, the same lookups and the same hold.
    lookups.length = 0;
    const preview = await (await call({ authorization: "Bearer s3cret" }, "?dry=1")).json();
    expect(lookups).toEqual(armedLookups);
    expect(preview.forecast.admissions.map((a: any) => [a.order, a.submission.outcome, a.submission.heldReason])).toEqual([
      ["#1001", "plan", null],
      ["#1002", "held", "legacy-unapproved"],
    ]);
  });
});
