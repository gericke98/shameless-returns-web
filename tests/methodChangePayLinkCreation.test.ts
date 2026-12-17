import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import { settlementDatabase } from "./support/settlementDb";
import { changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";
import { vid } from "./support/verified";

// Codex code review 283822e, finding 7 / K7 (cm-plan, binding): the pay
// link's creation is persisted as data (the complete create request, its
// expiry computed at the FIRST attempt — now + 24 h — never from the change's
// created_at) and its outcome is classified. Definitive not-sent → failed
// `pay-link-not-created`, slot released, alert. Uncertain → retried with the
// same intent under `method-change:<id>` while Stripe keeps the key (24 h),
// then `unknown` + alert, resolved by an operator (resolve-method-change).
//
// The fake Stripe enforces what Codex's reproduction relied on: a Checkout
// session's expires_at must be 30 min..24 h ahead; an idempotency key replays
// its saved result for the same parameters (and refuses other parameters)
// until it is pruned.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/lib/lifecycle/run", () => ({ startEffectDispatch: async () => ({ runId: "r" }) }));
const stripe = vi.hoisted(() => ({
  keys: new Map<string, { params: string; session: any }>(),
  sessions: new Map<string, any>(),
  calls: [] as Array<{ params: any; key?: string; options?: any }>,
  /** Thrown before execution (nothing saved). */
  before: [] as Error[],
  /** Executed and saved, but the answer is lost (a connection error). */
  loseAnswer: 0,
  clientThrows: null as Error | null,
  /** Runs once when a create arrives, before Stripe answers it (another run racing this one). */
  during: null as null | (() => Promise<void>),
}));
vi.mock("@/lib/stripe", async () => {
  const S = (await import("stripe")).default;
  const sorted = (v: any): any =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
  return {
    stripeClient: () => {
      if (stripe.clientThrows) throw stripe.clientThrows;
      return {
        checkout: {
          sessions: {
            create: async (params: any, options?: { idempotencyKey?: string }) => {
              stripe.calls.push({ params, key: options?.idempotencyKey, options });
              const during = stripe.during;
              stripe.during = null;
              if (during) await during();
              const err = stripe.before.shift();
              if (err) throw err;
              const key = options?.idempotencyKey ?? "";
              const p = JSON.stringify(sorted(params));
              const saved = stripe.keys.get(key);
              if (saved) {
                if (saved.params !== p) throw new S.errors.StripeIdempotencyError({ message: "Keys for idempotent requests can only be used with the same parameters", statusCode: 400, type: "idempotency_error" });
                return saved.session;
              }
              const now = Math.floor(Date.now() / 1000);
              if (!(params.expires_at >= now + 1800 && params.expires_at <= now + 86400)) {
                throw new S.errors.StripeInvalidRequestError({ message: "expires_at must be between 30 minutes and 24 hours from now", statusCode: 400, code: "parameter_invalid_integer", type: "invalid_request_error" });
              }
              const id = `cs_${stripe.sessions.size + 1}`;
              const session = { id, url: `https://pay/${id}`, expires_at: params.expires_at, status: "open", amount_total: params.line_items[0].price_data.unit_amount, currency: "eur", payment_status: "unpaid", metadata: params.metadata, client_reference_id: params.client_reference_id };
              stripe.sessions.set(id, session);
              stripe.keys.set(key, { params: p, session });
              if (stripe.loseAnswer > 0) {
                stripe.loseAnswer -= 1;
                throw new S.errors.StripeConnectionError({ message: "socket hang up", type: "api_error" });
              }
              return session;
            },
            retrieve: async (id: string) => stripe.sessions.get(id),
          },
        },
      };
    },
  };
});
const env = settlementDatabase();
// Q2/Q3: a process that dies right after Stripe created the session — the
// attaching write never lands (nothing recorded, no error classified).
const dies = vi.hoisted(() => ({ onAttach: false, afterAttempt: null as null | (() => void) }));
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      if (!dies.onAttach && !dies.afterAttempt) return env.db;
      return new Proxy(env.db, {
        get: (db: any, key) =>
          key === "execute"
            ? async (statement: any) => {
                const text = db.dialect.sqlToQuery(statement).sql;
                if (dies.onAttach && text.includes("SET stripe_session_id")) throw new Error("process terminated");
                const result = await db.execute(statement);
                // R1-A10: time passes right after the creation attempt is recorded.
                if (dies.afterAttempt && text.includes("checkout_attempt = ") && text.includes("checkout_attempted_at = clock_timestamp()")) {
                  const hook = dies.afterAttempt;
                  dies.afterAttempt = null;
                  hook();
                }
                return result;
              }
            : Reflect.get(db, key),
      });
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "600";
const CHANGE = "eeeeeeee-0000-4000-8000-000000000001";
const NEXT = "eeeeeeee-0000-4000-8000-000000000002";

beforeAll(async () => {
  process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  stripe.keys.clear();
  stripe.sessions.clear();
  stripe.calls.length = 0;
  stripe.before.length = 0;
  stripe.loseAnswer = 0;
  stripe.clientThrows = null;
  dies.onAttach = false;
  stripe.during = null;
});

/** A 500 pay link requested on `submissionId`; `attach` false = the follow-up never ran (a crash, an outage). */
async function requestPayLink(submissionId: string, id = CHANGE, attach = true) {
  const { requestMethodChange } = await import("@/lib/methodChange/request");
  return requestMethodChange(
    vid,
    {
      changeId: id,
      submissionId,
      requestedBy: "gateway:k7",
      request: {
        method: "AMPHORA",
        pickupDate: weekdayIn(6),
        reason: "no drop-off point",
        expectedState: { method: "SELF", state: "accepted" },
        expected: { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement: "pay-link", amountCents: 500 },
      },
    },
    { readAmphora: async () => [pendingRecord(ORDER)], ...(attach ? {} : { after: async () => {} }) }
  );
}
const reconcile = async () => (await import("@/lib/methodChange/payment")).reconcilePayLinks(vid, { deadline: Date.now() + 10_000 });
const change = async (id = CHANGE) => (await q(`SELECT * FROM method_changes WHERE id = $1`, [id]))[0];
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((a) => a.dedupe_key);
const resolve = async (verdict: any, write = true) =>
  (await import("@/lib/methodChange/payment")).resolveMethodChange(vid, { changeId: CHANGE, verdict, by: "ops", evidence: "looked in Stripe" }, { write });
/** Move the first creation attempt `hours` into the past: its key's age and its intent's expiry with it. */
const ageCreation = (hours: number) =>
  q(`UPDATE method_changes SET checkout_requested_at = checkout_requested_at - make_interval(hours => $1),
            checkout_ambiguous_at = checkout_ambiguous_at - make_interval(hours => $1),
            checkout_attempted_at = checkout_attempted_at - make_interval(hours => $1),
            checkout_intent = jsonb_set(checkout_intent, '{expires_at}', to_jsonb((checkout_intent->>'expires_at')::bigint - $1 * 3600))`, [hours]);

describe("D11-A: the pay link's text is the changed submission's language, frozen into the intent", () => {
  it("an English agreement on an order whose stored language is Spanish: the line is English, and a retry sends the same text", async () => {
    const { dictionaries } = await import("@/lib/i18n");
    const { submissionId } = await changeableSelf(q, ORDER, { paid: true, emailLocale: "en" });
    expect((await q(`SELECT locale FROM orders WHERE id = $1`, [ORDER]))[0].locale).toBe("es");
    stripe.loseAnswer = 1; // the first answer is lost: the retry must send identical parameters
    await requestPayLink(submissionId);
    await reconcile();
    expect(stripe.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of stripe.calls) {
      expect(call.params.line_items[0].price_data.product_data.name).toBe(dictionaries.en.summary.returnShipping);
    }
    expect(dictionaries.en.summary.returnShipping).not.toBe(dictionaries.es.summary.returnShipping);
    expect((await change()).checkout_intent.line_items[0].price_data.product_data.name).toBe(dictionaries.en.summary.returnShipping);
  });
});

describe("K7: the pay link's creation", () => {
  it("Codex's reproduction: a change left without a session for 26 h is attached; its expiry is now + 24 h, never created_at + 24 h", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    await q(`UPDATE method_changes SET created_at = created_at - interval '26 hours'`);
    const before = Math.floor(Date.now() / 1000);
    expect(await reconcile()).toMatchObject({ attached: [CHANGE], failed: [] });
    const c = await change();
    expect(c).toMatchObject({ state: "awaiting_payment", stripe_session_id: "cs_1" });
    expect(stripe.calls).toHaveLength(1);
    const expires = stripe.calls[0].params.expires_at;
    expect(expires).toBeGreaterThanOrEqual(before + 86400);
    expect(expires).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 86400);
    expect(c.checkout_intent.expires_at).toBe(expires);
  });

  it("definitively not created (Stripe refused before executing): failed pay-link-not-created, email superseded, one alert, the slot released", async () => {
    const { submissionId } = await changeableableSelfPaid();
    stripe.before.push(new Stripe.errors.StripeInvalidRequestError({ message: "bad amount", statusCode: 400, code: "parameter_invalid_integer", type: "invalid_request_error" }));
    await requestPayLink(submissionId);
    expect(await change()).toMatchObject({ state: "failed", failure: "pay-link-not-created", stripe_session_id: null, committed_at: null });
    expect(await q(`SELECT state FROM shipment_effects WHERE method_change_id = $1`, [CHANGE])).toEqual([{ state: "superseded" }]);
    expect(await alerts()).toEqual([`method-change-failed:${CHANGE}`]);
    await reconcile();
    expect(stripe.calls).toHaveLength(1);
    // The return may be changed again, under a new command.
    const next: any = await requestPayLink(submissionId, NEXT);
    expect(next).toMatchObject({ kind: "answered", change: { id: NEXT, state: "awaiting_payment" } });
  });

  it("uncertain within the key's 24 h: the SAME intent is retried and Stripe replays the session it made — one session", async () => {
    const { submissionId } = await changeableableSelfPaid();
    stripe.loseAnswer = 1;
    await requestPayLink(submissionId);
    const c = await change();
    expect(c).toMatchObject({ state: "awaiting_payment", stripe_session_id: null });
    expect(c.checkout_ambiguous_at).not.toBeNull();
    expect(await reconcile()).toMatchObject({ attached: [CHANGE] });
    expect(await change()).toMatchObject({ state: "awaiting_payment", stripe_session_id: "cs_1" });
    expect(stripe.sessions.size).toBe(1);
    expect(stripe.calls.map((x) => x.key)).toEqual([`method-change:${CHANGE}`, `method-change:${CHANGE}`]);
    expect(JSON.stringify(stripe.calls[1].params)).toBe(JSON.stringify(stripe.calls[0].params));
    expect(await alerts()).toEqual([]);
  });

  it("uncertain past the key's 24 h: unknown + one alert, the slot kept; an operator records not-created and the slot is released", async () => {
    const { submissionId } = await changeableableSelfPaid();
    stripe.loseAnswer = 1;
    await requestPayLink(submissionId);
    await ageCreation(25);
    stripe.keys.clear(); // Stripe pruned the key
    await reconcile();
    expect(await change()).toMatchObject({ state: "unknown", stripe_session_id: null, failure: null });
    expect(await alerts()).toEqual([`method-change-unknown:${CHANGE}`]);
    expect(stripe.sessions.size).toBe(1); // the first attempt's session, never a second
    await reconcile();
    // cm-plan Q3: past the key with an ambiguous attempt, Stripe is not called at all (it could only refuse the stale
    // intent, or make a second session); unknown is not retried either.
    expect(stripe.calls).toHaveLength(1);
    expect(await requestPayLink(submissionId, NEXT)).toMatchObject({ kind: "answered", change: { state: "refused", refusal: "change-in-progress" } });

    expect(await resolve({ kind: "not-created" }, false)).toMatch(/^dry run/);
    expect(await change()).toMatchObject({ state: "unknown" });
    expect((await (await import("@/lib/methodChange/payment")).resolveMethodChange(vid, { changeId: CHANGE, verdict: { kind: "not-created" }, by: "", evidence: "x" }, { write: true }))).toMatch(/^refused/);
    expect(await resolve({ kind: "not-created" })).toMatch(/^recorded/);
    expect(await change()).toMatchObject({ state: "failed", failure: "pay-link-not-created" });
    expect((await change()).resolution).toMatchObject({ by: "ops", evidence: "looked in Stripe" });
    expect(await requestPayLink(submissionId, "eeeeeeee-0000-4000-8000-000000000003")).toMatchObject({ kind: "answered", change: { state: "awaiting_payment" } });
  });

  it("an operator who finds the session attaches it (read back: this change's, EUR, the amount); another session is refused", async () => {
    const { submissionId } = await changeableableSelfPaid();
    stripe.loseAnswer = 1;
    await requestPayLink(submissionId);
    await ageCreation(25);
    stripe.keys.clear();
    await reconcile();
    stripe.sessions.set("cs_other", { id: "cs_other", metadata: { method_change_id: NEXT }, client_reference_id: NEXT, currency: "eur", amount_total: 500 });
    expect(await resolve({ kind: "session", sessionId: "cs_other" })).toMatch(/^refused: .*not this change's/);
    expect(await resolve({ kind: "session", sessionId: "cs_1" })).toMatch(/^recorded/);
    expect(await change()).toMatchObject({ state: "awaiting_payment", stripe_session_id: "cs_1", pay_url: "https://pay/cs_1" });
  });

  it("a client that cannot be built: nothing sent, the change waits, ONE alert however often it runs", async () => {
    const { submissionId } = await changeableableSelfPaid();
    stripe.clientThrows = new Error("not-configured:stripe");
    await requestPayLink(submissionId);
    await reconcile();
    expect(await change()).toMatchObject({ state: "awaiting_payment", stripe_session_id: null });
    expect(await alerts()).toEqual([`method-change-pay-link-blocked:${CHANGE}`]);
    stripe.clientThrows = null;
    expect(await reconcile()).toMatchObject({ attached: [CHANGE] });
  });

  it("drizzle/0025: unknown needs an ambiguous creation; failed needs a closed failure; a pre-commit failure has no commit time", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    const violated = async (sql: string) => {
      try {
        await q(sql);
        return null;
      } catch (e: any) {
        return /violates check constraint "([^"]+)"/.exec(e.message)?.[1] ?? e.message;
      }
    };
    expect(await violated(`UPDATE method_changes SET state = 'unknown'`)).toBe("method_changes_unknown_check");
    expect(await violated(`UPDATE method_changes SET state = 'failed', committed_at = now()`)).toBe("method_changes_failure_check");
    expect(await violated(`UPDATE method_changes SET state = 'failed', failure = 'something', committed_at = now()`)).toBe("method_changes_failure_check");
    expect(await violated(`UPDATE method_changes SET failure = 'pay-link-not-created'`)).toBe("method_changes_failure_check");
    expect(await violated(`UPDATE method_changes SET state = 'failed', failure = 'effect-refused'`)).toBe("method_changes_committed_at_check");
    expect(await violated(`UPDATE method_changes SET checkout_requested_at = now()`)).toBe("method_changes_checkout_intent_check");
    expect(await violated(`UPDATE method_changes SET state = 'failed', failure = 'pay-link-not-created'`)).toBeNull();
    // method_changes_one_live: an `unknown` change keeps the return's one live slot.
    await q(`UPDATE method_changes SET state = 'unknown', failure = NULL, checkout_intent = '{}'::jsonb, checkout_requested_at = now(), checkout_ambiguous_at = now()`);
    await expect(q(`INSERT INTO method_changes (id, submission_id, order_id, from_method, to_method, request, requested_by, requested_date, state, refusal)
                    SELECT $1, submission_id, order_id, 'SELF', 'AMPHORA', '{}'::jsonb, 'x', requested_date, 'refused', 'change-in-progress' FROM method_changes`, [NEXT])).resolves.toBeDefined();
    await expect(q(`UPDATE method_changes SET state = 'awaiting_payment', refusal = NULL, shipment_id = (SELECT shipment_id FROM method_changes WHERE id = $2),
                      registration_id = (SELECT registration_id FROM method_changes WHERE id = $2), amphora_return_id = 'x', amphora_order_id = 'x',
                      agreement_version = 0, settlement = 'pay-link', amount_cents = 500, new_agreement = '{}'::jsonb WHERE id = $1`, [NEXT, CHANGE])).rejects.toThrow(/method_changes_one_live/);
  });
});

