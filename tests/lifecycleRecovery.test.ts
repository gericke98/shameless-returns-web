import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HookNotFoundError } from "workflow/errors";
import { configureShopify } from "./support/serviceEnv";
import { settlementDatabase } from "./support/settlementDb";

// F4-1 T7 §5: lifecycle recovery against the REAL 0017 SQL on PGlite, with
// Workflow's client API (start / getRun / resumeHook) faked at its boundary.
// One case per clause of the eligibility rule and per run state.

configureShopify();
process.env.USERNAME_CORREOS = "correos-user";
process.env.PASSWORD_CORREOS = "correos-pass";
process.env.CODIGO_ETIQUETADOR_CORREOS = "LBL1";
process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
process.env.POSTMARK_SERVER_TOKEN = "pm-token";
process.env.NEXT_PUBLIC_APP_URL = "https://returns.example";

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
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  cache: (fn: unknown) => fn,
}));
const wf = vi.hoisted(() => ({
  status: new Map<string, string>(),
  start: vi.fn(),
  resumeHook: vi.fn(),
}));
vi.mock("workflow/api", () => ({
  start: wf.start,
  getRun: (id: string) => ({ status: Promise.resolve(wf.status.get(id) ?? "running") }),
  resumeHook: wf.resumeHook,
}));

import { systemTarget } from "@/lib/server/identity";
import { plannedEffects, lifecycleToken, type LaneMethod } from "@/lib/lifecycle/lanes";
import { lifecycleCandidates, recoverLifecycles } from "@/lib/lifecycle/recovery";
import { wakeLifecycle } from "@/lib/lifecycle/run";
import { applyResolutions, runPlanned } from "@/lib/lifecycle/steps";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { insertShipment } from "./support/parcelShipment";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const mint = (orderId: string) => systemTarget(orderId, "lifecycle-recovery");
const recover = (limit?: number) => recoverLifecycles(mint, { deadline: Date.now() + 60_000, limit });

const A = { sub: "11111111-1111-4111-8111-111111111111", ship: "33333333-3333-4333-8333-333333333333", order: "100" };
const B = { sub: "11111111-1111-4111-8111-222222222222", ship: "33333333-3333-4333-8333-444444444444", order: "200" };
const C = { sub: "11111111-1111-4111-8111-333333333333", ship: "33333333-3333-4333-8333-555555555555", order: "300" };
const ATTEMPT = "55555555-5555-4555-8555-555555555555";

type Seed = typeof A;

async function seed(t: Seed, method: LaneMethod, opts: { ago?: string; runId?: string | null } = {}) {
  await q(`INSERT INTO orders (id, order_number, subtotal, email, shipping_name, shipping_address1, shipping_zip,
             shipping_city, shipping_province, shipping_country, shipping_phone, locale)
           VALUES ($1, $2, 0, 'ana@example.com', 'Ana Ruiz', 'Calle Mayor 12', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'es')`,
    [t.order, `#${t.order}`]);
  await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, lifecycle_generation, workflow_run_id)
           VALUES ('es', 'request', $1, $2, 'processing', 'credit', $3, 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, now() - $4::interval, 1, $5)`,
    [t.sub, t.order, method, opts.ago ?? "1 hour", opts.runId === undefined ? null : opts.runId]);
  await insertShipment(q, { id: t.ship, submissionId: t.sub, orderId: t.order, method });
  for (const [i, e] of plannedEffects(method, { domesticPreregister: false }).entries()) {
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, seq) VALUES ($1, $2, $3, $4)`, [t.ship, e.kind, e.commandKey, i + 1]);
  }
}

const set = (t: Seed, kind: string, commandKey: string, state: string, extra = "") =>
  q(`UPDATE shipment_effects SET state = '${state}', claim_token = gen_random_uuid(), generation = 1, request = '{}'::jsonb,
       dispatched_at = now() - interval '1 hour', outcome_at = now()${extra}
     WHERE shipment_id = $1 AND kind = $2 AND command_key = $3`, [t.ship, kind, commandKey]);
const confirm = (t: Seed, kind: string, commandKey = "") => set(t, kind, commandKey, "confirmed", ", applied_at = now(), external_id = 'X'");
const ids = async () => (await lifecycleCandidates(50)).map((c) => c.submissionId);
const sub = async (t: Seed) => (await q(`SELECT * FROM return_submissions WHERE id = $1`, [t.sub]))[0];

