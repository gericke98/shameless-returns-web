import "server-only";
// Which language this request renders in — the one place it is decided.
//
// Order (plan 2026-12-08-portal-locales §2, Next.js i18n guide):
//   1. the customer's own choice (the switcher's cookie), if it is a language we serve;
//   2. otherwise the browser's languages (`Accept-Language`), matched against ours;
//   3. otherwise Spanish.
import { cookies, headers } from "next/headers";
import Negotiator from "negotiator";
import { match } from "@formatjs/intl-localematcher";
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  PORTAL_LOCALES,
  parsePortalLocale,
  type PortalLocale,
} from ".";

/** Pure: the locale for a cookie value and an Accept-Language header. */
export function resolvePortalLocale(
  cookieValue: string | null | undefined,
  acceptLanguage: string | null | undefined
): PortalLocale {
  const chosen = parsePortalLocale(cookieValue);
  if (chosen) return chosen;
  const languages = new Negotiator({ headers: { "accept-language": acceptLanguage ?? "" } }).languages();
  // Negotiator returns ["*"] for an absent header; the matcher needs real tags.
  const requested = languages.filter((l) => l !== "*");
  if (requested.length === 0) return DEFAULT_LOCALE;
  try {
    return match(requested, PORTAL_LOCALES as unknown as string[], DEFAULT_LOCALE) as PortalLocale;
  } catch {
    // A malformed tag in the header (RangeError from Intl) is the browser's
    // problem, not the customer's: render the default.
    return DEFAULT_LOCALE;
  }
}

/** The locale this request renders in. */
export async function requestLocale(): Promise<PortalLocale> {
  const [jar, h] = await Promise.all([cookies(), headers()]);
  return resolvePortalLocale(jar.get(LOCALE_COOKIE)?.value, h.get("accept-language"));
}
