import { beforeEach, describe, expect, it, vi } from "vitest";

// The language switcher's server side: it must accept every language the
// portal serves (a German customer picking "Deutsch" must stick) and nothing
// else (the cookie feeds every render).

vi.mock("server-only", () => ({}));

const set = vi.fn();
vi.mock("next/headers", () => ({ cookies: async () => ({ set }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { PORTAL_LOCALES } from "@/lib/i18n";
import { setLocaleHandler, setLocaleInput } from "@/lib/server/handlers/setLocale";

beforeEach(() => set.mockClear());

describe("setLocale", () => {
  it.each(PORTAL_LOCALES)("accepts and stores %s", async (locale) => {
    const input = setLocaleInput.parse({ locale });
    expect(await setLocaleHandler({} as any, input)).toEqual({ ok: true, value: {} });
    expect(set).toHaveBeenCalledWith("locale", locale, expect.objectContaining({ path: "/" }));
  });

  it.each(["pt", "DE", "", "es; DROP TABLE orders;--"])("refuses %j", (locale) => {
    expect(setLocaleInput.safeParse({ locale }).success).toBe(false);
  });
});
