import { beforeEach, describe, expect, it, vi } from "vitest";
import { Budget } from "@/lib/budget";

// F4-3 R2-9: the stock read inside admission and the exchange send asks the
// caller's Budget before each of its two calls (Shopify SKUs, Amphora
// inventory). Spent → unreadable `budget-exhausted` (a wait: nothing
// decided); otherwise each call's timeout is the budget's share.

vi.mock("server-only", () => ({}));
const clock = vi.hoisted(() => ({ t: 0, skuReadCost: 0 }));
const calls = vi.hoisted(() => ({ skus: [] as unknown[], inventory: [] as any[] }));
vi.mock("@/db/queries", () => ({
  getVariantSkusByIds: async (ids: string[], budget?: Budget) => {
    budget?.call("a Shopify SKU read");
    calls.skus.push(ids);
    clock.t += clock.skuReadCost;
    return Object.fromEntries(ids.map((gid) => [gid.replace(/^gid:\/\/shopify\/ProductVariant\//, ""), `SKU-${gid.slice(-2)}`]));
  },
}));
vi.mock("axios", () => ({
  default: {
    get: async (_url: string, config: any) => {
      calls.inventory.push(config);
      return { data: { inventory_levels: [{ location_id: 10, sku: "SKU-11", product_type: "ITEM", available_quantity: 3, product_id: "p" }] } };
    },
  },
}));

const V = "gid://shopify/ProductVariant/11";
const budget = (ms: number) => Budget.of(ms, () => clock.t);
const read = async (b: Budget) => (await import("@/lib/server/amphoraStock")).readAvailable([V], [], b);

beforeEach(() => {
  clock.t = 0;
  clock.skuReadCost = 0;
  calls.skus = [];
  calls.inventory = [];
  process.env.AMPHORA_API_KEY = "k";
  process.env.AMPHORA_TENANT_ID = "Shameless";
});

describe("readAvailable under the Budget", () => {
  it("spent: budget-exhausted, nothing read", async () => {
    expect(await read(budget(0))).toEqual({ ok: false, failure: { kind: "budget-exhausted" } });
    expect(calls.skus).toEqual([]);
    expect(calls.inventory).toEqual([]);
  });

  it("spent DURING the SKU read: budget-exhausted, Amphora never asked", async () => {
    clock.skuReadCost = 5_000;
    expect(await read(budget(5_000))).toEqual({ ok: false, failure: { kind: "budget-exhausted" } });
    expect(calls.skus).toHaveLength(1);
    expect(calls.inventory).toEqual([]);
  });

  it("time left: the inventory read's timeout is the budget's share", async () => {
    clock.skuReadCost = 1_000;
    const out = await read(budget(4_000));
    expect(out.ok).toBe(true);
    expect(calls.inventory.map((c) => c.timeout)).toEqual([3_000]);
  });
});
