// F4 cutover D11-A (plan 2026-12-16 Rev 3; drizzle/0030): the language of a
// customer's email is its OWNER's stored decision, never the order's current
// `orders.locale` and never a reader's fallback.
//
//   - a submission's emails and Checkout lines: `return_submissions.email_locale`,
//     written by the insert that saves its agreement (negotiated from the
//     customer's request, `request`), or by the census for a historical or
//     legacy submission;
//   - a parcel's emails (milestones, incidents, collection booked, the label
//     resend): `parcel_registrations.email_locale`, decided when the parcel is
//     created — copied from its one lifecycle submission (`submission`), kept
//     by a reissue, or taken by the census for a legacy parcel. A parcel may
//     carry several submissions; it never derives a language from them.
//
// The census (`order-record` / `no-record`): the order's stored language, the
// one every email of that order has been sent in until now; Spanish, recorded
// as `no-record`, when the order stores none. `orders.locale` is read for
// nothing else: it stays only as that default.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { EMAIL_LOCALES, type EmailLocale } from "@/lib/i18n";

export type SubmissionLanguageBasis = "request" | "order-record" | "no-record";
export type RegistrationLanguageBasis = "submission" | "order-record" | "no-record";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/**
 * A stored language column as an `EmailLocale`. The columns are NOT NULL and
 * CHECKed (drizzle/0030), so anything else is a broken invariant: it throws,
 * it is never defaulted.
 */
export function storedEmailLocale(value: unknown, owner: string): EmailLocale {
  if (typeof value === "string" && (EMAIL_LOCALES as readonly string[]).includes(value)) return value as EmailLocale;
  throw new Error(`${owner} has no stored email language (${JSON.stringify(value)})`);
}

/**
 * The census rule as SQL over an order id: the order's stored language and
 * `order-record`, or `es` and `no-record` when it stores none. Used by the
 * inserts of historical rows (legacy submissions and parcels); drizzle/0030
 * applies the same rule to every row that existed before it.
 */
export function orderRecordLanguage(orderId: SQL): { locale: SQL; basis: SQL } {
  const recorded = sql`(SELECT o.locale FROM orders o WHERE o.id = ${orderId} AND o.locale IN ('es', 'en'))`;
  return {
    locale: sql`COALESCE(${recorded}, 'es')`,
    basis: sql`CASE WHEN ${recorded} IS NULL THEN 'no-record' ELSE 'order-record' END`,
  };
}

/** The submission's stored email language; null when the submission is not this order's. */
export async function submissionEmailLocale(orderId: string, submissionId: string): Promise<EmailLocale | null> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT email_locale FROM return_submissions WHERE id = ${submissionId}::uuid AND order_id = ${orderId}`)
  );
  return row ? storedEmailLocale(row.email_locale, `submission ${submissionId}`) : null;
}

/** The parcel's stored email language; null when the parcel is not this order's. */
export async function registrationEmailLocale(orderId: string, registrationId: string): Promise<EmailLocale | null> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT email_locale FROM parcel_registrations WHERE id = ${registrationId}::uuid AND order_id = ${orderId}`)
  );
  return row ? storedEmailLocale(row.email_locale, `parcel ${registrationId}`) : null;
}
