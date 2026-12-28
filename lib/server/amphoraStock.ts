import "server-only";
// The ONE reader of Amphora's stock (FX plan rev 2, §#2). Amphora is the
// warehouse: what it can ship is the truth; Shopify's `inventoryQuantity` is a
// mirror and a display hint only (decision 2).
//
// Source: Company API v1.15.0 `GET /inventory/{company_id}` → InventoryLevels
// (company-api-live.yaml :301-353, :5232-5286). `{company_id}` is the tenant
// the existing client puts in its paths (lib/server/amphora.ts); here it sits
// after `/inventory/`, so the URL is built here, with the same key and header.
// One call returns the whole catalogue; the spec has no pagination.
//
// What counts: exactly the rows at the warehouse that ships Shopify orders
// (`SHOPIFY_WAREHOUSE_ID`, decision 1) whose `product_type` is ITEM; the count
// is `available_quantity` ("stock available to place new orders"). Reserved,
// pending and committed never count.
//
// Identity: variant → SKU through Shopify (`getVariantSkusByIds`; Amphora SKU
// == Shopify variant SKU). Validated, not trusted: each SKU needed must be on
// EXACTLY one row at that warehouse.
//
// Unreadable is a value (`{ ok: false, failure }`), never 0 and never "enough":
// a closed `StockFailure` (lib/stockCoverage.ts) carrying the variant or SKU it
// concerns and safe status metadata only (review F9). An error's message or
// response body can carry customer details, so it goes to the log here and
// never into the value.
import axios from "axios";
import { getVariantSkusByIds } from "@/db/queries";
import { variantGid } from "@/lib/shopifyIds";
import type { StockFailure, StockRead, StockRow } from "@/lib/stockCoverage";
import { amphoraEnv, ServiceNotConfigured, type AmphoraEnv } from "./serviceEnv";
import { describeError } from "@/lib/describeError";
import { safeErrorOf } from "./safeError";
import { BudgetExhausted, deadlineCut, type Budget, type CallTimeout } from "@/lib/budget";

/**
 * Decision 1 (Santi, 2026-11-26): the one Amphora warehouse that ships
 * Shopify orders. Live read that day: all 353 rows of `GET /inventory/
 * Shameless` are at location "10". Explicit config, never inferred.
 */
export const SHOPIFY_WAREHOUSE_ID = "10";

const numericOf = (gid: string) => gid.replace(/^gid:\/\/shopify\/ProductVariant\//, "");

async function inventoryAtWarehouse(budget?: Budget): Promise<{ ok: true; rows: any[] } | { ok: false; failure: StockFailure }> {
  let timeout: CallTimeout | undefined;
  try {
    timeout = budget?.timeoutFor("an Amphora stock read");
  } catch (error) {
    if (error instanceof BudgetExhausted) return { ok: false, failure: { kind: "budget-exhausted" } };
    throw error;
  }
  let cfg: AmphoraEnv;
  try {
    cfg = amphoraEnv();
  } catch (error) {
    // Nothing read: the send waits, back to pending, like any unreadable stock (A1).
    if (error instanceof ServiceNotConfigured) return { ok: false, failure: { kind: "amphora-not-configured" } };
    throw error;
  }
  try {
    const res = await axios.get(`${cfg.base}/inventory/${encodeURIComponent(cfg.tenant)}`, {
      params: { warehouses: SHOPIFY_WAREHOUSE_ID, shop_name: cfg.shopName },
      headers: { "x-api-key": cfg.apiKey, Accept: "application/json" },
      ...(timeout !== undefined ? { timeout: timeout.ms } : {}),
    });
    const levels = res.data?.inventory_levels;
    if (!Array.isArray(levels)) return { ok: false, failure: { kind: "amphora-body" } };
    return { ok: true, rows: levels.filter((row) => String(row?.location_id) === SHOPIFY_WAREHOUSE_ID) };
  } catch (error: any) {
    // D8-A: a read the caller's own deadline cut is the budget's, not Amphora's.
    if (deadlineCut(timeout, error, "an Amphora stock read")) return { ok: false, failure: { kind: "budget-exhausted" } };
    // The detail (which may hold a response body) is logged, never returned.
    console.error("[amphora-stock] inventory read failed:", describeError(error));
    if (error?.response?.status) return { ok: false, failure: { kind: "amphora-http", status: Number(error.response.status) } };
    return { ok: false, failure: { kind: "amphora-transport", class: safeErrorOf("amphora-stock", error).class } };
  }
}

/**
 * Stock for the variants `need` asks about, and the SKU of every variant in
 * `need` and `demand`. `demand` is other customers' open exchange lines:
 * their SKUs must be known (an unmapped one is unattributable demand, so the
 * read fails closed), but only the SKUs `need` asks for are checked at Amphora
 * — demand on any other SKU cannot change this answer.
 */
export async function readAvailable(
  need: readonly string[],
  demand: readonly string[] = [],
  /** F4-3 R2-9: the caller's Budget; spent → unreadable `budget-exhausted` (a wait, nothing decided). */
  budget?: Budget
): Promise<StockRead> {
  const gids: string[] = [];
  for (const id of [...need, ...demand]) {
    const gid = variantGid(id);
    if (!gid) return { ok: false, failure: { kind: "bad-variant", variant: String(id) } };
    gids.push(gid);
  }
  const unique = Array.from(new Set(gids));

  let skus: Record<string, string>;
  try {
    skus = unique.length ? await getVariantSkusByIds(unique, budget) : {};
  } catch (error: any) {
    if (error instanceof BudgetExhausted) return { ok: false, failure: { kind: "budget-exhausted" } };
    console.error("[amphora-stock] variant SKU read failed:", describeError(error));
    const safe = safeErrorOf("shopify-skus", error);
    return { ok: false, failure: { kind: "shopify-skus", class: safe.class, status: safe.status } };
  }
  const skuOf = new Map<string, string>();
  for (const gid of unique) {
    const sku = skus[numericOf(gid)];
    if (!sku) return { ok: false, failure: { kind: "no-sku", variant: gid } };
    skuOf.set(gid, sku);
  }

  const needed = Array.from(new Set(need.map((id) => skuOf.get(variantGid(id)!)!)));
  if (needed.length === 0) return { ok: true, bySku: new Map(), skuOf };

  const inventory = await inventoryAtWarehouse(budget);
  if (!inventory.ok) return inventory;

  const bySku = new Map<string, StockRow>();
  for (const sku of needed) {
    const rows = inventory.rows.filter((row) => row?.sku === sku);
    if (rows.length === 0) return { ok: false, failure: { kind: "not-at-amphora", sku } };
    if (rows.length > 1) return { ok: false, failure: { kind: "ambiguous", sku } };
    const [row] = rows;
    if (row.product_type !== "ITEM") return { ok: false, failure: { kind: "not-item", sku } };
    const available = row.available_quantity;
    if (!Number.isInteger(available) || available < 0) return { ok: false, failure: { kind: "bad-count", sku } };
    bySku.set(sku, { productId: String(row.product_id), locationId: String(row.location_id), available });
  }
  return { ok: true, bySku, skuOf };
}
