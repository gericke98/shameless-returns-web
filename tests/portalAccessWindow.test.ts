import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { SUBMISSION_STATES } from "@/lib/submissionStates";

// Plan 2026-12-16 R2-10 (M10, #60): after the 15-day window closes, a customer
// who STARTED a return keeps portal access (lib/server/handlers/lookup.ts
// windowRefusal → db/repository.ts hasPortalReturn). Which submissions count
// is the state matrix's PORTAL question: a discarded proposal (superseded,
// abandoned) was never a return and opens nothing. Real SQL, real migrations.

vi.mock("server-only", () => ({}));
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
const submission = (order: string, state: string) =>
  q(`INSERT INTO return_submissions (email_locale, email_locale_basis, order_id, state, tender, return_method, return_leg_cents,
       outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents,
       waived_cents, owed_cents, residual_cents, processing_at, accepted_at, payment_provenance, failed_at, failed_reason)
     VALUES ('es', 'request', $1, $2, 'refund', 'CORREOS', 0,0,0,0,0,0,0,0,0,0,
             CASE WHEN $2 IN ('processing', 'accepted', 'failed') THEN now() END,
             CASE WHEN $2 IN ('accepted', 'reconciled') THEN now() END,
             CASE WHEN $2 IN ('processing', 'accepted', 'failed') THEN 'free' END,
             CASE WHEN $2 = 'failed' THEN now() END, CASE WHEN $2 = 'failed' THEN 'shopify-request-open' END)`, [order, state]);

beforeAll(() => env.ready);
beforeEach(() => env.reset());

describe("R2-10 — who keeps portal access past the window", () => {
  const hasPortalReturn = async (order: string) => (await import("@/db/repository")).hasPortalReturn(order);

  it("no submission at all: no access", async () => {
    expect(await hasPortalReturn("100")).toBe(false);
  });

  it("only discarded proposals (superseded, abandoned): no access", async () => {
    await submission("100", "superseded");
    await submission("100", "abandoned");
    expect(await hasPortalReturn("100")).toBe(false);
  });

  it.each(SUBMISSION_STATES.filter((s) => s !== "superseded" && s !== "abandoned"))("a %s submission keeps access", async (state) => {
    await submission("100", state);
    expect(await hasPortalReturn("100")).toBe(true);
  });

  it("access is per order: another order's return opens nothing", async () => {
    await submission("200", "accepted");
    expect(await hasPortalReturn("100")).toBe(false);
  });
});
