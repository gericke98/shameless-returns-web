import { beforeEach, describe, expect, it, vi } from "vitest";

// The agreement's email language (D11-A) is negotiated from the request, and
// emails are Spanish or English only. A customer who used the portal in another
// language must therefore get "en" — never the portal language itself. The order
// keeps the same value only as its default (orders.locale).

vi.mock("server-only", () => ({}));

const request = { cookie: undefined as string | undefined, acceptLanguage: null as string | null };
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "locale" && request.cookie ? { value: request.cookie } : undefined) }),
  headers: async () => new Headers(request.acceptLanguage ? { "accept-language": request.acceptLanguage } : {}),
}));

const written: Record<string, unknown>[] = [];
vi.mock("@/db/drizzle", () => ({
  default: {},
  writeDb: () => ({ update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => written.push(values) }) }) }),
}));

import { agreementEmailLocale, persistOrderLocale } from "@/lib/server/returnSubmission";
import type { VerifiedOrderId } from "@/lib/server/identity";

const id = "13221047697734" as VerifiedOrderId;

beforeEach(() => {
  written.length = 0;
  request.cookie = undefined;
  request.acceptLanguage = null;
});

describe("agreementEmailLocale + persistOrderLocale", () => {
  it.each([
    ["es", null, "es"],
    ["en", null, "en"],
    ["de", null, "en"],
    ["it", null, "en"],
    ["nl", null, "en"],
    ["fr", null, "en"],
    [undefined, "de-AT,de;q=0.9", "en"],
    [undefined, "es-ES", "es"],
    [undefined, null, "es"],
  ])("cookie %s, browser %s → stores %s", async (cookie, acceptLanguage, expected) => {
    request.cookie = cookie;
    request.acceptLanguage = acceptLanguage;
    const locale = await agreementEmailLocale();
    expect(locale).toBe(expected);
    await persistOrderLocale(id, locale);
    expect(written).toEqual([{ locale: expected }]);
  });
});
