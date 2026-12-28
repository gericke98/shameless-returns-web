import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureShopify } from "./support/serviceEnv";
import { settlementDatabase } from "./support/settlementDb";

// F4-1 T7: the lifecycle's steps against the REAL 0017 SQL on PGlite, the real
// effect engine and the real provider adapters (provider HTTP mocked): the
// frozen lane plan through the adapter (C2), the reminder's claim guard (C8),
// OUR refusal stopping the lifecycle (N2), the SELF wait state (§4), and the
// shared configuration reader (§3).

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
const amphora = vi.hoisted(() => ({ post: vi.fn(), approve: vi.fn(), byName: vi.fn(), byIds: vi.fn() }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  postAmphoraReturnBody: amphora.post,
  approveAmphoraReturn: amphora.approve,
  getAmphoraReturnsByOrderName: amphora.byName,
  getAmphoraReturnsByIds: amphora.byIds,
}));
const http = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, isAxiosError: actual.isAxiosError, post: http.post } };
});

import { systemTarget } from "@/lib/server/identity";
import { plannedEffects, resultStops, DOMESTIC_APPROVAL_KEY, type LaneMethod } from "@/lib/lifecycle/lanes";
import { labelStored, runPlanned, selfNudge, selfWaitState } from "@/lib/lifecycle/steps";
import { lifecycleCandidates } from "@/lib/lifecycle/recovery";
import { effectConfigured } from "@/lib/lifecycle/providers/config";
import { insertShipment } from "./support/parcelShipment";

const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "33333333-3333-4333-8333-333333333333";
const ATTEMPT = "55555555-5555-4555-8555-555555555555";
const input = { submissionId: SUB, orderId: "100", generation: 1 };
const job = systemTarget("100", "return-lifecycle");
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

/** Order 100, its processing submission and shipment, and the lane's plan exactly as intent freezes it. */
async function seed(method: LaneMethod, processingAgo = "1 hour") {
  await q(`INSERT INTO orders (id, order_number, subtotal, email, shipping_name, shipping_address1, shipping_zip,
             shipping_city, shipping_province, shipping_country, shipping_phone, locale)
           VALUES ('100', '#100', 0, 'ana@example.com', 'Ana Ruiz Garcia', 'Calle Mayor 12', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'es')`);
  await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, accepted_at, lifecycle_generation)
           VALUES ('es', 'request', $1, '100', 'accepted', 'credit', $2, 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, now() - $3::interval, now(), 1)`,
    [SUB, method, processingAgo]);
  await insertShipment(q, { id: SHIP, submissionId: SUB, orderId: "100", method });
  const plan = plannedEffects(method, { domesticPreregister: true });
  for (const [i, e] of plan.entries()) {
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, seq) VALUES ($1, $2, $3, $4)`, [SHIP, e.kind, e.commandKey, i + 1]);
  }
  return plan;
}

/** Mark an effect confirmed (with applied domain writes) as a dispatch would have. */
const confirm = (kind: string, commandKey = "", externalId = "X") =>
  q(`UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), generation = 1, request = '{}'::jsonb,
       dispatched_at = now(), outcome_at = now(), applied_at = now(), external_id = $3
     WHERE shipment_id = $4 AND kind = $1 AND command_key = $2`, [kind, commandKey, externalId, SHIP]);
const effectOf = async (kind: string, commandKey = "") =>
  (await q(`SELECT * FROM shipment_effects WHERE kind = $1 AND command_key = $2`, [kind, commandKey]))[0];

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  vi.clearAllMocks();
});

describe("C2: the domestic approval through the frozen lane plan", () => {
  it("the plan's amphora_approve key is accepted by the adapter and the approval is sent once", async () => {
    const plan = await seed("CORREOS");
    const approve = plan.find((e) => e.kind === "amphora_approve")!;
    expect(approve.commandKey).toBe(DOMESTIC_APPROVAL_KEY);
    for (const kind of ["shopify_return", "correos_label", "amphora_create"]) await confirm(kind);
    await confirm("notify", "label");
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 3', locator = 'PQ1', carrier = 'CORREOS'`);
    amphora.approve.mockResolvedValueOnce({ id: "RET 3", internal_status: "APROVED", carrier: "CORREOS", carrier_number: "PQ1" });

    expect(await runPlanned(job, input, SHIP, approve)).toMatchObject({ status: "confirmed", externalId: "RET 3" });
    expect(amphora.approve).toHaveBeenCalledTimes(1);
    expect(amphora.approve.mock.calls[0][1]).toMatchObject({ carrier: "CORREOS", carrier_number: "PQ1" });
    expect((await effectOf("amphora_approve", DOMESTIC_APPROVAL_KEY)).state).toBe("confirmed");
  });
});