describe("Q3: a creation attempt is recorded BEFORE Stripe is called", () => {
  it("Codex's reproduction: Stripe created the session, the process died before attaching it; 25 h later (key pruned) → unknown + alert, never failed, Stripe not called again", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    dies.onAttach = true;
    await reconcile().catch(() => undefined);
    dies.onAttach = false;
    expect(stripe.sessions.size).toBe(1); // created at Stripe
    const open = await change();
    expect(open).toMatchObject({ state: "awaiting_payment", stripe_session_id: null, checkout_ambiguous_at: null });
    expect(open.checkout_attempt).not.toBeNull(); // the attempt, recorded before the call, has no outcome
    expect(open.checkout_attempted_at).not.toBeNull();

    await ageCreation(25);
    stripe.keys.clear(); // Stripe pruned the key: a retry would be judged on the stale intent
    await reconcile();
    const c = await change();
    expect(c).toMatchObject({ state: "unknown", failure: null, stripe_session_id: null, checkout_attempt: null });
    expect(c.checkout_ambiguous_at).not.toBeNull();
    expect(await alerts()).toEqual([`method-change-unknown:${CHANGE}`]);
    expect(stripe.calls).toHaveLength(1); // never sent again
    // The slot is kept; the operator finds the session and attaches it.
    expect(await requestPayLink(submissionId, NEXT)).toMatchObject({ kind: "answered", change: { state: "refused", refusal: "change-in-progress" } });
    expect(await resolve({ kind: "session", sessionId: "cs_1" })).toMatch(/^recorded/);
    expect(await change()).toMatchObject({ state: "awaiting_payment", stripe_session_id: "cs_1" });
  });

  it("an unrecorded attempt inside the key's 24 h is retried: Stripe replays the session it made — attached, one session", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    dies.onAttach = true;
    await reconcile().catch(() => undefined);
    dies.onAttach = false;
    expect(await reconcile()).toMatchObject({ attached: [CHANGE] });
    expect(await change()).toMatchObject({ state: "awaiting_payment", stripe_session_id: "cs_1", checkout_attempt: null });
    expect(stripe.sessions.size).toBe(1);
    expect(await alerts()).toEqual([]);
  });

  it("an earlier unrecorded attempt is folded in: inside the key's 24 h the new attempt's 400 is still definitive → failed", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    const { attachPayLink } = await import("@/lib/methodChange/payment");
    // A run died after recording its attempt (before Stripe answered): nothing else was written.
    await q(
      `UPDATE method_changes SET checkout_intent = '{"persisted":"before the call"}'::jsonb, checkout_requested_at = now(),
              checkout_attempt = gen_random_uuid(), checkout_attempted_at = now() WHERE id = $1`,
      [CHANGE]
    );
    stripe.before.push(new Stripe.errors.StripeInvalidRequestError({ message: "bad", statusCode: 400, type: "invalid_request_error" }));
    await attachPayLink(vid(ORDER) as any, await change());
    const c = await change();
    expect(c.checkout_ambiguous_at).not.toBeNull(); // the unrecorded attempt may have created a session
    expect(c).toMatchObject({ state: "failed", failure: "pay-link-not-created", checkout_attempt: null });
  });

  it("a late outcome of a superseded attempt writes nothing: only the attempt it belongs to is decided by it", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    const { attachPayLink } = await import("@/lib/methodChange/payment");
    // While attempt A's call is in flight, attempt B starts and ends not-sent (nothing happened).
    stripe.during = async () => {
      stripe.before.unshift(new Stripe.errors.StripeRateLimitError({ message: "slow down", statusCode: 429, type: "invalid_request_error" }));
      await attachPayLink(vid(ORDER) as any, await change());
      // A's own answer: a definitive 400.
      stripe.before.unshift(new Stripe.errors.StripeInvalidRequestError({ message: "bad", statusCode: 400, type: "invalid_request_error" }));
    };
    await attachPayLink(vid(ORDER) as any, await change());
    const c = await change();
    // A was superseded by B (folded in as may-have-created); A's 400 does not fail the change.
    expect(c).toMatchObject({ state: "awaiting_payment", failure: null, stripe_session_id: null });
    expect(c.checkout_last_error).toMatch(/^not-sent/);
    expect(await alerts()).toEqual([]);
  });

  it("drizzle/0025: an attempt is an id and a time together, only with a persisted intent", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    const violated = async (sql: string) => {
      try {
        await q(sql);
        return null;
      } catch (e: any) {
        return /violates check constraint "([^"]+)"/.exec(e.message)?.[1] ?? e.message;
      }
    };
    expect(await violated(`UPDATE method_changes SET checkout_attempt = gen_random_uuid()`)).toBe("method_changes_checkout_attempt_check");
    expect(await violated(`UPDATE method_changes SET checkout_attempted_at = now()`)).toBe("method_changes_checkout_attempt_check");
    expect(await violated(`UPDATE method_changes SET checkout_attempt = gen_random_uuid(), checkout_attempted_at = now()`)).toBe(
      "method_changes_checkout_attempt_check"
    );
    expect(
      await violated(`UPDATE method_changes SET checkout_intent = '{}'::jsonb, checkout_requested_at = now(), checkout_attempt = gen_random_uuid(), checkout_attempted_at = now()`)
    ).toBeNull();
  });
});