beforeAll(async () => {
  await env.ready;
});
afterEach(() => {
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  await env.reset();
  vi.clearAllMocks();
  wf.status.clear();
  wf.start.mockImplementation(async (_fn: unknown, [input]: any[]) => ({ runId: `run-${input.submissionId}-g${input.generation}` }));
});

describe("lifecycle recovery: which submissions are unfinished", () => {
  it("a planned effect still undispatched, past the 2-minute grace", async () => {
    await seed(A, "AMPHORA");
    await seed(B, "AMPHORA", { ago: "1 minute" });
    expect(await ids()).toEqual([A.sub]);
  });

  it("every planned effect done (and not SELF) is finished", async () => {
    await seed(A, "AMPHORA");
    for (const [k, c] of [["shopify_return", ""], ["amphora_create", ""], ["notify", "collection"]]) await confirm(A, k, c);
    expect(await ids()).toEqual([]);
  });

  it("stopped (§2): an unknown or refused planned effect, or a provider's refusal of a non-email — never restarted", async () => {
    await seed(A, "AMPHORA");
    await set(A, "shopify_return", "", "unknown");
    expect(await ids()).toEqual([]);
    await env.reset();
    await seed(A, "AMPHORA");
    await confirm(A, "shopify_return");
    await q(`UPDATE shipment_effects SET state = 'refused', outcome_at = now(), last_error = 'no SKUs' WHERE kind = 'amphora_create'`);
    expect(await ids()).toEqual([]);
  });

  it("rev 1 defect 1: a REJECTED email does not stop it — the rest of the plan still runs", async () => {
    await seed(A, "CORREOS");
    await confirm(A, "shopify_return");
    await confirm(A, "correos_label");
    await set(A, "notify", "label", "rejected");
    // Domestic plan without pre-registration ends at notify:label; give it a
    // later effect to prove the rule, not the plan's length.
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, seq) VALUES ($1, 'amphora_create', '', 4)`, [A.ship]);
    expect(await ids()).toEqual([A.sub]);
    expect((await recover()).started).toEqual([{ submission: A.sub, generation: 1 }]);
  });

  it("rev 1 defect 2: label confirmed but not on file → skipped; a label stored later resumes it", async () => {
    await seed(A, "CORREOS");
    await confirm(A, "shopify_return");
    await confirm(A, "correos_label");
    expect(await ids()).toEqual([]);
    expect(wf.start).not.toHaveBeenCalled();
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, registration_id, created_at) VALUES ($1, 'PQ1', 'JVBERi0x', $2, (SELECT registration_id FROM return_shipments WHERE id = $2), now())`, [A.order, A.ship]);
    expect(await ids()).toEqual([A.sub]);
  });

  it("C3: an operator's unapplied confirmation restarts it — even when the label is missing — and is applied once", async () => {
    await seed(A, "CORREOS");
    await confirm(A, "shopify_return");
    await set(A, "correos_label", "", "unknown");
    const [{ id }] = await q(`SELECT id FROM shipment_effects WHERE kind = 'correos_label'`);
    await resolveEffect(systemTarget("resolve-effect"), id, { verb: "confirmed", externalId: "PQ9ES", by: "santi", evidence: "in Correos" }, { write: true });
    expect(await ids()).toEqual([A.sub]);

    const input = { submissionId: A.sub, orderId: A.order, generation: 1 };
    const job = systemTarget(A.order, "return-lifecycle");
    expect(await runPlanned(job, input, A.ship, { kind: "correos_label", commandKey: "" })).toMatchObject({ status: "confirmed", externalId: "PQ9ES" });
    const [first] = await q(`SELECT applied_at FROM shipment_effects WHERE id = $1`, [id]);
    expect(first.applied_at).not.toBeNull();
    expect((await q(`SELECT r.locator, r.carrier FROM parcel_registrations r JOIN return_shipments sh ON sh.registration_id = r.id WHERE sh.id = $1`, [A.ship]))[0]).toEqual({ locator: "PQ9ES", carrier: "CORREOS" });
    await runPlanned(job, input, A.ship, { kind: "correos_label", commandKey: "" });
    expect((await q(`SELECT applied_at FROM shipment_effects WHERE id = $1`, [id]))[0].applied_at).toEqual(first.applied_at);
    // Applied, and now the label really is missing: waiting for a human, not restarted.
    expect(await ids()).toEqual([]);
  });

  it("N3: an unapplied confirmation of a kind with no domain writes (notify) restarts it once, then it is finished", async () => {
    await seed(A, "AMPHORA");
    await confirm(A, "shopify_return");
    await confirm(A, "amphora_create");
    await set(A, "notify", "collection", "unknown");
    const [{ id }] = await q(`SELECT id FROM shipment_effects WHERE kind = 'notify'`);
    await resolveEffect(systemTarget("resolve-effect"), id, { verb: "confirmed", externalId: "msg-1", by: "santi", evidence: "in Postmark" }, { write: true });
    expect(await ids()).toEqual([A.sub]);
    const input = { submissionId: A.sub, orderId: A.order, generation: 1 };
    expect(await runPlanned(systemTarget(A.order, "return-lifecycle"), input, A.ship, { kind: "notify", commandKey: "collection" })).toMatchObject({
      status: "confirmed",
    });
    expect(await ids()).toEqual([]);
  });

  it("gap a: a submission a cancellation holds is not restarted (its effects may not be claimed)", async () => {
    await seed(A, "AMPHORA");
    await q(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now() WHERE id = $1`, [A.sub]);
    expect(await ids()).toEqual([]);
    await q(`UPDATE return_submissions SET holder = NULL, holder_since = NULL WHERE id = $1`, [A.sub]);
    expect(await ids()).toEqual([A.sub]);
  });

  it("SELF: unfinished until an attempt is verified — the approval is the executor's, not the run's (F4-2 §1)", async () => {
    await seed(A, "SELF");
    for (const [k, c] of [["shopify_return", ""], ["amphora_create", ""], ["notify", "instructions"]]) await confirm(A, k, c);
    expect(await ids()).toEqual([A.sub]);
    // A submitted (unverified) attempt does not finish it.
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state)
             VALUES ($1, $2, 'NX9', 'NACEX', 'u', 'submitted')`, [ATTEMPT, A.ship]);
    expect(await ids()).toEqual([A.sub]);
    // Verified, with its approval still undispatched: the run has nothing left
    // (W2: only its wake is owed, until delivered).
    await q(`UPDATE tracking_attempts SET state = 'verified', decided_by = 'ops', decided_at = now() WHERE id = $1`, [ATTEMPT]);
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, 'amphora_approve', $2)`, [A.ship, ATTEMPT]);
    expect(await lifecycleCandidates(50)).toMatchObject([{ submissionId: A.sub, needsRun: false, verifiedAttempt: ATTEMPT }]);
    await q(`UPDATE return_submissions SET self_woken_attempt_id = $2 WHERE id = $1`, [A.sub, ATTEMPT]);
    expect(await ids()).toEqual([]);
  });
});

describe("lifecycle recovery: what it does per run state", () => {
  it("no run recorded → this generation's run is started and recorded", async () => {
    await seed(A, "AMPHORA");
    expect((await recover()).started).toEqual([{ submission: A.sub, generation: 1 }]);
    expect(wf.start.mock.calls[0][2]).toEqual({ experimental_hook: { token: lifecycleToken(A.sub, 1) } });
    expect(await sub(A)).toMatchObject({ lifecycle_generation: 1, workflow_run_id: `run-${A.sub}-g1` });
  });

  it("running → skipped", async () => {
    await seed(A, "AMPHORA", { runId: "r1" });
    wf.status.set("r1", "running");
    expect(await recover()).toMatchObject({ started: [], running: 1 });
    expect(wf.start).not.toHaveBeenCalled();
  });

  it("C6: pending → the SAME generation is started again (the SDK re-publishes a lost first message)", async () => {
    await seed(A, "AMPHORA", { runId: "r1" });
    wf.status.set("r1", "pending");
    wf.start.mockRejectedValueOnce(Object.assign(new (await import("workflow/errors")).HookConflictError(lifecycleToken(A.sub, 1), "r1")));
    expect((await recover()).started).toEqual([{ submission: A.sub, generation: 1 }]);
    expect(wf.start.mock.calls[0][1]).toEqual([{ submissionId: A.sub, orderId: A.order, generation: 1 }]);
    expect(await sub(A)).toMatchObject({ lifecycle_generation: 1, workflow_run_id: "r1" });
  });

  it("ended (failed, completed, cancelled) → generation n+1 by compare-and-set, then started", async () => {
    for (const status of ["failed", "completed", "cancelled"]) {
      await env.reset();
      wf.start.mockClear();
      await seed(A, "AMPHORA", { runId: "r1" });
      wf.status.set("r1", status);
      expect((await recover()).started).toEqual([{ submission: A.sub, generation: 2 }]);
      expect(wf.start.mock.calls[0][2]).toEqual({ experimental_hook: { token: lifecycleToken(A.sub, 2) } });
      expect(await sub(A)).toMatchObject({ lifecycle_generation: 2, workflow_run_id: `run-${A.sub}-g2` });
    }
  });

  it("Codex #3: Postmark set, app URL missing → a SELF instructions email waits for config, no generation advance", async () => {
    await seed(A, "SELF", { runId: "r1" });
    wf.status.set("r1", "failed");
    await confirm(A, "shopify_return");
    await confirm(A, "amphora_create");
    const saved = process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
    try {
      expect(process.env.POSTMARK_SERVER_TOKEN).toBeTruthy();
      expect(await recover()).toMatchObject({
        started: [],
        waitingForConfig: [{ submission: A.sub, kind: "notify", commandKey: "instructions" }],
      });
    } finally {
      process.env.NEXT_PUBLIC_APP_URL = saved;
    }
    expect(wf.start).not.toHaveBeenCalled();
    expect(await sub(A)).toMatchObject({ lifecycle_generation: 1 });
  });

  it("configuration missing for the next effect → skipped (waitingForConfig), no generation churn", async () => {
    await seed(A, "AMPHORA", { runId: "r1" });
    wf.status.set("r1", "failed");
    await confirm(A, "shopify_return");
    const saved = process.env.AMPHORA_API_KEY;
    delete process.env.AMPHORA_API_KEY;
    try {
      expect(await recover()).toMatchObject({ started: [], waitingForConfig: [{ submission: A.sub, kind: "amphora_create" }] });
    } finally {
      process.env.AMPHORA_API_KEY = saved;
    }
    expect(wf.start).not.toHaveBeenCalled();
    expect(await sub(A)).toMatchObject({ lifecycle_generation: 1 });
    expect((await recover()).started).toEqual([{ submission: A.sub, generation: 2 }]);
  });

  it("Codex T9 #3: an unapplied Shopify confirmation is applied although Amphora (next) is not configured", async () => {
    await seed(A, "AMPHORA", { runId: "r1" });
    wf.status.set("r1", "failed");
    await q(`INSERT INTO productsorder (id, line_item, order_id, product_id, title, variant_title, variant_id, price, quantity, changed)
             VALUES (1, 'L1', $1, 'P', 'TEE', 'M', '111', '30', 1, false)`, [A.order]);
    const FLI1 = "gid://shopify/FulfillmentLineItem/1";
    await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, fulfillment_line_item_id,
               quantity, action, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
             VALUES ($1, 'processing', 1, 'L1', $2, 1, 'DEVOLUCIÓN', 0, 0, 0, 0, 0)`, [A.sub, FLI1]);
    await set(A, "shopify_return", "", "unknown");
    await q(`UPDATE shipment_effects SET request = $2::jsonb WHERE shipment_id = $1 AND kind = 'shopify_return'`, [
      A.ship,
      JSON.stringify({ input: {}, lines: [{ productsorderId: 1, fulfillmentLineItemId: FLI1, quantity: 1, sku: "SKU-111" }], booking: null }),
    ]);
    const [{ id }] = await q(`SELECT id FROM shipment_effects WHERE kind = 'shopify_return'`);
    await resolveEffect(systemTarget("resolve-effect"), id, { verb: "confirmed", externalId: "gid://shopify/Return/9", by: "santi", evidence: "in Shopify" }, { write: true });
    // Shopify is readable: its return, with the agreed line. (The order read for the refund source fails; stored as nulls.)
    vi.stubGlobal("fetch", async (url: string) =>
      String(url).endsWith("/graphql.json")
        ? new Response(JSON.stringify({ data: { node: {
            id: "gid://shopify/Return/9",
            order: { id: `gid://shopify/Order/${A.order}`, transactions: [] },
            returnLineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: "gid://shopify/ReturnLineItem/1", quantity: 1, fulfillmentLineItem: { id: FLI1 } }] },
          } } }), { status: 200 })
        : new Response("", { status: 503 })
    );
    // The started run's first step, as workflows/returnLifecycle.ts runs it.
    wf.start.mockImplementation(async (_fn: unknown, [input]: any[]) => {
      await applyResolutions(systemTarget(input.orderId, "return-lifecycle"), input, A.ship);
      return { runId: `run-${input.submissionId}-g${input.generation}` };
    });
    const saved = process.env.AMPHORA_API_KEY;
    delete process.env.AMPHORA_API_KEY;
    try {
      expect(await recover()).toMatchObject({ started: [{ submission: A.sub, generation: 2 }], waitingForConfig: [] });
    } finally {
      process.env.AMPHORA_API_KEY = saved;
    }
    expect((await q(`SELECT applied_at FROM shipment_effects WHERE id = $1`, [id]))[0].applied_at).not.toBeNull();
    expect(await sub(A)).toMatchObject({ state: "accepted", shopify_return_id: "gid://shopify/Return/9" });
    // Applied: the next scan is about dispatching Amphora again, which waits for its key.
    delete process.env.AMPHORA_API_KEY;
    try {
      expect(await recover()).toMatchObject({ started: [], waitingForConfig: [{ submission: A.sub, kind: "amphora_create" }] });
    } finally {
      process.env.AMPHORA_API_KEY = saved;
    }
  });

  it("gap c: an unapplied confirmation whose OWN provider is not configured waits for config — no restart on any tick", async () => {
    await seed(A, "AMPHORA", { runId: "r1" });
    wf.status.set("r1", "failed");
    await set(A, "shopify_return", "", "unknown");
    const [{ id }] = await q(`SELECT id FROM shipment_effects WHERE kind = 'shopify_return'`);
    await resolveEffect(systemTarget("resolve-effect"), id, { verb: "confirmed", externalId: "gid://shopify/Return/9", by: "santi", evidence: "in Shopify" }, { write: true });
    const saved = process.env.SHOPIFY_ADMIN_TOKEN;
    delete process.env.SHOPIFY_ADMIN_TOKEN;
    try {
      for (let tick = 0; tick < 3; tick++) {
        expect(await recover()).toMatchObject({ started: [], waitingForConfig: [{ submission: A.sub, kind: "shopify_return", commandKey: "" }] });
      }
    } finally {
      process.env.SHOPIFY_ADMIN_TOKEN = saved;
    }
    expect(wf.start).not.toHaveBeenCalled();
    expect(await sub(A)).toMatchObject({ lifecycle_generation: 1 });
    // Configured again: the run is started to apply it.
    expect((await recover()).started).toEqual([{ submission: A.sub, generation: 2 }]);
  });

  it("C4: fair rotation — skipped candidates move to the back; the scan reaches everyone", async () => {
    for (const [t, run] of [[A, "ra"], [B, "rb"], [C, "rc"]] as const) {
      await seed(t, "SELF", { runId: run });
      wf.status.set(run, "running");
    }
    const checked = async () =>
      (await q(`SELECT id FROM return_submissions WHERE lifecycle_checked_at IS NOT NULL ORDER BY id`)).map((r) => r.id);
    expect(await recover(2)).toMatchObject({ running: 2 });
    expect(await checked()).toEqual([A.sub, B.sub]);
    expect((await lifecycleCandidates(2)).map((c) => c.submissionId)).toEqual([C.sub, A.sub]);
    await recover(2);
    expect(await checked()).toEqual([A.sub, B.sub, C.sub]);
  });

  it("R7: a running SELF run is woken for an attempt verified since recovery last looked — once, approval or not", async () => {
    await seed(A, "SELF", { runId: "r1" });
    // Its planned work is done: only the verified attempt makes it a candidate.
    for (const [k, c] of [["shopify_return", ""], ["amphora_create", ""], ["notify", "instructions"]]) await confirm(A, k, c);
    wf.status.set("r1", "running");
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
             VALUES ($1, $2, 'NX9', 'NACEX', 'u', 'verified', 'ops', now())`, [ATTEMPT, A.ship]);
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, 'amphora_approve', $2)`, [A.ship, ATTEMPT]);
    wf.resumeHook.mockResolvedValue({});
    expect((await recover()).woken).toEqual([{ submission: A.sub, attempt: ATTEMPT }]);
    expect(wf.resumeHook).toHaveBeenCalledWith(lifecycleToken(A.sub, 1), { kind: "tracking", attemptId: ATTEMPT });
    // Looked at since the decision: not woken again.
    wf.resumeHook.mockClear();
    expect((await recover()).woken).toEqual([]);
    expect(wf.resumeHook).not.toHaveBeenCalled();
  });

  it("R7: an ENDED SELF run with a verified attempt and nothing else to do is never restarted", async () => {
    await seed(A, "SELF", { runId: "r1" });
    for (const [k, c] of [["shopify_return", ""], ["amphora_create", ""], ["notify", "instructions"]]) await confirm(A, k, c);
    wf.status.set("r1", "completed");
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
             VALUES ($1, $2, 'NX9', 'NACEX', 'u', 'verified', 'ops', now())`, [ATTEMPT, A.ship]);
    // An ended run released its token: the wake finds no run (documented success) and is recorded (W2).
    wf.resumeHook.mockRejectedValue(new HookNotFoundError(lifecycleToken(A.sub, 1)));
    const report = await recover();
    expect(report.started).toEqual([]);
    expect(report.woken).toEqual([]);
    expect(wf.start).not.toHaveBeenCalled();
    expect(await sub(A)).toMatchObject({ lifecycle_generation: 1, self_woken_attempt_id: ATTEMPT });
    expect(await ids()).toEqual([]);
  });

  it("a start that fails is reported and alerted (hourly dedupe)", async () => {
    await seed(A, "AMPHORA");
    wf.start.mockRejectedValue(new Error("world unavailable"));
    expect((await recover()).failedToStart).toEqual([{ submission: A.sub, error: "world unavailable" }]);
    await recover();
    expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((r) => r.dedupe_key)).toEqual([
      expect.stringMatching(/^lifecycle-recovery-failed:/),
    ]);
  });
});

describe("W2: a SELF wake owed is explicit data (self_woken_attempt_id), never a clock watermark", () => {
  const selfDone = async (t: Seed, runId: string | null) => {
    await seed(t, "SELF", { runId });
    for (const [k, c] of [["shopify_return", ""], ["amphora_create", ""], ["notify", "instructions"]]) await confirm(t, k, c);
  };
  const verified = (t: Seed, decidedAt: string | null = null, id = ATTEMPT) =>
    q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
       VALUES ($1, $2, 'NX9', 'NACEX', 'u', 'verified', 'ops', COALESCE($3::timestamptz, now()))`, [id, t.ship, decidedAt]);
  const woken = async (t: Seed) => (await sub(t)).self_woken_attempt_id;

  it("a wake that fails is retried by the next scan, and recorded only once Workflow answered", async () => {
    await selfDone(A, "r1");
    wf.status.set("r1", "running");
    await verified(A);
    wf.resumeHook.mockRejectedValueOnce(new Error("world unreachable"));
    const one = await recover();
    expect(one.failedToStart).toEqual([{ submission: A.sub, error: "world unreachable" }]);
    expect(one.woken).toEqual([]);
    expect(await woken(A)).toBeNull();
    // The scan stamped it checked; the wake is still owed, so the next scan delivers it.
    wf.resumeHook.mockResolvedValue({});
    expect((await recover()).woken).toEqual([{ submission: A.sub, attempt: ATTEMPT }]);
    expect(await woken(A)).toBe(ATTEMPT);
    wf.resumeHook.mockClear();
    expect((await recover()).woken).toEqual([]);
    expect(wf.resumeHook).not.toHaveBeenCalled();
    expect(await ids()).toEqual([]);
  });

  it("an attempt decided while a scan ran (decided_at before the scan's stamp) is woken by the next scan", async () => {
    await selfDone(A, "r1");
    wf.status.set("r1", "running");
    wf.resumeHook.mockResolvedValue({});
    // The scan reads A (a SELF run waiting), then stamps it checked …
    expect(await recover()).toMatchObject({ running: 1, woken: [] });
    const [{ lifecycle_checked_at }] = await q(`SELECT lifecycle_checked_at FROM return_submissions WHERE id = $1`, [A.sub]);
    // … while ops' confirmation, whose transaction began before that stamp
    // (decided_at = its now()), commits after it — and its own wake is lost.
    await verified(A, new Date(new Date(lifecycle_checked_at).getTime() - 1).toISOString());
    expect((await recover()).woken).toEqual([{ submission: A.sub, attempt: ATTEMPT }]);
    expect(wf.resumeHook).toHaveBeenLastCalledWith(lifecycleToken(A.sub, 1), { kind: "tracking", attemptId: ATTEMPT });
    expect(await woken(A)).toBe(ATTEMPT);
  });

  it("a run started but never recorded, then verified: the start path finds it (same generation), and the next scan wakes it", async () => {
    await selfDone(A, null);
    await verified(A);
    // The run is alive; only its recording was lost (the start's request died after start()).
    wf.start.mockRejectedValueOnce(new (await import("workflow/errors")).HookConflictError(lifecycleToken(A.sub, 1), "r-live"));
    expect((await recover()).started).toEqual([{ submission: A.sub, generation: 1 }]);
    expect(await sub(A)).toMatchObject({ lifecycle_generation: 1, workflow_run_id: "r-live", self_woken_attempt_id: null });
    wf.status.set("r-live", "running");
    wf.resumeHook.mockResolvedValue({});
    expect((await recover()).woken).toEqual([{ submission: A.sub, attempt: ATTEMPT }]);
    expect(await woken(A)).toBe(ATTEMPT);
    expect(await ids()).toEqual([]);
  });

  it("a duplicate wake (the producer's, then another) is harmless: recorded once, recovery owes nothing", async () => {
    await selfDone(A, "r1");
    wf.status.set("r1", "running");
    await verified(A);
    wf.resumeHook.mockResolvedValue({});
    const job = systemTarget(A.order, "producer");
    expect(await wakeLifecycle(job, A.sub, ATTEMPT)).toEqual({ woken: true, generation: 1 });
    expect(await wakeLifecycle(job, A.sub, ATTEMPT)).toEqual({ woken: true, generation: 1 });
    expect(await woken(A)).toBe(ATTEMPT);
    wf.resumeHook.mockClear();
    expect((await recover()).woken).toEqual([]);
    expect(wf.resumeHook).not.toHaveBeenCalled();
  });

  it("wakeLifecycle records only after Workflow answered, and only a verified attempt of THIS submission", async () => {
    await selfDone(A, "r1");
    await selfDone(B, "r2");
    await verified(A);
    const job = systemTarget(A.order, "producer");
    wf.resumeHook.mockRejectedValueOnce(new Error("network"));
    await expect(wakeLifecycle(job, A.sub, ATTEMPT)).rejects.toThrow("network");
    expect(await woken(A)).toBeNull();
    // HookNotFoundError: no run holds the token — documented success, so recorded.
    wf.resumeHook.mockRejectedValueOnce(new HookNotFoundError(lifecycleToken(A.sub, 1)));
    expect(await wakeLifecycle(job, A.sub, ATTEMPT)).toEqual({ woken: false, generation: 1 });
    expect(await woken(A)).toBe(ATTEMPT);
    // Another submission's attempt, or one not verified, is never recorded on B.
    wf.resumeHook.mockResolvedValue({});
    expect((await wakeLifecycle(systemTarget(B.order, "producer"), B.sub, ATTEMPT)).woken).toBe(true);
    const PENDING = "66666666-6666-4666-8666-666666666666";
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state) VALUES ($1, $2, 'NX8', 'NACEX', 'u', 'submitted')`, [PENDING, B.ship]);
    await wakeLifecycle(systemTarget(B.order, "producer"), B.sub, PENDING);
    expect(await woken(B)).toBeNull();
  });
});

describe("wakeLifecycle (T7 §4 producer contract)", () => {
  it("resumes the CURRENT generation's start Hook; HookNotFoundError is success (no run alive)", async () => {
    await seed(A, "SELF");
    await q(`UPDATE return_submissions SET lifecycle_generation = 3`);
    wf.resumeHook.mockResolvedValueOnce({});
    expect(await wakeLifecycle(systemTarget(A.order, "x"), A.sub, ATTEMPT)).toEqual({ woken: true, generation: 3 });
    expect(wf.resumeHook).toHaveBeenCalledWith(lifecycleToken(A.sub, 3), { kind: "tracking", attemptId: ATTEMPT });
    wf.resumeHook.mockRejectedValueOnce(new HookNotFoundError(lifecycleToken(A.sub, 3)));
    expect(await wakeLifecycle(systemTarget(A.order, "x"), A.sub, ATTEMPT)).toEqual({ woken: false, generation: 3 });
    wf.resumeHook.mockRejectedValueOnce(new Error("network"));
    await expect(wakeLifecycle(systemTarget(A.order, "x"), A.sub, ATTEMPT)).rejects.toThrow("network");
  });
});
