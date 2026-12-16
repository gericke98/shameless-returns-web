import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureShopify } from "./support/serviceEnv";
import { settlementDatabase } from "./support/settlementDb";

// The workflow body itself (workflows/returnLifecycle.ts) — its orchestration,
// its real steps, the real engine and the real 0017 SQL on PGlite — with only
// Workflow's runtime primitives faked: `createHook` (the start Hook) never
// fires and `sleep` returns at once, so every deadline has passed. The "use
// step" directives are inert outside the compiler, so each step runs inline.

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
vi.mock("workflow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("workflow")>()),
  createHook: () => new Promise(() => undefined),
  sleep: async () => undefined,
}));
const amphora = vi.hoisted(() => ({ approve: vi.fn(), byIds: vi.fn() }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  approveAmphoraReturn: amphora.approve,
  getAmphoraReturnsByIds: amphora.byIds,
}));
const http = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, isAxiosError: actual.isAxiosError, post: http.post } };
});

import { plannedEffects } from "@/lib/lifecycle/lanes";
import { lifecycleCandidates } from "@/lib/lifecycle/recovery";
import { returnLifecycle } from "@/workflows/returnLifecycle";
import { insertShipment } from "./support/parcelShipment";

const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "33333333-3333-4333-8333-333333333333";
const ATTEMPT = "55555555-5555-4555-8555-555555555555";
const input = { submissionId: SUB, orderId: "100", generation: 1 };
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

/** A SELF submission past its grace, every planned effect confirmed, Amphora's ticket on file. */
async function seedSelf() {
  await q(`INSERT INTO orders (id, order_number, subtotal, email, shipping_name, shipping_address1, shipping_zip,
             shipping_city, shipping_province, shipping_country, shipping_phone, locale)
           VALUES ('100', '#100', 0, 'ana@example.com', 'Ana Ruiz Garcia', 'Calle Mayor 12', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'es')`);
  await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, accepted_at, lifecycle_generation)
           VALUES ('es', 'request', $1, '100', 'accepted', 'credit', 'SELF', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now() - interval '12 days', now(), 1)`, [SUB]);
  await insertShipment(q, { id: SHIP, submissionId: SUB, orderId: "100", method: "SELF", amphoraReturnId: "RET 9" });
  for (const [i, e] of plannedEffects("SELF", { domesticPreregister: true }).entries()) {
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, seq, state, claim_token, generation, request,
               dispatched_at, outcome_at, applied_at, external_id)
             VALUES ($1, $2, $3, $4, 'confirmed', gen_random_uuid(), 1, '{}'::jsonb, now(), now(), now(), 'X')`,
      [SHIP, e.kind, e.commandKey, i + 1]);
  }
}

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  vi.clearAllMocks();
});

describe("Codex #2: an operator's confirmation is applied by effect identity, not by plan position", () => {
  it("a resolved-confirmed SELF reminder is applied even though tracking was verified (the reminder branch never runs), and recovery lets the submission go", async () => {
    await seedSelf();
    // The reminder went out, its outcome was lost (unknown), and an operator
    // confirmed it from Postmark — after which the customer's tracking was verified.
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, state, claim_token, generation, request,
               dispatched_at, outcome_at, external_id, resolution, resolution_id, resolved_by, resolved_at)
             VALUES ($1, 'notify', 'reminder', 'resolved', gen_random_uuid(), 1, '{}'::jsonb, now(), now(),
                     'pm-msg-1', 'confirmed', gen_random_uuid(), 'santi', now())`, [SHIP]);
    await q(`INSERT INTO tracking_attempts (id, shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
             VALUES ($1, $2, 'NX9', 'NACEX', 'https://nacex/NX9', 'verified', 'ops', now())`, [ATTEMPT, SHIP]);
    expect(await returnLifecycle(input)).toEqual({ done: true });

    // F4-2 §1: the run never approves — the verified attempt's writer created
    // the approval effect, and the unplanned-effect executor dispatches it.
    expect(amphora.approve).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled(); // the reminder was never sent again
    const reminder = (await q(`SELECT * FROM shipment_effects WHERE kind = 'notify' AND command_key = 'reminder'`))[0];
    expect(reminder).toMatchObject({ state: "resolved", resolution: "confirmed" });
    expect(reminder.applied_at).not.toBeNull();
    // A run that ended `done` is not restarted: no new generation every cycle.
    // (W2: the attempt's wake was never delivered here — no producer ran — so
    // recovery owes only that wake, which finds no run and is recorded.)
    expect((await lifecycleCandidates(10)).map((c) => ({ id: c.submissionId, needsRun: c.needsRun, owed: c.verifiedAttempt }))).toEqual([
      { id: expect.any(String), needsRun: false, owed: ATTEMPT },
    ]);
  });
});