describe("N2: OUR refusal stops the lifecycle — two label rows never reach the Amphora approval", () => {
  it("notify:label with two labels is refused, stops, and recovery does not restart it", async () => {
    const plan = await seed("CORREOS");
    await confirm("shopify_return");
    await confirm("correos_label", "", "PQ1");
    await q(`UPDATE parcel_registrations SET locator = 'PQ1', carrier = 'CORREOS'`);
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, registration_id, created_at)
             VALUES ('100', 'PQ1', 'JVBERi0x', $1, (SELECT registration_id FROM return_shipments WHERE id = $1), now()),
                    ('100', 'PQ2', 'JVBERi0y', $1, (SELECT registration_id FROM return_shipments WHERE id = $1), now())`, [SHIP]);
    expect(await labelStored(job, input, SHIP)).toBe(true);

    const notify = plan.find((e) => e.kind === "notify")!;
    const result = await runPlanned(job, input, SHIP, notify);
    expect(result).toMatchObject({ status: "rejected", state: "refused", reason: expect.stringMatching(/2 labels/) });
    // The run's rule: OUR refusal stops, even for a notify.
    expect(resultStops("notify", true, result)).toBe(true);
    // …and recovery's rule, in SQL, agrees: nothing restarts it towards the approval.
    expect(await lifecycleCandidates(50)).toEqual([]);
    expect(http.post).not.toHaveBeenCalled();
    expect(amphora.post).not.toHaveBeenCalled();
    expect(amphora.approve).not.toHaveBeenCalled();
    expect((await effectOf("amphora_approve", DOMESTIC_APPROVAL_KEY)).state).toBe("undispatched");
  });

  it("whereas the PROVIDER refusing the email (Postmark 422) does not stop it (B11, rev 1 defect 1)", async () => {
    const plan = await seed("CORREOS");
    await confirm("shopify_return");
    await confirm("correos_label", "", "PQ1");
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, shipment_id, registration_id, created_at) VALUES ('100', 'PQ1', 'JVBERi0x', $1, (SELECT registration_id FROM return_shipments WHERE id = $1), now())`, [SHIP]);
    http.post.mockResolvedValueOnce({ status: 422, data: { ErrorCode: 300, Message: "Invalid 'To'" } });
    const result = await runPlanned(job, input, SHIP, plan.find((e) => e.kind === "notify")!);
    expect(result).toMatchObject({ status: "rejected", state: "rejected" });
    expect(resultStops("notify", true, result)).toBe(false);
    expect((await lifecycleCandidates(50)).map((c) => c.submissionId)).toEqual([SUB]);
  });
});

