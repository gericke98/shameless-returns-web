import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Budget, timedOut } from "@/lib/budget";

// F4 cutover D8-A: the stock read (lib/server/amphoraStock.ts readAvailable)
// makes two budgeted calls — Shopify's SKUs (fetch + AbortSignal.timeout) and
// Amphora's inventory (axios `timeout`). Each is judged by the ONE time-out
// classifier (lib/budget.ts timedOut / deadlineCut): a call the caller's own
// deadline cut is `budget-exhausted` (a wait, nothing decided); a time-out at
// the 10 s per-call cap with deadline left stays the provider's failure.
// The real getVariantSkusByIds and the real reader; mocked: global fetch
// (Shopify) and axios.get (Amphora).

vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: {} }))()));

const amphora = vi.hoisted(() => ({ get: null as null | ((config: any) => Promise<any>), calls: [] as any[] }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, get: async (_url: string, config: any) => (amphora.calls.push(config), amphora.get!(config)) } };
});

const V = "gid://shopify/ProductVariant/11";
const skuAnswer = { data: { nodes: [{ id: V, sku: "SKU-11" }] } };
const inventory = { data: { inventory_levels: [{ location_id: 10, sku: "SKU-11", product_type: "ITEM", available_quantity: 3, product_id: "p" }] } };
const read = async (b: Budget) => (await import("@/lib/server/amphoraStock")).readAvailable([V], [], b);

/** Shopify answering at once. */
const shopifyAnswers = () => vi.fn(async () => ({ ok: true, json: async () => skuAnswer }) as any);
/** Shopify never answering: the request ends only when its signal fires, with the signal's own reason (a TimeoutError DOMException). */
const shopifyHangs = () =>
  vi.fn(
    (_url: string, init: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))
  );
/** Amphora never answering within axios's `timeout`: axios's own time-out error (lib/adapters/http.js createTimeoutError). */
async function amphoraTimesOut(config: any): Promise<never> {
  const { AxiosError } = (await vi.importActual<any>("axios")).default;
  await new Promise((r) => setTimeout(r, config.timeout));
  throw new AxiosError(`timeout of ${config.timeout}ms exceeded`, AxiosError.ECONNABORTED, config);
}

beforeEach(() => {
  process.env.SHOPIFY_SHOP_URL = "https://shop.test";
  process.env.SHOPIFY_ADMIN_TOKEN = "token";
  process.env.AMPHORA_API_KEY = "k";
  process.env.AMPHORA_TENANT_ID = "Shameless";
  amphora.calls = [];
  amphora.get = async () => inventory;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the stock read under the run's deadline (D8-A, one classifier)", () => {
  it("the deadline cuts the Shopify SKU call: budget-exhausted, never shopify-skus; Amphora never asked", async () => {
    vi.stubGlobal("fetch", shopifyHangs());
    expect(await read(Budget.of(40))).toEqual({ ok: false, failure: { kind: "budget-exhausted" } });
    expect(amphora.calls).toEqual([]);
  });

  it("the deadline cuts the Amphora inventory call: budget-exhausted, never amphora-transport", async () => {
    vi.stubGlobal("fetch", shopifyAnswers());
    amphora.get = amphoraTimesOut;
    expect(await read(Budget.of(80))).toEqual({ ok: false, failure: { kind: "budget-exhausted" } });
    expect(amphora.calls).toHaveLength(1);
    expect(amphora.calls[0].timeout).toBeLessThanOrEqual(80);
  });

  it("the 10 s per-call cap hit with deadline left: the provider's failure, at both calls", async () => {
    const clock = () => 0; // a minute left: every call's timeout is the 10 s cap
    const roomy = () => Budget.of(60_000, clock);

    // Amphora: its time-out under the cap is Amphora's.
    vi.stubGlobal("fetch", shopifyAnswers());
    amphora.get = async (config) => {
      expect(config.timeout).toBe(10_000);
      const { AxiosError } = (await vi.importActual<any>("axios")).default;
      throw new AxiosError("timeout of 10000ms exceeded", AxiosError.ECONNABORTED, config);
    };
    expect(await read(roomy())).toEqual({ ok: false, failure: { kind: "amphora-transport", class: "ECONNABORTED" } });

    // Shopify: its time-out under the cap is Shopify's.
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }));
    expect(await read(roomy())).toEqual({ ok: false, failure: { kind: "shopify-skus", class: "TimeoutError", status: null } });
  });
});

describe("timedOut — the one classifier, from typed fields only", () => {
  it("fetch's TimeoutError, axios's ECONNABORTED / ETIMEDOUT and its CanceledError are time-outs", () => {
    expect(timedOut(new DOMException("x", "TimeoutError"))).toBe(true);
    expect(timedOut(Object.assign(new Error("x"), { code: "ECONNABORTED" }))).toBe(true);
    expect(timedOut(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toBe(true);
    expect(timedOut(Object.assign(new Error("x"), { name: "CanceledError", code: "ERR_CANCELED" }))).toBe(true);
  });

  it("an answer is never a time-out, and neither is any other failure — whatever its message says", () => {
    expect(timedOut(Object.assign(new Error("timeout"), { code: "ECONNABORTED", response: { status: 504 } }))).toBe(false);
    expect(timedOut(new Error("timeout of 10000ms exceeded"))).toBe(false);
    expect(timedOut(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(false);
    expect(timedOut(null)).toBe(false);
  });
});
