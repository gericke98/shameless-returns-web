import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { customerCtx } from "./support/verified";

// F4-2 R5 / Q2: the portal's submit command, on the REAL handler, proposal and
// migrations (PGlite). Mocked: the basket, Shopify, Amphora stock, Stripe and
// the lifecycle start. A repeat of a command is answered from the phase its
// submission persisted — never a second intent, never a second checkout.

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
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/server/returnSubmission", () => ({ persistOrderLocale: async () => {} }));
vi.mock("@/lib/settlement/stockGate", () => ({ acceptCoverage: async () => ({ kind: "covered" }) }));

const ORDER = "13221047697734";
const order = {
  id: ORDER,
  orderNumber: "#311174",
  email: "customer@example.com",
  shippingCountry: "Spain",
  shippingZip: "28013",
  locale: "es",
  products: [{ id: 1, lineItemId: "11", new_variant_id: "gid://shopify/ProductVariant/9", reason: "size", notes: null }],
};
// Paid: an upgrade (returned 40.00, replacement 60.00) — the customer owes 20.00 + fee.
const PAID = {
  hasItems: true,
  grams: 500,
  netAmount: -20,
  netCents: -2000,
  lines: [{ id: 1, action: "CAMBIO", quantity: 1, returnedCents: 4000, replacementCents: 6000, degraded: false }],
};
// Free: a refund of 50.00 — money comes back, so the payout is part of the terms.
const REFUND = {
  hasItems: true,
  grams: 500,
  netAmount: 50,
  netCents: 5000,
  lines: [{ id: 1, action: "DEVOLUCIÓN", quantity: 1, returnedCents: 5000, replacementCents: 0, degraded: false }],
};
const world = vi.hoisted(() => ({ basket: null as any, starts: [] as string[] }));
vi.mock("@/lib/loadBasket", () => ({ loadBasket: async () => ({ order, catalogue: [], basket: world.basket }) }));
vi.mock("@/db/fees", () => ({
  getFeeTable: async () => ({ "*": [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }] }),
}));
vi.mock("@/db/queries", () => ({
  getOrderTotal: async () => ({ id: ORDER, fulfillments: [] }),
  getOrderById: async () => order,
}));
vi.mock("@/lib/fulfillmentLines", () => ({
  resolveFulfillmentLineItems: async (lines: Array<{ productsorderId: number }>) =>
    new Map(lines.map((l) => [l.productsorderId, `gid://shopify/FulfillmentLineItem/${l.productsorderId}`])),
}));
const stripe = vi.hoisted(() => ({ created: [] as string[], expired: [] as string[], retrieved: [] as string[], byKey: new Map<string, any>() }));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        create: async (args: any, options?: { idempotencyKey?: string }) => {
          const key = options?.idempotencyKey ?? "";
          if (stripe.byKey.has(key)) return stripe.byKey.get(key);
          stripe.created.push(key);
          const session = { id: `cs_${stripe.created.length}`, url: `https://stripe.test/${stripe.created.length}` };
          stripe.byKey.set(key, session);
          return session;
        },
        expire: async (id: string) => {
          stripe.expired.push(id);
          return { id, status: "expired" };
        },
        retrieve: async (id: string) => {
          stripe.retrieved.push(id);
          return { id, status: "expired" };
        },
      },
    },
  }),
}));
// F5: a request paused right after its command lookup MISSED (the seam
// Codex's reproduction pauses at).
const pause = vi.hoisted(() => ({ afterMiss: null as null | (() => Promise<void>) }));
vi.mock("@/lib/server/submissionScope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/submissionScope")>();
  return {
    ...actual,
    commandSubmission: async (...args: Parameters<typeof actual.commandSubmission>) => {
      const found = await actual.commandSubmission(...args);
      if (!found && pause.afterMiss) {
        const step = pause.afterMiss;
        pause.afterMiss = null;
        await step();
      }
      return found;
    },
  };
});
vi.mock("@/lib/lifecycle/run", () => ({
  startLifecycle: async (_o: string, submissionId: string) => {
    world.starts.push(submissionId);
    return { runId: "r", recorded: true };
  },
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
async function submit(commandId: string, payout: "refund" | "credit" | null = "refund") {
  const { submitReturnHandler } = await import("@/lib/server/handlers/customer/submitReturn");
  return submitReturnHandler(await customerCtx(ORDER), { payout, method: "CORREOS", commandId });
}
const submissions = () => q(`SELECT id, state, command_id, stripe_session_id FROM return_submissions ORDER BY created_at`);

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
  stripe.created.length = 0;
  stripe.expired.length = 0;
  stripe.retrieved.length = 0;
  stripe.byKey.clear();
  world.starts.length = 0;
  world.basket = PAID;
  pause.afterMiss = null;
});

describe("a repeated command is answered from what it stored", () => {
  it("paid: the same command twice is one submission and one Checkout session, both answered with its URL", async () => {
    const C = crypto.randomUUID();
    const first = await submit(C);
    const again = await submit(C);
    expect(first).toEqual({ ok: true, value: { navigate: "https://stripe.test/1" } });
    expect(again).toEqual(first);
    expect(await submissions()).toEqual([expect.objectContaining({ state: "awaiting_payment", command_id: C, stripe_session_id: "cs_1" })]);
    expect(stripe.created).toHaveLength(1);
  });

  it("paid, the first create died before it attached: the repeat resumes it under the same key — one session", async () => {
    const C = crypto.randomUUID();
    await submit(C);
    await q(`UPDATE return_submissions SET stripe_session_id = NULL, stripe_session_url = NULL`);
    expect(await submit(C)).toEqual({ ok: true, value: { navigate: "https://stripe.test/1" } });
    expect(stripe.created).toHaveLength(1);
    expect(stripe.expired).toEqual([]);
    expect(await submissions()).toEqual([expect.objectContaining({ stripe_session_id: "cs_1" })]);
  });

  it("free: the repeat of an accepted command goes to its /success page; no second intent, no second start", async () => {
    world.basket = REFUND;
    const C = crypto.randomUUID();
    const [sub] = [await submit(C)];
    const [row] = await submissions();
    expect(sub).toEqual({ ok: true, value: { navigate: `/success?submission=${row.id}` } });
    expect(await submit(C)).toEqual(sub);
    expect(world.starts).toEqual([row.id]);
    expect((await submissions()).map((s) => s.state)).toEqual(["processing"]);
    expect(await q(`SELECT count(*)::int AS n FROM return_shipments`)).toEqual([{ n: 1 }]);
  });

  it("free, the first died between its proposal and its acceptance: the repeat accepts it (once)", async () => {
    world.basket = REFUND;
    const C = crypto.randomUUID();
    const { proposeCurrentSelection } = await import("@/lib/submissionProposal");
    const { vid } = await import("./support/verified");
    expect(await proposeCurrentSelection(vid(ORDER), false, "CORREOS", C)).toMatchObject({ ok: true });
    const [row] = await submissions();
    expect(await submit(C)).toEqual({ ok: true, value: { navigate: `/success?submission=${row.id}` } });
    expect(world.starts).toEqual([row.id]);
  });

  it("the same id for different terms (another payout while money comes back) is command-reused, and nothing is written", async () => {
    world.basket = REFUND;
    const C = crypto.randomUUID();
    await submit(C, "refund");
    expect(await submit(C, "credit")).toEqual({ ok: false, reason: "command-reused" });
    expect(await submissions()).toHaveLength(1);
  });

  it("a command whose submission was superseded, abandoned or cancelled is command-spent", async () => {
    for (const state of ["superseded", "abandoned"]) {
      await env.reset();
      const C = crypto.randomUUID();
      await submit(C);
      await q(`UPDATE return_submissions SET state = $1`, [state]);
      expect(await submit(C)).toEqual({ ok: false, reason: "command-spent" });
    }
  });

  it("a new command after a spent one proposes again (the earlier proposal is settled on Stripe's evidence)", async () => {
    const A = crypto.randomUUID();
    await submit(A);
    expect(await submit(crypto.randomUUID())).toEqual({ ok: true, value: { navigate: "https://stripe.test/2" } });
    expect((await submissions()).map((s) => s.state)).toEqual(["superseded", "awaiting_payment"]); // F5b: replaced by the locked write, then its session expired
  });
});

// Codex whole-branch review (35f2719) finding 5 / fix F5: a duplicate whose
// command lookup missed must not expire the Checkout the same command's
// winner attached meanwhile — it resumes it.
describe("F5 — a duplicate never expires its own command's Checkout", () => {
  it("Codex repro: B's lookup misses, A completes the same paid command, B resumes → both get A's URL, nothing expired, the submission still awaits payment", async () => {
    const C = crypto.randomUUID();
    let a: Awaited<ReturnType<typeof submit>> | null = null;
    pause.afterMiss = async () => {
      a = await submit(C);
    };
    const b = await submit(C);
    expect(a).toEqual({ ok: true, value: { navigate: "https://stripe.test/1" } });
    expect(b).toEqual(a);
    expect(stripe.expired).toEqual([]);
    expect(stripe.created).toHaveLength(1);
    expect(await submissions()).toEqual([expect.objectContaining({ state: "awaiting_payment", command_id: C, stripe_session_id: "cs_1" })]);
  });

  it("free: the same interleaving accepts once and both answers are its /success page", async () => {
    world.basket = REFUND;
    const C = crypto.randomUUID();
    let a: Awaited<ReturnType<typeof submit>> | null = null;
    pause.afterMiss = async () => {
      a = await submit(C);
    };
    const b = await submit(C);
    expect(a).toMatchObject({ ok: true });
    expect(b).toEqual(a);
    const rows = await submissions();
    expect(rows).toHaveLength(1);
    expect(world.starts).toEqual([rows[0].id]);
  });

  it("another command's proposal is still settled and replaced (control)", async () => {
    await submit(crypto.randomUUID());
    expect(await submit(crypto.randomUUID())).toEqual({ ok: true, value: { navigate: "https://stripe.test/2" } });
    expect((await submissions()).map((x) => x.state)).toEqual(["superseded", "awaiting_payment"]); // F5b
  });
});

// Codex verify of 1651cc3 (F5 still open) / round-2 decision F5b: command
// resolution and replacement are ONE locked write — a duplicate that missed
// its lookup can never touch a NEWER command's Checkout.
describe("F5b — a stale duplicate never replaces a newer command", () => {
  it("Codex X/Y probe: duplicate X paused after a miss; X completes; newer Y completes (replacing X); X resumes → Y's Checkout untouched, Y still awaits payment, X answers command-spent", async () => {
    const X = crypto.randomUUID();
    const Y = crypto.randomUUID();
    let x: Awaited<ReturnType<typeof submit>> | null = null;
    let y: Awaited<ReturnType<typeof submit>> | null = null;
    pause.afterMiss = async () => {
      x = await submit(X);
      y = await submit(Y);
    };
    const dup = await submit(X);
    expect(x).toEqual({ ok: true, value: { navigate: "https://stripe.test/1" } });
    expect(y).toEqual({ ok: true, value: { navigate: "https://stripe.test/2" } });
    expect(dup).toEqual({ ok: false, reason: "command-spent" });
    // Y's session (cs_2) is never read, expired or replaced by the duplicate.
    expect(stripe.retrieved).not.toContain("cs_2");
    expect(stripe.expired).not.toContain("cs_2");
    expect(await submissions()).toEqual([
      expect.objectContaining({ command_id: X, state: "superseded", stripe_session_id: "cs_1" }),
      expect.objectContaining({ command_id: Y, state: "awaiting_payment", stripe_session_id: "cs_2" }),
    ]);
  });
});