/** A paid exchange (its Stripe charge rises 3000 → 3500): a pay link. */
function changeableableSelfPaid() {
  return changeableSelf(q, ORDER, { paid: true });
}

describe("R1-A10: the pay link's creation is held to the caller's deadline", () => {
  it("the reconcile's create carries what is left of its deadline as the call's timeout, with no network retries", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    const deadline = Date.now() + 10_000;
    const { reconcilePayLinks } = await import("@/lib/methodChange/payment");
    expect(await reconcilePayLinks(vid, { deadline })).toMatchObject({ attached: [CHANGE] });
    expect(stripe.calls).toHaveLength(1);
    expect(stripe.calls[0].options).toMatchObject({ maxNetworkRetries: 0, idempotencyKey: expect.any(String) });
    expect(stripe.calls[0].options.timeout).toBeGreaterThan(0);
    expect(stripe.calls[0].options.timeout).toBeLessThanOrEqual(10_000);
  });

  it("a deadline already spent: nothing recorded, nothing sent", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    const { attachPayLink } = await import("@/lib/methodChange/payment");
    const { StripeBudgetExhausted } = await import("@/lib/server/checkoutSettlement");
    await expect(attachPayLink(vid(ORDER), await change(), { deadline: Date.now() - 1 })).rejects.toBeInstanceOf(StripeBudgetExhausted);
    expect(stripe.calls).toEqual([]);
    expect(await change()).toMatchObject({ state: "awaiting_payment", stripe_session_id: null, checkout_attempt: null, checkout_ambiguous_at: null });
  });

  it("spent after the attempt was recorded: the attempt's outcome is not-sent (the change keeps awaiting payment, never ambiguous), nothing sent", async () => {
    const { submissionId } = await changeableableSelfPaid();
    await requestPayLink(submissionId, CHANGE, false);
    const { attachPayLink } = await import("@/lib/methodChange/payment");
    const { StripeBudgetExhausted } = await import("@/lib/server/checkoutSettlement");
    const base = Date.now();
    let clock: { mockRestore(): void } | null = null;
    // Before the attempt the deadline has time left; once it is recorded, the clock is past it.
    dies.afterAttempt = () => {
      clock = vi.spyOn(Date, "now").mockImplementation(() => base + 60_000);
    };
    try {
      await expect(attachPayLink(vid(ORDER), await change(), { deadline: base + 5_000 })).rejects.toBeInstanceOf(StripeBudgetExhausted);
    } finally {
      dies.afterAttempt = null;
      (clock as { mockRestore(): void } | null)?.mockRestore();
    }
    expect(stripe.calls).toEqual([]);
    const c = await change();
    expect(c).toMatchObject({ state: "awaiting_payment", stripe_session_id: null, checkout_attempt: null, checkout_ambiguous_at: null });
    expect(String(c.checkout_last_error)).toMatch(/^not-sent: /);
    // The next run creates it.
    expect(await reconcile()).toMatchObject({ attached: [CHANGE] });
  });
});

