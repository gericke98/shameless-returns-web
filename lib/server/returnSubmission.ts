import "server-only";
// The language decision the submit path makes before checkout. It takes a
// `VerifiedOrderId` (F1 spec §1): the customer's submit handler (portal
// session) is its only caller.
import { eq } from "drizzle-orm";
import { writeDb } from "@/db/drizzle";
import { orders } from "@/db/schema";
import { emailLocale, type EmailLocale } from "@/lib/i18n";
import { requestLocale } from "@/lib/i18n/server";
import type { VerifiedOrderId } from "./identity";
import { describeErrorWithStack } from "@/lib/describeError";

/**
 * The language a NEW agreement's emails and Checkout lines are written in,
 * negotiated once from this request (the switcher's cookie, else the
 * browser's languages, else Spanish). Emails are Spanish or English only: a
 * customer who used the portal in German, Italian, Dutch or French gets them
 * in English.
 *
 * D11-A (plan 2026-12-16 Rev 3): the submit handler passes it into the
 * proposal insert, which stores it on the submission
 * (`return_submissions.email_locale`, drizzle/0030) — every later email of
 * that submission, delayed ones included, reads it from there. A replayed
 * command never negotiates again: it answers from what it stored.
 */
export async function agreementEmailLocale(): Promise<EmailLocale> {
  return emailLocale(await requestLocale());
}

/**
 * Also record that language on the order, as the order's DEFAULT only: the
 * census rule a historical or legacy row takes (lib/emailLanguage.ts
 * `orderRecordLanguage`). No email of an agreement made in the portal reads it.
 *
 * This is the only place `orders.locale` is written. `setLocale` only sets the
 * cookie: it is public, and has no order to write to.
 *
 * Best-effort — a failure here must not fail the return: the agreement's own
 * language is stored with the agreement, not here.
 */
export async function persistOrderLocale(id: VerifiedOrderId, locale: EmailLocale) {
  try {
    await writeDb(id).update(orders).set({ locale }).where(eq(orders.id, id));
  } catch (error) {
    console.error(`Failed to persist locale for order ${id}:`, describeErrorWithStack(error));
  }
}
