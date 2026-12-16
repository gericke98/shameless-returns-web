import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  DEFAULT_LOCALE,
  PORTAL_LOCALES,
  dictionaries,
  emailLocale,
  formatEuros,
  parsePortalLocale,
  readEmailLocale,
} from "@/lib/i18n";
import { resolvePortalLocale } from "@/lib/i18n/server";
import { countryByCode, countryDisplayName } from "@/lib/countries";

describe("readEmailLocale (orders.locale → the language an email is sent in)", () => {
  it("passes through the two email languages", () => {
    expect(readEmailLocale("es")).toBe("es");
    expect(readEmailLocale("en")).toBe("en");
  });

  it("defaults unrecognised, missing, portal-only or attacker-controlled values to es", () => {
    // Pinned to the literal "es", not just DEFAULT_LOCALE: an absent/bad value
    // must yield Spanish specifically.
    expect(readEmailLocale(undefined)).toBe("es");
    expect(readEmailLocale(null)).toBe(DEFAULT_LOCALE);
    expect(readEmailLocale("")).toBe(DEFAULT_LOCALE);
    expect(readEmailLocale("de")).toBe(DEFAULT_LOCALE); // emails are ES or EN only
    expect(readEmailLocale("ES")).toBe(DEFAULT_LOCALE);
    expect(readEmailLocale("es; DROP TABLE orders;--")).toBe(DEFAULT_LOCALE);
  });
});

describe("emailLocale (portal language → email language)", () => {
  it("keeps Spanish and English, and sends every other portal language English", () => {
    expect(emailLocale("es")).toBe("es");
    expect(emailLocale("en")).toBe("en");
    for (const l of ["de", "it", "nl", "fr"] as const) expect(emailLocale(l)).toBe("en");
  });
});

describe("parsePortalLocale", () => {
  it("accepts exactly the six portal languages", () => {
    for (const l of PORTAL_LOCALES) expect(parsePortalLocale(l)).toBe(l);
    expect(parsePortalLocale("pt")).toBeNull();
    expect(parsePortalLocale("DE")).toBeNull();
    expect(parsePortalLocale(undefined)).toBeNull();
  });
});

describe("resolvePortalLocale (cookie, then browser languages, then Spanish)", () => {
  it("lets the customer's own choice win over the browser", () => {
    expect(resolvePortalLocale("es", "de-DE,de;q=0.9")).toBe("es");
    expect(resolvePortalLocale("fr", "en-GB")).toBe("fr");
  });

  it("matches the browser's languages to ours, regional variants included", () => {
    expect(resolvePortalLocale(undefined, "de-AT,de;q=0.9,en;q=0.5")).toBe("de");
    expect(resolvePortalLocale(undefined, "nl-BE,nl;q=0.9")).toBe("nl");
    expect(resolvePortalLocale(undefined, "fr-BE,fr;q=0.9,nl;q=0.8")).toBe("fr");
    expect(resolvePortalLocale(undefined, "it-IT,it;q=0.9")).toBe("it");
    expect(resolvePortalLocale(undefined, "en-US,en;q=0.9")).toBe("en");
    expect(resolvePortalLocale(undefined, "es-ES,es;q=0.9")).toBe("es");
  });

  it("follows the browser's preference order, not our list's", () => {
    expect(resolvePortalLocale(undefined, "pt-PT,de;q=0.8,en;q=0.5")).toBe("de");
  });

  it("falls back to Spanish for no header, an unserved language, a junk cookie or a malformed tag", () => {
    expect(resolvePortalLocale(undefined, undefined)).toBe("es");
    expect(resolvePortalLocale(undefined, "")).toBe("es");
    expect(resolvePortalLocale(undefined, "pt-PT,pt;q=0.9")).toBe("es");
    expect(resolvePortalLocale("xx", "pt-PT")).toBe("es");
    expect(resolvePortalLocale(undefined, "*")).toBe("es");
    expect(resolvePortalLocale(undefined, "!!!,???")).toBe("es");
  });
});

describe("dictionaries", () => {
  const keys = (o: object, prefix = ""): string[] =>
    Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]));

  it.each(PORTAL_LOCALES.filter((l) => l !== "es"))("%s has exactly the Spanish keys, none empty", (l) => {
    expect(keys(dictionaries[l]).sort()).toEqual(keys(dictionaries.es).sort());
    const empty = keys(dictionaries[l]).filter((path) => {
      const value = path.split(".").reduce<any>((o, k) => o[k], dictionaries[l]);
      return typeof value !== "string" || value.trim() === "";
    });
    expect(empty).toEqual([]);
  });

  it("keeps the support address in every language that names it", () => {
    for (const l of PORTAL_LOCALES) {
      expect(dictionaries[l].lookup.contactSupport).toContain("hello@shamelesscollective.com");
      expect(dictionaries[l].action.noDeliveryDate).toContain("hello@shamelesscollective.com");
    }
  });
});

describe("countryDisplayName", () => {
  it("names a country in every portal language", () => {
    expect(countryDisplayName("DE", "es")).toBe("Alemania");
    expect(countryDisplayName("DE", "en")).toBe("Germany");
    expect(countryDisplayName("DE", "de")).toBe("Deutschland");
    expect(countryDisplayName("DE", "it")).toBe("Germania");
    expect(countryDisplayName("DE", "nl")).toBe("Duitsland");
    expect(countryDisplayName("DE", "fr")).toBe("Allemagne");
    expect(countryByCode("BE")).not.toBeNull();
  });

  it("never invents a country for a value it cannot name", () => {
    expect(countryDisplayName("Narnia", "de")).toBe("Narnia");
  });
});

describe("formatEuros", () => {
  // Intl separators include no-break spaces; compare with them normalised.
  const plain = (s: string) => s.replace(/\u00a0|\u202f/g, " ");

  it("renders Spanish grouping/decimal conventions for es", () => {
    expect(plain(formatEuros(4, "es"))).toBe("4,00 €");
  });

  it("renders Irish (euro, not US) grouping/decimal conventions for en", () => {
    expect(formatEuros(4, "en")).toBe("€4.00");
  });

  it("formats larger amounts with locale-correct thousands separators", () => {
    expect(plain(formatEuros(1234.5, "es"))).toBe("1234,50 €");
    expect(formatEuros(1234.5, "en")).toBe("€1,234.50");
  });

  it("uses each new language's own conventions", () => {
    expect(plain(formatEuros(1234.5, "de"))).toBe("1.234,50 €");
    expect(plain(formatEuros(1234.5, "fr"))).toBe("1 234,50 €");
    expect(plain(formatEuros(4, "nl"))).toBe("€ 4,00");
    expect(plain(formatEuros(4, "it"))).toBe("4,00 €");
  });
});
