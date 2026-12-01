import "server-only";
// The order write the submit path makes before checkout. It takes a
// `VerifiedOrderId` (F1 spec §1): the customer's submit handler (portal
// session) is its only caller.
import { cookies } from "next/headers";
import { eq } from "drizzle-orm";
import { writeDb } from "@/db/drizzle";
import { orders } from "@/db/schema";
import { LOCALE_COOKIE, readLocale } from "@/lib/i18n";
import type { VerifiedOrderId } from "./identity";
import { describeError, describeErrorWithStack } from "@/lib/describeError";

/**
 * Persist the language the customer is using, so the transactional email can be
 * sent in it later — possibly from a context that has no cookies (the Stripe
 * webhook is an inbound request from Stripe, not from the browser).
 *
 * This is the only place `orders.locale` is written. `setLocale` only sets the
 * cookie: it is public, and has no order to write to.
 *
 * Must run BEFORE `createStripeUrl`: that call loads the order through the
 * request-scoped `cache()`d `getOrderById`, so a later write would be invisible
 * to the free path's own read of the order.
 *
 * Best-effort — a failure here must not fail the return. Every read site uses
 * `readLocale`, which falls back to "es" for a null column.
 */
export async function persistOrderLocale(id: VerifiedOrderId) {
  try {
    const locale = readLocale((await cookies()).get(LOCALE_COOKIE)?.value);
    await writeDb(id).update(orders).set({ locale }).where(eq(orders.id, id));
  } catch (error) {
    console.error(`Failed to persist locale for order ${id}:`, describeErrorWithStack(error));
  }
}
