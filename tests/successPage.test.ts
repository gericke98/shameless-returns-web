import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { longDate } from "@/lib/emails";
import { dictionaries } from "@/lib/i18n";
import type { SuccessInput } from "@/lib/successPresentation";

// F4-2 §4 / R9: /success?submission=<id> reports what happened to THAT
// submission. Arriving here proves nothing (for #310185 on 2026-08-05 it
// proved the opposite of what it showed), so the page reads the submission —
// bound to the session's order — and says only what its data supports.

const currentOrderId = vi.fn();
const successInputOf = vi.fn();

// Locale pinned to English so the assertions read as prose, except where a
// test sets another one.
const request = { cookie: "en" as string | undefined, acceptLanguage: "" };
// Next 16.4.6: `cookies()` and `headers()` are both async (next/dist/docs
// …/04-functions/cookies.md, headers.md); lib/i18n/server.ts awaits both.
vi.mock("next/headers", () => ({
  headers: async () => new Headers(request.acceptLanguage ? { "accept-language": request.acceptLanguage } : {}),
  cookies: async () => ({
    get: (name: string) =>
      name === "locale" && request.cookie ? { name, value: request.cookie } : undefined,
  }),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/lib/orderAccess", () => ({ currentOrderId: () => currentOrderId() }));
vi.mock("@/lib/server/successRead", () => ({
  successInputOf: (order: string, id: string) => successInputOf(order, id),
}));

const t = dictionaries.en;
/** As React writes text into HTML. */
const esc = (s: string) => s.replaceAll("'", "&#x27;");
const ORDER = "13092191797574";
const SUB = "5b0c3f0e-7f7e-4a51-9a51-0d1f2c3b4a5d";

async function render(submission: string | null = SUB) {
  const { default: SuccessPage } = await import("@/app/success/page");
  return renderToStaticMarkup(await SuccessPage({ searchParams: Promise.resolve(submission === null ? {} : { submission }) }));
}
const confirmed = (kind: string, seq: number) => ({ kind, seq, state: "confirmed", resolution: null });
const input = (over: Partial<SuccessInput>): SuccessInput => ({
  state: "processing",
  method: "AMPHORA",
  effects: [confirmed("shopify_return", 1), confirmed("amphora_create", 2), { kind: "notify", seq: 3, state: "undispatched", resolution: null }],
  labelStored: false,
  tracking: null,
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  currentOrderId.mockResolvedValue(ORDER);
  request.cookie = "en";
  request.acceptLanguage = "";
});

describe("the success page", () => {
  it("reads the named submission for the session's order", async () => {
    successInputOf.mockResolvedValue(null);
    await render();
    expect(successInputOf).toHaveBeenCalledWith(ORDER, SUB);
  });

  it("cm-plan N1: a collection whose request is confirmed shows the confirmed date and the registration's tracking", async () => {
    successInputOf.mockResolvedValue(
      input({
        tracking: { locator: "JJD00026866036667489001", carrier: "DHP", carrierUrl: "https://clientesparcel.dhl.es/x" },
        collection: { state: "confirmed", confirmedDate: "2027-01-12" },
      })
    );
    const html = await render();
    expect(html).toContain(esc(t.success.collectionBookedFor.replace("{date}", longDate("en", "2027-01-12"))));
    expect(html).toContain("JJD00026866036667489001");
    expect(html).toContain("https://clientesparcel.dhl.es/x");
  });

  it("cm-plan N1: a collection whose date is not confirmed yet says it is being arranged — never 'booked'", async () => {
    successInputOf.mockResolvedValue(input({ collection: { state: "asked", confirmedDate: null } }));
    const html = await render();
    expect(html).toContain(esc(t.success.collectionRequested));
    expect(html).not.toContain(esc(t.success.collectionBookedFor.split("{date}")[0]));
  });

  it("a booking in progress shows the A1 processing copy", async () => {
    successInputOf.mockResolvedValue(input({ effects: [confirmed("shopify_return", 1), { kind: "amphora_create", seq: 2, state: "dispatched", resolution: null }] }));
    const html = await render();
    expect(html).toContain(esc(t.success.processing));
  });

  it("does NOT claim success when the submission failed, and offers the way back to the order", async () => {
    successInputOf.mockResolvedValue(input({ state: "failed" }));
    const html = await render();
    expect(html).toContain(t.error.title);
    expect(html).not.toContain(t.success.title);
    expect(html).toContain(`/${ORDER}`);
  });

  it("awaiting payment says the payment is pending", async () => {
    successInputOf.mockResolvedValue(input({ state: "awaiting_payment" }));
    expect(await render()).toContain(esc(t.success.paymentPending));
  });

  it("no session, no id, or an id that is not this order's: neutral copy, nothing read", async () => {
    currentOrderId.mockResolvedValue(null);
    expect(await render()).toContain(esc(t.success.body));
    expect(successInputOf).not.toHaveBeenCalled();

    currentOrderId.mockResolvedValue(ORDER);
    expect(await render(null)).toContain(esc(t.success.body));
    expect(successInputOf).not.toHaveBeenCalled();

    successInputOf.mockResolvedValue(null);
    const html = await render();
    expect(html).toContain(esc(t.success.body));
    expect(html).not.toContain(t.error.title);
  });
});

describe("the success page in the customer's portal language", () => {
  // The page speaks the language the customer used the portal in — NOT the
  // email language (orders.locale is es|en only): a German customer must not
  // drop to English right after checkout.
  it.each([
    ["de", ""],
    [undefined, "de-AT,de;q=0.9"],
  ])("speaks German (cookie %s, browser %s)", async (cookie, acceptLanguage) => {
    request.cookie = cookie;
    request.acceptLanguage = acceptLanguage;
    // F4's shape: a session with no readable submission renders the generic view.
    successInputOf.mockResolvedValue(null);

    const html = await render();

    expect(html).toContain(dictionaries.de.success.title);
    expect(html).not.toContain(dictionaries.en.success.title);
  });

  it("M13: a confirmed collection's date is written in German too (longDate in the portal locale, not the email language)", async () => {
    request.cookie = "de";
    successInputOf.mockResolvedValue(input({ collection: { state: "confirmed", confirmedDate: "2027-01-12" } }));

    const html = await render();

    const german = longDate("de", "2027-01-12");
    expect(german).toBe("Dienstag, 12. Januar");
    expect(html).toContain(esc(dictionaries.de.success.collectionBookedFor.replace("{date}", german)));
    expect(html).not.toContain(longDate("en", "2027-01-12"));
    expect(html).not.toContain(longDate("es", "2027-01-12"));
  });
});
