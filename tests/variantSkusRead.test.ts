import { afterEach, describe, expect, it, vi } from "vitest";

// Rev 5 code review (P1-5): the SKU read's typed outcome comes from WHERE the
// failure happened (fetch or the body read), never from an error's wording,
// and no provider text crosses into the error.

vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: {} }))()));

afterEach(() => {
  vi.unstubAllGlobals();
});

async function read(ids: string[]) {
  process.env.SHOPIFY_SHOP_URL = "https://shop.test";
  process.env.SHOPIFY_ADMIN_TOKEN = "token";
  return (await import("@/lib/lifecycle/variantSkus")).readVariantSkus(ids);
}
const answer = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) }) as any;

describe("readVariantSkus (typed transport)", () => {
  it("a fetch that throws ANY error — whatever its message — is unreadable, by the error's name only", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("socket hang up: secret-host.internal"); }));
    expect(await read(["1"])).toEqual({ ok: false, error: "variantSkus: no answer (TypeError)" });
  });

  it("a body read that fails mid-stream is unreadable, never a thrown pass", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200, text: async () => { throw new TypeError("terminated"); } }) as any));
    expect(await read(["1"])).toEqual({ ok: false, error: "variantSkus: no answer (TypeError)" });
  });

  it("GraphQL errors report their codes, never their messages", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(200, { errors: [{ message: "Throttled for shop secret", extensions: { code: "THROTTLED" } }] })));
    expect(await read(["1"])).toEqual({ ok: false, error: "variantSkus: GraphQL errors (THROTTLED)" });
  });

  it("an id that is no variant id is unreadable, not absent (nothing is asked)", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await read(["1", ""])).toEqual({ ok: false, error: "variantSkus: 1 id(s) are not variant ids" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("an authoritative answer: a SKU, and a variant without one absent", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(200, { data: { nodes: [
      { id: "gid://shopify/ProductVariant/1", sku: "A" },
      { id: "gid://shopify/ProductVariant/2", sku: "" },
    ] } })));
    expect(await read(["1", "gid://shopify/ProductVariant/2"])).toEqual({ ok: true, skus: { "1": "A" } });
  });

  it("missing configuration still throws (it is not the provider's answer)", async () => {
    vi.stubGlobal("fetch", vi.fn());
    delete process.env.SHOPIFY_ADMIN_TOKEN;
    const { readVariantSkus } = await import("@/lib/lifecycle/variantSkus");
    await expect(readVariantSkus(["1"])).rejects.toThrow();
  });
});
