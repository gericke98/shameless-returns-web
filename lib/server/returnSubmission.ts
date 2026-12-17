import "server-only";
// Order writes the submit path makes before and after checkout. Each takes a
// `VerifiedOrderId` (F1 spec §1): the customer's submit handler (portal
// session) and the Stripe webhook (signature) are their only callers.
import { eq } from "drizzle-orm";
import db, { writeDb } from "@/db/drizzle";
import { orders } from "@/db/schema";
import { emailLocale } from "@/lib/i18n";
import { requestLocale } from "@/lib/i18n/server";
import type { NewReturnMethod } from "@/lib/returnMethods";
import { alertOps } from "./opsAlert";
import { createShippingLabel } from "./shipping";
import { createInternationalReturn } from "./amphoraReturn";
import type { VerifiedOrderId } from "./identity";
import { describeError, describeErrorWithStack } from "@/lib/describeError";

/**
 * Route the physical return of a NEW, free submission. Two lanes:
 *  1. AMPHORA  → international collection (gated by
 *     AMPHORA_INTL_RETURNS_ENABLED).
 *  2. CORREOS  → Spain, or the flag off.
 *
 * SELF is not a lane a new return can take (withdrawn 17 Dec 2026). A paid
 * SELF checkout opened before then is booked by the Stripe webhook, which
 * calls `createSelfBookedReturn` itself.
 *
 * Returns an HTTP-style status (200 = success) in every case, so the lanes
 * are interchangeable to the caller.
 *
 * There was a further lane here once: Sendcloud pre-paid drop-off labels for
 * the EU, taking priority over Amphora. It is gone, along with its module.
 * Amphora already covers every international destination, and the
 * return-method screen tells international customers their parcel will be
 * collected — which a drop-off label would have contradicted for EU orders.
 */
export async function createReturnShipment(id: VerifiedOrderId, method: NewReturnMethod): Promise<number> {
  if (method === "AMPHORA") return createInternationalReturn(id);
  return createShippingLabel(id);
}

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
 * `readEmailLocale`, which falls back to "es" for a null column.
 */
export async function persistOrderLocale(id: VerifiedOrderId) {
  try {
    // Emails are Spanish or English only: a customer who used the portal in
    // German, Italian, Dutch or French gets them in English.
    const locale = emailLocale(await requestLocale());
    await writeDb(id).update(orders).set({ locale }).where(eq(orders.id, id));
  } catch (error) {
    console.error(`Failed to persist locale for order ${id}:`, describeErrorWithStack(error));
  }
}

/**
 * Write a new return's lane onto the order. The agreed lane lives on the
 * submission (createStripeUrl saves it, and the Stripe webhook books from it);
 * this is the order-level copy that order-scoped readers use (the crons, the
 * ops panels, cancellation).
 *
 * Must run BEFORE `createStripeUrl` — that call reads the order through the
 * request-scoped `cache()`d `getOrderById`, so a later write would be invisible
 * to the free path's own read.
 *
 * Not swallowed silently: ops hears about a failed write. Reports whether it
 * landed.
 */
export async function persistReturnMethod(id: VerifiedOrderId, method: NewReturnMethod): Promise<boolean> {
  try {
    await writeDb(id).update(orders).set({ returnMethod: method }).where(eq(orders.id, id));
    return true;
  } catch (error) {
    await alertOps(
      `[returns] RETURN METHOD NOT PERSISTED — order ${id}`,
      [
        `The return lane (${method}) could not be written to the order.`,
        ``,
        `Order:   ${id}`,
        `Failure: ${describeError(error)}`,
        ``,
        `The submit carried on: the submission records the agreed lane and the`,
        `booking follows it. Order-level readers (crons, ops panels, cancel)`,
        `read this column, so check it matches the submission's lane.`,
      ].join("\n")
    );
    return false;
  }
}
