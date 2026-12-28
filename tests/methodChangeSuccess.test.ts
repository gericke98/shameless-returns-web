import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { settlementDatabase } from "./support/settlementDb";
import { confirmRequest } from "./support/collectionFixture";
import { changeableSelf, pendingRecord, weekdayAfter, weekdayIn } from "./support/methodChangeFixture";

// Change-method B2 section 9: once a change committed, /success is the
// change's — "we're arranging your collection for <requested date>" before a
// confirmation, "booked for <confirmed date>" after it, never the old SELF
// instructions and never the requested date presented as booked.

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
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
// The request the page renders for, as Next 16.4.6 hands it over: `cookies()`
// and `headers()` are both async (next/dist/docs …/04-functions/headers.md,
// cookies.md), and the page's language is decided from both by
// lib/i18n/server.ts `requestLocale` (#61). This request chose English with
// the switcher's cookie and sends no Accept-Language.
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "locale" ? { name, value: "en" } : undefined) }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/lib/orderAccess", () => ({ currentOrderId: async () => "500" }));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
  wakeLifecycleForChange: async () => null,
}));

import { successView, type SuccessInput } from "@/lib/successPresentation";
import { successInputOf } from "@/lib/server/successRead";
import { dictionaries } from "@/lib/i18n";
import { longDate } from "@/lib/emails";
import { vid } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const CHANGE = "dddddddd-0000-4000-8000-000000000001";
const t = dictionaries.en;

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
});

const base = (change: SuccessInput["change"]): SuccessInput => ({
  state: "accepted",
  method: "AMPHORA",
  effects: [
    { kind: "shopify_return", seq: 1, state: "confirmed", resolution: null },
    { kind: "amphora_create", seq: 2, state: "confirmed", resolution: null },
  ],
  labelStored: false,
  tracking: null,
  change,
});

describe("successView with a committed change (pure)", () => {
  it.each(["committed", "approved", "ticket_sent"])("%s → arranging for the requested date", (state) => {
    expect(successView(base({ state, requestedDate: "2026-12-10", confirmedDate: null }))).toEqual({
      kind: "collection-arranging",
      requestedDate: "2026-12-10",
    });
  });

  it.each(["confirmed", "done"])("%s → booked for the CONFIRMED date", (state) => {
    expect(successView(base({ state, requestedDate: "2026-12-10", confirmedDate: "2026-12-11" }))).toEqual({
      kind: "collection-booked",
      date: "2026-12-11",
    });
  });

  it("failed → needs attention (ops arranges it by hand)", () => {
    expect(successView(base({ state: "failed", requestedDate: "2026-12-10", confirmedDate: null }))).toEqual({ kind: "needs-attention" });
  });

  it("no change, or one not committed (awaiting payment, refused, expired): the lane's own view", () => {
    const self = { ...base(null), method: "SELF" };
    expect(successView(self).kind).toBe("booked");
    for (const state of ["awaiting_payment", "refused", "expired"]) {
      expect(successView({ ...self, change: { state, requestedDate: "2026-12-10", confirmedDate: null } }).kind).toBe("booked");
    }
  });
});

describe("the page, read from the database", () => {
  async function committed() {
    const fixture = await changeableSelf(q, ORDER);
    const { requestMethodChange } = await import("@/lib/methodChange/request");
    await requestMethodChange(
      vid,
      {
        changeId: CHANGE,
        submissionId: fixture.submissionId,
        requestedBy: "gateway:a1",
        request: {
          method: "AMPHORA",
          pickupDate: weekdayIn(6),
          reason: "cannot reach a drop-off",
          expectedState: { method: "SELF", state: "accepted" },
          expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "deduct", amountCents: 0 },
        },
      },
      { readAmphora: async () => [pendingRecord(ORDER)], after: async () => {} }
    );
    return fixture;
  }
  const render = async (submission: string) => {
    const { default: SuccessPage } = await import("@/app/success/page");
    return renderToStaticMarkup(await SuccessPage({ searchParams: Promise.resolve({ submission }) }));
  };

  it("arranging before the confirmation, booked for the confirmed date after it", async () => {
    const { submissionId } = await committed();
    const requested = weekdayIn(6);
    expect((await successInputOf(ORDER, submissionId))?.change).toEqual({ state: "committed", requestedDate: requested, confirmedDate: null });
    let html = await render(submissionId);
    expect(html).toContain(longDate("en", requested));
    expect(html).toContain("arranging");
    expect(html).not.toContain(t.success.collectionBookedFor.split("{date}")[0]);

    const confirmed = weekdayAfter(requested);
    // cm-plan N1: the date is the change's collection request's (confirmCollection).
    await q(`UPDATE method_changes SET state = 'confirmed', ticket_id = 't' WHERE id = $1`, [CHANGE]);
    const [{ id: requestId }] = await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [CHANGE]);
    await confirmRequest(q, String(requestId), confirmed);
    html = await render(submissionId);
    expect(html).toContain(longDate("en", confirmed));
    expect(html).toContain("confirmed for");
    expect(html).not.toContain(longDate("en", requested));
  });

  it("another order's session sees nothing of it", async () => {
    const { submissionId } = await committed();
    expect(await successInputOf("999", submissionId)).toBeNull();
  });
});
