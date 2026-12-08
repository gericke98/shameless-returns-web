import { beforeEach, describe, expect, it, vi } from "vitest";

// orders.locale is the language every later email is sent in, and emails are
// Spanish or English only. A customer who used the portal in another language
// must therefore be stored as "en" — never as the portal language itself.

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
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: vi.fn() }));
vi.mock("@/lib/server/shipping", () => ({ createShippingLabel: vi.fn() }));
vi.mock("@/lib/server/amphoraReturn", () => ({ createInternationalReturn: vi.fn() }));
vi.mock("@/lib/server/selfBookedReturn", () => ({ createSelfBookedReturn: vi.fn() }));

import { persistOrderLocale } from "@/lib/server/returnSubmission";
import type { VerifiedOrderId } from "@/lib/server/identity";

const id = "13221047697734" as VerifiedOrderId;

beforeEach(() => {
  written.length = 0;
  request.cookie = undefined;
  request.acceptLanguage = null;
});

describe("persistOrderLocale", () => {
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
    await persistOrderLocale(id);
    expect(written).toEqual([{ locale: expected }]);
  });
});
