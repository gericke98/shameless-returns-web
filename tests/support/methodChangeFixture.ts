// A SELF return a method change may act on, brought there by the REAL intent
// statements (lifecycleFixture: propose → accept), then moved to what the
// lifecycle and Shopify would have written: Shopify confirmed it (accepted),
// Amphora registered its parcel (`amphora_create` confirmed, the return id on
// the registration), the self-ship instructions sent.
//
//   free: a pure return of two garments, 8000 owed back — a collection
//         deducts its 500 return leg (Stripe charge 0 → 0).
//   paid: an exchange owing 3000 (Stripe charged 3000) — a collection raises
//         the charge to 3500: a 500 pay link.
import { expect } from "vitest";
import { propose, seedOrder } from "./lifecycleFixture";
import type { EmailLocale } from "@/lib/i18n";

type Q = (text: string, params?: any[]) => Promise<any[]>;

export const AMPHORA_RETURN = (orderId: string) => `RET ${orderId}5`;
export const AMPHORA_ORDER = (orderId: string) => `SHP ${orderId}`;

export async function changeableSelf(q: Q, orderId: string, opts: { paid?: boolean; emailLocale?: EmailLocale } = {}) {
  const { acceptFreeSubmission, attachStripeSession, acceptPaidSubmission } = await import("@/lib/server/submissionScope");
  await seedOrder(q, orderId);
  const sub = await propose(orderId, "SELF", opts.paid ?? false, opts.emailLocale ?? "es");
  if (opts.paid) {
    await attachStripeSession(sub, `cs_${orderId}`, "https://pay");
    const [{ stripe_charge_cents }] = await q(`SELECT stripe_charge_cents FROM return_submissions WHERE id = $1`, [sub.id]);
    const out = await acceptPaidSubmission(sub, {
      sessionId: `cs_${orderId}`,
      amountTotal: stripe_charge_cents,
      currency: "eur",
      paymentStatus: "paid",
      paymentIntent: `pi_${orderId}`,
    } as any);
    expect(out.kind).toBe("accepted");
  } else {
    expect(await acceptFreeSubmission(sub)).toBeTruthy();
  }
  await q(`UPDATE return_submissions SET state = 'accepted', accepted_at = now(), shopify_return_id = 'gid://shopify/Return/9' WHERE id = $1`, [sub.id]);
  await q(`UPDATE submission_lines SET submission_state = 'accepted' WHERE submission_id = $1`, [sub.id]);
  const [sh] = await q(`SELECT id, registration_id FROM return_shipments WHERE submission_id = $1`, [sub.id]);
  await q(`UPDATE parcel_registrations SET amphora_return_id = $2 WHERE id = $1`, [sh.registration_id, AMPHORA_RETURN(orderId)]);
  await q(
    `UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now(), request = '{}'::jsonb,
            generation = 0, outcome_at = now()
      WHERE shipment_id = $1 AND kind IN ('shopify_return', 'amphora_create', 'notify')`,
    [sh.id]
  );
  return { sub, submissionId: sub.id, shipmentId: String(sh.id), registrationId: String(sh.registration_id) };
}

/** Amphora's by-id answer for the fixture's return: PENDING, owned by the order. */
export const pendingRecord = (orderId: string, over: Record<string, unknown> = {}) => ({
  id: AMPHORA_RETURN(orderId),
  order_id: AMPHORA_ORDER(orderId),
  internal_status: "PENDING",
  external_id: null,
  name: `#${orderId}`,
  ...over,
});

/** A date `days` Europe/Madrid calendar days from today that is a weekday (moving forward past a weekend). */
export function weekdayIn(days: number, from = new Date()): string {
  const madrid = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" }).format(from);
  const d = new Date(`${madrid}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** The first weekday strictly after `date` (YYYY-MM-DD): a second date a test needs DIFFERENT from the first, whatever day it runs. */
export function weekdayAfter(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  do d.setUTCDate(d.getUTCDate() + 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

/** The next Saturday at least `days` ahead. */
export function saturdayIn(days: number, from = new Date()): string {
  const madrid = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" }).format(from);
  const d = new Date(`${madrid}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  while (d.getUTCDay() !== 6) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Exactly `days` ahead, whatever weekday (for the too-soon clauses: pick a day that is not a weekend). */
export function exactlyIn(days: number, from = new Date()): string {
  const madrid = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" }).format(from);
  const d = new Date(`${madrid}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
