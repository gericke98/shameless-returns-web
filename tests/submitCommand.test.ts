import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { customerCtx } from "./support/verified";
import { aCommand } from "./support/submitCommand";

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
// D11-A: the language this request negotiates (what the cookie/browser say NOW).
const language = vi.hoisted(() => ({ now: "es" as "es" | "en", negotiated: 0 }));
vi.mock("@/lib/server/returnSubmission", () => ({
  agreementEmailLocale: async () => {
    language.negotiated += 1;
    return language.now;
  },
  persistOrderLocale: async () => {},
}));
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
/** The basket's valued lines (V4): an upgrade that owes 20.00 + fee, or (free) a pure 50.00 return. */
const PAID = [{ id: 1, action: "CAMBIO", quantity: 1, returnedCents: 4000, replacementCents: 6000 }];
const REFUND = [{ id: 1, action: "DEVOLUCIÓN", quantity: 1, returnedCents: 5000, replacementCents: 0 }];
const world = vi.hoisted(() => ({ basket: null as any, starts: [] as string[] }));
const fees = vi.hoisted(() => ({ returnFeeCents: 500, exchangeFeeCents: 850 }));
/** The submit's one valuation of the order: `world.basket`, with legs from `fees`. */
async function loaded() {
  const { pricedBasket } = await import("./support/proposal");
  const { sameZone } = await import("@/lib/fees");
  return pricedBasket(world.basket, {
    order,
    legs: sameZone([{ maxGrams: 2147483647, returnFeeCents: fees.returnFeeCents, exchangeFeeCents: fees.exchangeFeeCents }]),
    replacementOf: () => "gid://shopify/ProductVariant/9",
  });
}
vi.mock("@/lib/loadBasket", () => ({ loadBasket: async () => loaded() }));
vi.mock("@/db/fees", () => ({
  getFeeTable: async () => ({ "*": [{ maxGrams: 2147483647, returnFeeCents: fees.returnFeeCents, exchangeFeeCents: fees.exchangeFeeCents }] }),
}));
// #60: the return window (lib/returnWindow.ts) — open unless a test moves the delivery back.
const delivery = vi.hoisted(() => ({ at: new Date().toISOString() as string | null }));
vi.mock("@/db/queries", () => ({
  getOrderTotal: async () => ({ id: ORDER, fulfillments: [] }),
  getOrderById: async () => order,
  getOrderDeliveries: async () => ({ orderedAt: new Date(Date.now() - 60 * 86_400_000), // 60 days: never inside a campaign while it still extends returns (black-friday-2026 ordered 18 Nov–2 Dec made 40 days fall inside it from 28 Dec)
    fulfillments: [{ status: "SUCCESS", deliveredAt: delivery.at }] }),
}));
vi.mock("@/lib/fulfillmentLines", () => ({
  resolveFulfillmentLineItems: async (lines: Array<{ productsorderId: number }>) =>
    new Map(lines.map((l) => [l.productsorderId, `gid://shopify/FulfillmentLineItem/${l.productsorderId}`])),
}));
const stripe = vi.hoisted(() => ({ created: [] as string[], args: [] as any[], expired: [] as string[], retrieved: [] as string[], byKey: new Map<string, any>() }));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        create: async (args: any, options?: { idempotencyKey?: string }) => {
          const key = options?.idempotencyKey ?? "";
          stripe.args.push(args);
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
/**
 * The terms on screen per command: a tab sends the terms it showed when the
 * command was minted, so a repeat of the same command sends the same terms
 * even when the server's have moved since (fees, routing, language). Another
 * payout is another screen: its own terms.
 */
const shownKey = (commandId: string, payout: "refund" | "credit" | null) => `${commandId}:${payout}`;
const shownBy = new Map<string, import("@/lib/shownTerms").ShownTerms>();
async function shownNow(payout: "refund" | "credit" | null) {
  const { shownFor } = await import("./support/proposal");
  return shownFor(await loaded(), payout === null ? null : payout === "credit", "CORREOS");
}
async function submit(commandId: string, payout: "refund" | "credit" | null = "refund", method?: "CORREOS" | "AMPHORA" | "SELF") {
  const { submitReturnHandler } = await import("@/lib/server/handlers/customer/submitReturn");
  if (!shownBy.has(shownKey(commandId, payout))) shownBy.set(shownKey(commandId, payout), await shownNow(payout));
  const shownTerms = shownBy.get(shownKey(commandId, payout))!;
  return submitReturnHandler(await customerCtx(ORDER), method ? { payout, method, shownTerms, commandId } : { payout, shownTerms, commandId });
}
const submissions = () => q(`SELECT id, state, command_id, stripe_session_id FROM return_submissions ORDER BY created_at`);

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
  stripe.created.length = 0;
  stripe.args.length = 0;
  delivery.at = new Date().toISOString();
  language.now = "es";
  language.negotiated = 0;
  order.shippingCountry = "Spain";
  fees.returnFeeCents = 500;
  fees.exchangeFeeCents = 850;
  delete process.env.AMPHORA_INTL_RETURNS_ENABLED;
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
    const { submitRequest } = await import("@/lib/submitCommand");
    const basket = await loaded();
    const shown = await shownNow("refund");
    shownBy.set(shownKey(C, "refund"), shown);
    const command = aCommand({ id: C, request: submitRequest({ payout: "refund", shownTerms: shown }) });
    expect(await proposeCurrentSelection(vid(ORDER), basket, false, "CORREOS", shown, command)).toMatchObject({ ok: true });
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


// Plan 2026-12-16 Rev 3, D12-A: the command stores its canonical original
// request with its proposal; a replay is judged by THAT, never by routing,
// fees, the language or the window recomputed at replay time.
describe("D12-A — a replay is judged by the stored original request", () => {
  const navigateOf = (r: any) => r?.value?.navigate;

  it("stores the canonical request with the command id, in the proposal's own insert", async () => {
    const C = crypto.randomUUID();
    await submit(C, "credit", "CORREOS");
    expect(await q(`SELECT command_id, command_payload FROM return_submissions`)).toEqual([
      { command_id: C, command_payload: { v: 1, method: "CORREOS", payout: "credit", shownTerms: shownBy.get(shownKey(C, "credit")) } },
    ]);
  });

  it("a different method claim under the same id is command-reused, nothing written", async () => {
    const C = crypto.randomUUID();
    await submit(C, "refund", "CORREOS");
    expect(await submit(C, "refund", "SELF")).toEqual({ ok: false, reason: "command-reused" });
    expect(await submissions()).toHaveLength(1);
  });

  it("a different payout is command-reused even when nothing comes back (the request differs)", async () => {
    world.basket = PAID; // the customer owes: no payout moves money
    const C = crypto.randomUUID();
    await submit(C, null);
    expect(await submit(C, "credit")).toEqual({ ok: false, reason: "command-reused" });
    expect(stripe.created).toHaveLength(1);
  });

  it("the same request after ROUTING changed (the lane today's facts would pick) answers what it stored", async () => {
    const C = crypto.randomUUID();
    const first = await submit(C, "refund", "AMPHORA");
    expect((await q(`SELECT return_method FROM return_submissions`))[0].return_method).toBe("CORREOS");
    // Today the same claim would resolve to AMPHORA (an international order, Amphora on).
    order.shippingCountry = "France";
    process.env.AMPHORA_INTL_RETURNS_ENABLED = "true";
    expect(await submit(C, "refund", "AMPHORA")).toEqual(first);
    expect(stripe.created).toHaveLength(1);
  });

  it("the same request after the FEE changed: the resumed Checkout is created from the stored agreement, identical", async () => {
    const C = crypto.randomUUID();
    await submit(C);
    await q(`UPDATE return_submissions SET stripe_session_id = NULL, stripe_session_url = NULL`);
    fees.exchangeFeeCents = 1900;
    fees.returnFeeCents = 1500;
    expect(navigateOf(await submit(C))).toBe("https://stripe.test/1");
    expect(stripe.args).toHaveLength(2);
    expect(stripe.args[1]).toEqual(stripe.args[0]);
  });

  it("the same request after the customer's LANGUAGE changed: no new negotiation, the Checkout text stays the agreement's", async () => {
    const { dictionaries } = await import("@/lib/i18n");
    language.now = "en";
    const C = crypto.randomUUID();
    await submit(C);
    expect(await q(`SELECT email_locale, email_locale_basis FROM return_submissions`)).toEqual([{ email_locale: "en", email_locale_basis: "request" }]);
    const names = (args: any) => args.line_items.map((l: any) => l.price_data.product_data.name);
    expect(names(stripe.args[0])).toContain(dictionaries.en.summary.newProducts);
    expect(names(stripe.args[0])).not.toContain(dictionaries.es.summary.newProducts);

    // The first create's session never attached; the customer comes back in Spanish.
    await q(`UPDATE return_submissions SET stripe_session_id = NULL, stripe_session_url = NULL`);
    language.now = "es";
    const negotiatedBefore = language.negotiated;
    expect(navigateOf(await submit(C))).toBe("https://stripe.test/1");
    expect(language.negotiated).toBe(negotiatedBefore); // a replay never negotiates
    expect(stripe.args[1]).toEqual(stripe.args[0]); // identical parameters under the same key
    expect((await q(`SELECT email_locale FROM return_submissions`))[0].email_locale).toBe("en");
  });

  it("D11-A at intent (the real acceptance statement): the new parcel takes its submission's language, basis `submission`", async () => {
    world.basket = REFUND;
    language.now = "en";
    await submit(crypto.randomUUID());
    expect(await q(`SELECT email_locale, email_locale_basis FROM return_submissions`)).toEqual([{ email_locale: "en", email_locale_basis: "request" }]);
    expect(await q(`SELECT email_locale, email_locale_basis FROM parcel_registrations`)).toEqual([{ email_locale: "en", email_locale_basis: "submission" }]);
  });

  it("the same request after the WINDOW closed answers what it stored; a new command is refused with nothing written", async () => {
    const C = crypto.randomUUID();
    const first = await submit(C);
    delivery.at = new Date(Date.now() - 30 * 86_400_000).toISOString(); // delivered 30 days ago
    expect(await submit(C)).toEqual(first);
    expect(await submit(crypto.randomUUID())).toEqual({ ok: false, reason: "outside-window" });
    expect(await submissions()).toHaveLength(1);
    expect(stripe.created).toHaveLength(1);
  });

  it("drizzle/0038: a person's extension of THIS order reopens its closed window; another order's does not", async () => {
    delivery.at = new Date(Date.now() - 30 * 86_400_000).toISOString(); // delivered 30 days ago: closed
    const insert = (order: string, until: string) =>
      q(`INSERT INTO return_window_extensions (order_id, order_name, returns_until, reason, approved_by) VALUES ($1, 'n', $2::date, 'restock', 'santi')`, [order, until]);
    const { madridDate } = await import("@/lib/returnWindow");
    const tomorrow = madridDate(new Date(Date.now() + 86_400_000));
    const yesterday = madridDate(new Date(Date.now() - 86_400_000));
    await insert("99999999999", tomorrow); // another order
    expect(await submit(crypto.randomUUID())).toEqual({ ok: false, reason: "outside-window" });
    await insert(ORDER, yesterday); // this order, but its last day has passed
    expect(await submit(crypto.randomUUID())).toEqual({ ok: false, reason: "outside-window" });
    await q(`UPDATE return_window_extensions SET returns_until = $2::date WHERE order_id = $1`, [ORDER, tomorrow]);
    expect((await submit(crypto.randomUUID())).ok).toBe(true);
    expect(await submissions()).toHaveLength(1);
  });

  it("free: a submitted command replayed after the window closed still goes to its /success page", async () => {
    world.basket = REFUND;
    const C = crypto.randomUUID();
    const first = await submit(C);
    delivery.at = null; // and no delivery date at all now
    expect(await submit(C)).toEqual(first);
    expect(world.starts).toHaveLength(1);
  });

  it("concurrent insertion, DIFFERENT request: the loser is judged by the winner's stored request → command-reused", async () => {
    world.basket = REFUND;
    const C = crypto.randomUUID();
    let a: Awaited<ReturnType<typeof submit>> | null = null;
    pause.afterMiss = async () => {
      a = await submit(C, "refund");
    };
    const b = await submit(C, "credit");
    expect(a).toMatchObject({ ok: true });
    expect(b).toEqual({ ok: false, reason: "command-reused" });
    const rows = await q(`SELECT tender, command_payload FROM return_submissions`);
    expect(rows).toEqual([{ tender: "refund", command_payload: { v: 1, method: null, payout: "refund", shownTerms: shownBy.get(shownKey(C, "refund")) } }]);
    expect(world.starts).toHaveLength(1);
  });

  it("concurrent insertion, SAME request in another language: the loser answers the winner's, and the winner's language stands", async () => {
    const C = crypto.randomUUID();
    let a: Awaited<ReturnType<typeof submit>> | null = null;
    pause.afterMiss = async () => {
      language.now = "en";
      a = await submit(C);
      language.now = "es";
    };
    const b = await submit(C);
    expect(b).toEqual(a);
    expect(await q(`SELECT email_locale FROM return_submissions`)).toEqual([{ email_locale: "en" }]);
    expect(stripe.created).toHaveLength(1);
  });
});

// Codex r2 B6: whatever the late duplicate reads AFTER the winner — its own
// refusal never answers a command that already has its submission.
describe("a winner stored after the lookup decides the command, whatever this one is refused for", () => {
  const lateWinner = async (after: () => void) => {
    const C = crypto.randomUUID();
    let a: Awaited<ReturnType<typeof submit>> | null = null;
    pause.afterMiss = async () => {
      a = await submit(C);
      after();
    };
    const b = await submit(C);
    return { C, a, b };
  };

  it.each<[string, () => void]>([
    ["the window closed", () => { delivery.at = new Date(Date.now() - 30 * 86_400_000).toISOString(); }],
    ["nothing is selected any more", () => { world.basket = []; }],
    ["the terms moved (fees)", () => { fees.exchangeFeeCents = 1900; }],
  ])("%s: both taps get the winner's answer; one submission, one Checkout, no alert", async (_l, after) => {
    const { a, b } = await lateWinner(after);
    expect(a).toEqual({ ok: true, value: { navigate: "https://stripe.test/1" } });
    expect(b).toEqual(a);
    expect(await submissions()).toHaveLength(1);
    expect(stripe.created).toHaveLength(1);
    expect(await q(`SELECT 1 FROM ops_alerts`)).toEqual([]);
  });

  it("with no winner the refusal stands, and nothing is stored", async () => {
    world.basket = [];
    const { shownFor } = await import("./support/proposal");
    const C = crypto.randomUUID();
    world.basket = PAID;
    shownBy.set(shownKey(C, "refund"), shownFor(await loaded(), false, "CORREOS"));
    world.basket = [];
    expect(await submit(C)).toEqual({ ok: false, reason: "nothing-selected" });
    expect(await submissions()).toEqual([]);
  });
});

describe("requests are compared as themselves (Codex r2 B6)", () => {
  const base = async () => {
    const { SOME_SHOWN_TERMS } = await import("./support/proposal");
    const { submitRequest, sameSubmitRequest, shownTermsClaim } = await import("@/lib/submitCommand");
    const line = { ...SOME_SHOWN_TERMS.lines[0] };
    const of = (...lines: Array<Partial<typeof line>>) =>
      submitRequest({ payout: "refund", shownTerms: { ...SOME_SHOWN_TERMS, lines: lines.map((l) => ({ ...line, ...l })) } });
    return { of, sameSubmitRequest, shownTermsClaim };
  };

  it("a null replacement is not an empty one, and no text can imitate a field boundary", async () => {
    const { of, sameSubmitRequest } = await base();
    expect(sameSubmitRequest(of({ replacementVariantGid: null }), of({ replacementVariantGid: "" }))).toBe(false);
    // Both joined to "1|A|1|2|x|3000|0" under the old comparison.
    expect(sameSubmitRequest(of({ action: "A|1", quantity: 2, replacementVariantGid: "x" }), of({ action: "A", quantity: 1, replacementVariantGid: "2|x" }))).toBe(false);
  });

  it("lines are matched by productsorder id, in any order", async () => {
    const { of, sameSubmitRequest } = await base();
    expect(sameSubmitRequest(of({ productsorderId: 1 }, { productsorderId: 2, quantity: 3 }), of({ productsorderId: 2, quantity: 3 }, { productsorderId: 1 }))).toBe(true);
    expect(sameSubmitRequest(of({ productsorderId: 1 }, { productsorderId: 2 }), of({ productsorderId: 1 }, { productsorderId: 3 }))).toBe(false);
  });

  it("a line named twice is no request: the schema refuses it and it equals nothing", async () => {
    const { of, sameSubmitRequest, shownTermsClaim } = await base();
    const twice = of({ productsorderId: 1 }, { productsorderId: 1 });
    expect(shownTermsClaim.safeParse(twice.shownTerms).success).toBe(false);
    expect(sameSubmitRequest(twice, twice)).toBe(false);
  });
});
