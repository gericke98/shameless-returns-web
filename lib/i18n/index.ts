import { es, type Dictionary } from "./es";
import { en } from "./en";
import { de } from "./de";
import { it } from "./it";
import { nl } from "./nl";
import { fr } from "./fr";

// Two languages, two types, on purpose (plan 2026-12-08-portal-locales):
//
// - PortalLocale is what the portal RENDERS in. The customer's browser
//   otherwise auto-translates a language it doesn't read, rewriting text nodes
//   React owns, and React crashes on the next update (facebook/react#11538,
//   closed won't-fix). Serving the customer's own language is the fix.
// - EmailLocale is what every email, Stripe line and cancel message is
//   written in: Spanish or English only. Each submission and parcel stores its
//   own (lib/emailLanguage.ts); `orders.locale` keeps only the order's default.
//
// The only bridge between them is `emailLocale()`. There is no plain `Locale`
// type, so code that sends something must say which one it means.
export const PORTAL_LOCALES = ["es", "en", "de", "it", "nl", "fr"] as const;
export type PortalLocale = (typeof PORTAL_LOCALES)[number];

export const EMAIL_LOCALES = ["es", "en"] as const;
export type EmailLocale = (typeof EMAIL_LOCALES)[number];

export type { Dictionary };

export const DEFAULT_LOCALE = "es" satisfies PortalLocale & EmailLocale;
export const LOCALE_COOKIE = "locale";

export const dictionaries: Record<PortalLocale, Dictionary> = { es, en, de, it, nl, fr };

/** Each language named in itself, for the switcher. */
export const LOCALE_NAMES: Record<PortalLocale, string> = {
  es: "Español",
  en: "English",
  de: "Deutsch",
  it: "Italiano",
  nl: "Nederlands",
  fr: "Français",
};

/** BCP 47 tag for Intl formatting in each portal language (money here, dates in lib/emails.ts `longDate`). */
export const INTL_TAG: Record<PortalLocale, string> = {
  es: "es-ES",
  // en-GB, not en-IE: the same euros ("€4.00"), and the date the approved English emails write ("Thursday 10 December", no comma; plan 2026-12-16 M9).
  en: "en-GB",
  de: "de-DE",
  it: "it-IT",
  nl: "nl-NL",
  fr: "fr-FR",
};

export function isPortalLocale(value: unknown): value is PortalLocale {
  return typeof value === "string" && (PORTAL_LOCALES as readonly string[]).includes(value);
}

/** An untrusted value (cookie) as a portal locale, or null if it is none. */
export function parsePortalLocale(value: string | null | undefined): PortalLocale | null {
  return isPortalLocale(value) ? value : null;
}

/** The language emails are sent in for a customer who used the portal in `locale`. */
export function emailLocale(locale: PortalLocale): EmailLocale {
  return locale === "es" ? "es" : "en";
}

/** An `orders.locale` value as an email locale ("es" when absent or junk). No
 *  email reads it: an email's language is its owner's (lib/emailLanguage.ts). */
export function readEmailLocale(value: string | null | undefined): EmailLocale {
  return value === "en" || value === "es" ? value : DEFAULT_LOCALE;
}

/**
 * The lookup form's state messages (F1 spec §2, `publicFormAction`): closed
 * i18n keys, never server-rendered text, so the browser renders them in the
 * customer's language.
 */
export type LookupMessage =
  | "tooManyAttempts"
  | "invalidInput"
  | "notFound"
  | "mismatch"
  | "contactSupport"
  | "notYetShipped"
  | "outsideWindow"
  | "failed";
export type MessageKey = `lookup.${LookupMessage}`;

export function lookupMessage(t: Dictionary, key: MessageKey): string {
  return t.lookup[key.slice("lookup.".length) as LookupMessage];
}

/** Locale-correct currency: "4,00 €" in es-ES, "€4.00" in en-GB, "4,00 €" in de-DE. */
export function formatEuros(amount: number, locale: PortalLocale): string {
  return new Intl.NumberFormat(INTL_TAG[locale], {
    style: "currency",
    currency: "EUR",
  }).format(amount);
}