describe("C8: the SELF reminder is claim-guarded on the shipment lock", () => {
  const sent = { status: 200, data: { ErrorCode: 0, MessageID: "m-1" } };

  it("an attempt committed before the claim withholds the reminder: refused 'withheld', no email, no alert", async () => {
    await seed("SELF");
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url) VALUES ($1, $2, 'NX9', 'NACEX', 'https://nacex/NX9')`, [ATTEMPT, SHIP]);
    http.post.mockResolvedValue(sent);
    await selfNudge(job, input, SHIP, "reminder");
    expect(http.post).not.toHaveBeenCalled();
    expect(await effectOf("notify", "reminder")).toMatchObject({ state: "refused", claim_token: null, last_error: expect.stringMatching(/^withheld: /) });
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([]);
  });

  it("with no attempt the reminder is claimed and sent once", async () => {
    await seed("SELF");
    http.post.mockResolvedValue(sent);
    await selfNudge(job, input, SHIP, "reminder");
    await selfNudge(job, input, SHIP, "reminder");
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(await effectOf("notify", "reminder")).toMatchObject({ state: "confirmed", external_id: "m-1" });
  });

  it("a reminder never stops the lifecycle, whatever happened to it", async () => {
    for (const state of ["unknown", "refused", "rejected"] as const) {
      expect(resultStops("notify", false, state === "unknown" ? { status: "unknown", effectId: "e" } : { status: "rejected", reason: "x", state })).toBe(false);
    }
    expect(resultStops("notify", false, { status: "withheld", reason: "x" })).toBe(false);
  });
});

describe("selfWaitState (T7 §4)", () => {
  it("deadlines are absolute from processing_at, the clock is the database's, and a verified attempt is reported", async () => {
    await seed("SELF", "4 days");
    const [{ processing_at }] = await q(`SELECT processing_at FROM return_submissions`);
    const w = await selfWaitState(job, input, SHIP);
    expect(w.verifiedAttemptId).toBeNull();
    expect(w.reminderAt).toBe(new Date(processing_at).getTime() + 3 * 86_400_000);
    expect(w.alertAt).toBe(new Date(processing_at).getTime() + 10 * 86_400_000);
    expect(w.now).toBeGreaterThan(w.reminderAt); // past: the body never sleeps on it
    expect(w.now).toBeLessThan(w.alertAt);

    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url) VALUES ($1, $2, 'NX9', 'NACEX', 'https://nacex/NX9')`, [ATTEMPT, SHIP]);
    expect((await selfWaitState(job, input, SHIP)).verifiedAttemptId).toBeNull(); // submitted is not verified
    await q(`UPDATE tracking_attempts SET state = 'verified', decided_by = 'ops', decided_at = now()`);
    expect((await selfWaitState(job, input, SHIP)).verifiedAttemptId).toBe(ATTEMPT);
  });
});

describe("effectConfigured (T7 §3) reads the same declaration the adapters read", () => {
  it("answers per kind, and the adapter refuses as not-configured exactly when it says false", async () => {
    const saved = process.env.AMPHORA_API_KEY;
    try {
      expect(effectConfigured({ kind: "amphora_create", commandKey: "" })).toBe(true);
      delete process.env.AMPHORA_API_KEY;
      expect(effectConfigured({ kind: "amphora_create", commandKey: "" })).toBe(false);
      expect(effectConfigured({ kind: "amphora_approve", commandKey: "domestic" })).toBe(false);
      expect(effectConfigured({ kind: "notify", commandKey: "label" })).toBe(true);
      const plan = await seed("AMPHORA");
      await confirm("shopify_return");
      await expect(runPlanned(job, input, SHIP, plan[1])).rejects.toThrow(/not-configured:amphora/);
      expect((await effectOf("amphora_create")).state).toBe("undispatched");
    } finally {
      process.env.AMPHORA_API_KEY = saved;
    }
  });
});

describe("Codex #3: a notify template's configuration is declared once, for prepare and readiness alike", () => {
  it("Postmark set, app URL missing: the portal-link templates are not configured, the others are, and prepare refuses the same way", async () => {
    const saved = process.env.NEXT_PUBLIC_APP_URL;
    try {
      delete process.env.NEXT_PUBLIC_APP_URL;
      expect(effectConfigured({ kind: "notify", commandKey: "label" })).toBe(true);
      expect(effectConfigured({ kind: "notify", commandKey: "collection" })).toBe(true);
      expect(effectConfigured({ kind: "notify", commandKey: "instructions" })).toBe(false);
      expect(effectConfigured({ kind: "notify", commandKey: "reminder" })).toBe(false);
      const plan = await seed("SELF");
      const instructions = plan.find((e) => e.kind === "notify")!;
      for (const e of plan.slice(0, plan.indexOf(instructions))) await confirm(e.kind, e.commandKey);
      await expect(runPlanned(job, input, SHIP, instructions)).rejects.toThrow(/not-configured:app/);
      expect(await effectOf("notify", instructions.commandKey)).toMatchObject({ state: "undispatched", last_error: "not-configured:app" });
    } finally {
      process.env.NEXT_PUBLIC_APP_URL = saved;
    }
  });
});
