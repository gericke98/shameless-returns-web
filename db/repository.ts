import "server-only";
// NOT "use server": every export of such a module is a public endpoint.
import db, { writeDb } from "@/db/drizzle";
import { orders, productsOrder, returnSubmissions } from "@/db/schema";
import { OrderData, OrderLineItem } from "@/types";
import { eq } from "drizzle-orm";
import { formatOrderId } from "@/utils/order-utils";
import type { VerifiedOrderId } from "@/lib/server/identity";

/**
 * Checks if an order exists in the database
 *
 * @param orderId Order ID to check
 * @returns Boolean indicating if the order exists
 */
export async function orderExists(orderId: string): Promise<boolean> {
  const orderDB = await db.query.orders.findFirst({
    where: eq(orders.id, orderId),
  });

  return !!orderDB;
}

/**
 * Whether the customer already started a return for this order in the portal
 * (any submission row). Such a customer keeps access after the return window
 * closes — to add a tracking number, see the status or cancel — while a NEW
 * return is still refused at submit (lib/returnWindow.ts).
 */
export async function hasPortalReturn(orderId: string): Promise<boolean> {
  const row = await db.query.returnSubmissions.findFirst({
    where: eq(returnSubmissions.orderId, orderId),
    columns: { id: true },
  });
  return !!row;
}

/**
 * Saves order details to the database
 *
 * @param id The order's verified id (F1): the lookup just matched it
 * @param order Order data to save
 * @param exchangeOf Id of the original order this one replaces, or null when
 *   this is an ordinary order. See lib/replacementOrigin.ts.
 */
export async function saveOrderDetails(
  id: VerifiedOrderId,
  order: OrderData,
  exchangeOf: string | null = null
): Promise<void> {
  await writeDb(id).insert(orders).values({
    id,
    orderNumber: order.name,
    subtotal: Math.round(Number(order.subtotal_price) * 100) || 0,
    email: order.contact_email,
    shippingName: order.shipping_address.name,
    shippingAddress1: order.shipping_address.address1,
    shippingAddress2: order.shipping_address.address2 || "",
    shippingZip: order.shipping_address.zip,
    shippingCity: order.shipping_address.city,
    // International addresses often have no province (null); the column is NOT
    // NULL, so default to "" like the other optional fields. Spain always has one.
    shippingProvince: order.shipping_address.province || "",
    shippingCountry: order.shipping_address.country,
    shippingPhone: order.shipping_address.phone || "",
    exchangeOf,
  });
}

/**
 * Saves order items to the database
 *
 * @param item Line item to save
 * @param orderId Order ID to associate with the item
 * @param wasChanged Whether the item was changed
 * @param priceWithDiscount Price with discount applied
 */
export async function saveOrderItem(
  item: OrderLineItem,
  orderId: VerifiedOrderId,
  wasChanged: boolean,
  priceWithDiscount: number
): Promise<void> {
  await writeDb(orderId).insert(productsOrder).values({
    lineItemId: formatOrderId(item.id),
    orderId,
    productId: formatOrderId(item.product_id),
    title: item.title,
    variant_title: item.variant_title || "",
    variant_id: formatOrderId(item.variant_id),
    price: priceWithDiscount.toString(),
    quantity: item.quantity,
    changed: false,
    confirmed: wasChanged,
    credit: false,
  });
}

/**
 * Gets an order by ID
 *
 * @param orderId Order ID to get
 * @returns Order data or null if not found
 */
export async function getOrderById(orderId: string) {
  return db.query.orders.findFirst({
    where: eq(orders.id, orderId),
    with: {
      products: true,
    },
  });
}

/**
 * Gets order products by order ID
 *
 * @param orderId Order ID to get products for
 * @returns Array of order products
 */
export async function getOrderProductsById(orderId: string) {
  return db.query.productsOrder.findMany({
    where: eq(productsOrder.orderId, orderId),
  });
}
