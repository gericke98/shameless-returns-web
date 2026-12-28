// The Amphora stock reader, mocked at its module boundary
// (`@/lib/server/amphoraStock`), the way other tests mock Shopify at
// lib/settlement/shopify.ts. Each variant gid is its own SKU; `stock.available`
// maps a SKU (= variant gid) to Amphora's `available_quantity`, `stock.failure`
// makes every read unreadable with that structured failure. Default: plenty
// of everything.
//
//   const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as StockFailure | null, reads: 0 }));
//   vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));
import type { StockFailure, StockRead } from "@/lib/stockCoverage";
import { variantGid } from "@/lib/shopifyIds";

export type StockWorld = { available: Record<string, number>; failure: StockFailure | null; reads: number };

export const PLENTY = 1000;

const WORLD_FIELDS: ReadonlySet<string> = new Set(["available", "failure", "reads"]);

/**
 * The world may carry ONLY the fields above (plan 2026-12-16 M5): a test that
 * sets a field this mock does not read (the pre-F9 `reason`, say) would
 * otherwise be answered "plenty" and pass for the wrong reason.
 */
function refuseUnknownFields(world: StockWorld): void {
  const unknown = Object.keys(world).filter((k) => !WORLD_FIELDS.has(k));
  if (unknown.length) throw new Error(`amphoraStockMock: unknown stock field(s) ${unknown.join(", ")}`);
}

export function amphoraStockModule(world: StockWorld) {
  refuseUnknownFields(world);
  return {
    SHOPIFY_WAREHOUSE_ID: "10",
    readAvailable: async (need: readonly string[], demand: readonly string[] = []): Promise<StockRead> => {
      refuseUnknownFields(world);
      world.reads++;
      if (world.failure) return { ok: false, failure: world.failure };
      const skuOf = new Map<string, string>();
      for (const id of [...need, ...demand]) {
        const gid = variantGid(id);
        if (!gid) return { ok: false, failure: { kind: "bad-variant", variant: String(id) } };
        skuOf.set(gid, gid);
      }
      const bySku = new Map(
        need.map((id) => {
          const sku = variantGid(id)!;
          return [sku, { productId: `p-${sku}`, locationId: "10", available: world.available[sku] ?? PLENTY }] as const;
        })
      );
      return { ok: true, bySku, skuOf };
    },
  };
}

export function resetStock(world: StockWorld) {
  world.available = {};
  world.failure = null;
  world.reads = 0;
}
