import "server-only";
import { getOrderDeliveries } from "@/db/queries";
import { returnWindow, type WindowVerdict } from "@/lib/returnWindow";
import { readWindowExtension } from "@/lib/windowExtension";

/**
 * THE return window of a Shopify order at `now`: its deliveries (Shopify), any
 * campaign, and a person's extension (drizzle/0038). Every window check in the
 * portal goes through here, so an extension applies to the lookup and to the
 * submit alike. A failed read throws; the caller answers "try again".
 */
export async function orderReturnWindow(orderId: string | number, now: Date): Promise<WindowVerdict> {
  const [deliveries, extension] = await Promise.all([getOrderDeliveries(orderId), readWindowExtension(String(orderId))]);
  return returnWindow({ ...deliveries, extendedUntil: extension?.returnsUntil ?? null }, now);
}
