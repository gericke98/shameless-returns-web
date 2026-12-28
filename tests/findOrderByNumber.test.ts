import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// scripts/extend-window.ts records a decision against a Shopify order id. The
// id comes from the ONE order whose name is exactly "#<number>" — never a
// search's first hit (Codex review of drizzle/0038, finding 1).

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: {} }))()));

let nodes: Array<{ id: string; name: string }> = [];
const sent: any[] = [];

beforeEach(() => {
  vi.stubEnv("SHOPIFY_SHOP_URL", "https://example.myshopify.com");
  vi.stubEnv("SHOPIFY_ADMIN_TOKEN", "shpat_test");
  sent.length = 0;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ data: { orders: { nodes } } }), { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("findOrderByNumber", () => {
  const find = async (n: string) => (await import("@/db/queries")).findOrderByNumber(n);

  it("returns the id of the order named exactly #<number>, searched by name across every status", async () => {
    nodes = [{ id: "gid://shopify/Order/6801", name: "#314741" }];
    expect(await find("314741")).toEqual({ id: "6801", name: "314741" });
    expect(sent[0].variables).toEqual({ q: "name:#314741" });
  });

  it("ignores hits whose name is not exactly that number", async () => {
    nodes = [{ id: "gid://shopify/Order/1", name: "#3147410" }, { id: "gid://shopify/Order/6801", name: "#314741" }];
    expect((await find("314741")).id).toBe("6801");
  });

  it("refuses when no order, or more than one, carries that name", async () => {
    nodes = [{ id: "gid://shopify/Order/1", name: "#999" }];
    await expect(find("314741")).rejects.toThrow(/0 orders are named #314741/);
    nodes = [{ id: "gid://shopify/Order/1", name: "#314741" }, { id: "gid://shopify/Order/2", name: "#314741" }];
    await expect(find("314741")).rejects.toThrow(/2 orders are named #314741/);
  });

  it("refuses a number that is not digits, before asking Shopify", async () => {
    await expect(find("#314741")).rejects.toThrow(/not an order number/);
    expect(sent).toHaveLength(0);
  });
});
