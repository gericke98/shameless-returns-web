import { afterEach, describe, expect, it, vi } from "vitest";

// The auto-approve gate treats a status it cannot read as ineligible. That is
// only safe if this reader never invents one — a return Shopify does not return
// must be ABSENT from the map, not defaulted.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => ({ default: {} }))()));

const calls: any[] = [];
function mockFetch(payloads: any[]) {
  let i = 0;
  return vi.fn(async (_url: string, init: any) => {
    calls.push(JSON.parse(init.body));
    const payload = payloads[Math.min(i++, payloads.length - 1)];
    return { ok: true, json: async () => payload } as any;
  });
}

afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
});

async function subject() {
  process.env.SHOPIFY_SHOP_URL = "https://shop.test";
  process.env.SHOPIFY_ADMIN_TOKEN = "token";
  return (await import("@/db/queries")).getReturnStatusesByIds;
}

describe("getReturnStatusesByIds", () => {
  it("maps each return gid to its status", async () => {
    vi.stubGlobal("fetch", mockFetch([{ data: { nodes: [
      { id: "gid://shopify/Return/1", status: "OPEN" },
      { id: "gid://shopify/Return/2", status: "CLOSED" },
    ] } }]));

    const get = await subject();
    expect(await get(["gid://shopify/Return/1", "gid://shopify/Return/2"])).toEqual({
      "gid://shopify/Return/1": "OPEN",
      "gid://shopify/Return/2": "CLOSED",
    });
  });

  it("omits a return Shopify did not return, rather than defaulting it", async () => {
    vi.stubGlobal("fetch", mockFetch([{ data: { nodes: [null] } }]));

    const get = await subject();
    expect(await get(["gid://shopify/Return/404"])).toEqual({});
  });

  it("makes no network call for an empty list", async () => {
    const fetchMock = mockFetch([]);
    vi.stubGlobal("fetch", fetchMock);

    const get = await subject();
    expect(await get([])).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("de-duplicates ids before asking", async () => {
    vi.stubGlobal("fetch", mockFetch([{ data: { nodes: [{ id: "gid://shopify/Return/1", status: "OPEN" }] } }]));

    const get = await subject();
    await get(["gid://shopify/Return/1", "gid://shopify/Return/1"]);
    expect(calls[0].variables.ids).toEqual(["gid://shopify/Return/1"]);
  });

  it("batches beyond 40 ids into separate requests", async () => {
    const ids = Array.from({ length: 41 }, (_, i) => `gid://shopify/Return/${i}`);
    vi.stubGlobal("fetch", mockFetch([{ data: { nodes: [] } }]));

    const get = await subject();
    await get(ids);
    expect(calls).toHaveLength(2);
    expect(calls[0].variables.ids).toHaveLength(40);
    expect(calls[1].variables.ids).toHaveLength(1);
  });

  it("throws rather than returning a partial map when Shopify errors", async () => {
    // A partial map reads to the gate as "unreadable", which is safe — but a
    // silent partial across a 25-line run hides a broken integration. Loud.
    vi.stubGlobal("fetch", mockFetch([{ errors: [{ message: "Throttled" }] }]));

    const get = await subject();
    await expect(get(["gid://shopify/Return/1"])).rejects.toThrow();
  });
});

describe("D8-A: mid-pagination, the route's deadline is the budget's, not Shopify's", () => {
  const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

  it("a page the deadline aborts throws BudgetExhausted — after the pages before it answered", async () => {
    const { Budget, BudgetExhausted } = await import("@/lib/budget");
    let t = 0;
    const budget = Budget.of(20_000, () => t);
    let page = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      page += 1;
      if (page === 1) {
        t = 12_000; // 8 s left: the second page's timeout is the route's deadline, not the 10 s call cap
        return { ok: true, json: async () => ({ data: { nodes: [] } }) } as any;
      }
      t = 20_000; // ...and it ran into it
      throw timeout();
    }));
    const ids = Array.from({ length: 41 }, (_, i) => `gid://shopify/Return/${i}`);
    await expect((await subject())(ids, budget)).rejects.toBeInstanceOf(BudgetExhausted);
    expect(page).toBe(2);
  });

  it("an abort under the 10 s call cap, with time left, is the provider's (rethrown as it was), and a spent budget asks nothing", async () => {
    const { Budget, BudgetExhausted } = await import("@/lib/budget");
    const fetch = vi.fn(async () => {
      throw timeout();
    });
    vi.stubGlobal("fetch", fetch);
    const failed = (await subject())(["gid://shopify/Return/1"], Budget.of(60_000));
    await expect(failed).rejects.toThrow(/aborted/);
    await expect((await subject())(["gid://shopify/Return/1"], Budget.of(60_000))).rejects.not.toBeInstanceOf(BudgetExhausted);
    fetch.mockClear();
    await expect((await subject())(["gid://shopify/Return/1"], Budget.of(0))).rejects.toBeInstanceOf(BudgetExhausted);
    expect(fetch).not.toHaveBeenCalled();
  });
});
