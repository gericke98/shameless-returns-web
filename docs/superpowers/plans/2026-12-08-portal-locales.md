# Portal in the customer's language (LIGHT tier) — 2026-12-08

## Why (root cause)
All 6 "removeChild / insertBefore / object can not be found" crash alerts (24 Nov–7 Dec: IT, NL, DE, AT, BE, BE)
came from customers outside Spain. The portal only speaks es/en, so their browser auto-translates it, rewriting
text nodes React owns, and React crashes on the next update. React closed facebook/react#11538 (Dec 2025) as
won't-fix; its only offered workaround (patching `Node.prototype.removeChild`) hides real bugs = PATCH.
FOUNDATION: serve the customer's language ourselves (official Next.js 16.4.6 i18n guide, bundled at
`node_modules/next/dist/docs/01-app/02-guides/internationalization.md`: negotiate from `Accept-Language`,
one dictionary per locale), then tell browsers not to translate (`translate="no"`), since nothing needs it.

Official primitives used: Next.js i18n guide (dictionaries + Accept-Language negotiation with
`@formatjs/intl-localematcher` + `negotiator`, the two libraries the guide names); `Intl.DisplayNames` /
`Intl.NumberFormat` for country names and money. No LangChain primitive applies (no agent).

## Decisions (made here, not left to the build)
1. Two explicit types. `PortalLocale = es|en|de|it|nl|fr` renders the portal. `EmailLocale = es|en` is what
   `orders.locale` stores and every email/Stripe/cancel text reads (rule: customer emails ES or EN only).
   Mapping is explicit: `emailLocale(es) = es`, every other portal locale → `en`. The compiler enforces it:
   email builders keep taking `EmailLocale`.
2. Locale resolution, one server function `requestLocale()`: cookie if it holds a supported locale, else
   negotiate `Accept-Language` against the 6 locales, else `es`. Every page/layout and `persistOrderLocale`
   use it (today they each read the cookie).
3. Dictionaries `de/it/nl/fr` typed `Dictionary`, so a missing key fails the build. Copy is drafted by Claude
   and needs Santi's approval before merge (same as every customer-facing text).
4. Country names: es/en keep the curated `nameEs/nameEn`; de/it/nl/fr use `Intl.DisplayNames(locale,
   {type:"region"})` on the ISO-2 code. Money: `Intl.NumberFormat` with de-DE / it-IT / nl-NL / fr-FR.
5. `<html lang={locale} translate="no">` in the root layout. Admin unchanged (English via HtmlLang).
6. Switcher lists the 6 locales by endonym; `setLocale` accepts the 6.

## Out of scope
Emails in new languages; Amphora/Correos texts; iOS "Load failed" (owned by F4).

## Verify
- Unit: negotiation (de-AT → de, nl-BE → nl, fr-BE → fr, pt → es, cookie wins), emailLocale map,
  every dictionary has every key (type + runtime key-set equality), persisted `orders.locale` ∈ es|en.
- Full suite + `tsc` + `next build`.
- Screenshots: lookup page and a return step in de/it/nl/fr, desktop + 390px, side by side with es.
- Repro before/after: Chrome auto-translate on the lookup page → no crash with translate="no".
- ONE Codex code review; judge FOUNDATION vs PATCH per mechanism.
