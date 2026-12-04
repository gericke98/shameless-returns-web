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

vi.mock("next/headers", () => ({
  cookies: () => ({ get: (name: string) => (name === "locale" ? { name, value: "en" } : undefined) }),
}));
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
