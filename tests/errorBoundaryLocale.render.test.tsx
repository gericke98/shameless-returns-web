// @vitest-environment jsdom

// app/error.tsx is the crash screen a customer sees when anything under app/
// throws. Two things must hold whatever its structure:
//   - it speaks the customer's language (the `locale` cookie the root layout
//     resolves), Spanish by default;
//   - it reports the crash to /api/client-error as kind "boundary" (#312973:
//     a crash that reached nobody but the customer's console).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { en } from "@/lib/i18n/en";
import { es } from "@/lib/i18n/es";
import { LocaleProvider } from "@/lib/i18n/context";
import type { PortalLocale } from "@/lib/i18n";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {} }) }));

const cookieJar = { locale: undefined as string | undefined, acceptLanguage: null as string | null };
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "locale" && cookieJar.locale ? { value: cookieJar.locale } : undefined) }),
  headers: async () => new Headers(cookieJar.acceptLanguage ? { "accept-language": cookieJar.acceptLanguage } : {}),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/app/globals.css", () => ({}));

import ErrorPage from "@/app/error";
import RootLayout from "@/app/layout";

let posted: { url: string; body: any }[] = [];
beforeEach(() => {
  posted = [];
  vi.spyOn(console, "error").mockImplementation(() => {}); // the boundary logs what it caught
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      posted.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(null, { status: 204 });
    })
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.cookie = "locale=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
  cookieJar.locale = undefined;
  cookieJar.acceptLanguage = null;
});

/** The crash screen as the app renders it: under the layout's locale, with the cookie set. */
function renderCrash(locale: PortalLocale | null, error = new Error("boom")) {
  if (locale) document.cookie = `locale=${locale}`;
  return render(
    <LocaleProvider locale={locale ?? "es"}>
      <ErrorPage error={error} reset={() => {}} />
    </LocaleProvider>
  );
}

describe("app/error.tsx", () => {
  it("speaks English to an English-locale customer", async () => {
    renderCrash("en");
    await waitFor(() => expect(screen.getByRole("heading").textContent).toBe(en.error.title));
    expect(screen.getByRole("button").textContent).toBe(en.error.retry);
  });

  it("speaks Spanish by default", () => {
    renderCrash(null);
    expect(screen.getByRole("heading").textContent).toBe(es.error.title);
  });

  it("reports the crash to /api/client-error as a boundary error", async () => {
    renderCrash("en", Object.assign(new Error("kaput"), { digest: "d1" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].url).toBe("/api/client-error");
    expect(posted[0].body).toMatchObject({ kind: "boundary", message: "kaput", digest: "d1" });
  });
});

/** Every element in a server-rendered tree, depth first. */
function* elements(node: ReactNode): Generator<ReactElement<any>> {
  if (Array.isArray(node)) for (const n of node) yield* elements(n);
  else if (isValidElement(node)) {
    yield node as ReactElement<any>;
    yield* elements((node.props as { children?: ReactNode }).children);
  }
}

describe("app/layout.tsx", () => {
  it.each([
    ["en", "en"],
    [undefined, "es"],
    ["xx", "es"],
    ["de", "de"],
  ])("provides the cookie's locale (%s → %s) above every route's error boundary", async (cookie, expected) => {
    cookieJar.locale = cookie;
    const page = <p>page</p>;
    const tree = await RootLayout({ children: page });
    const provider = [...elements(tree)].find((e) => e.type === LocaleProvider);
    expect(provider?.props.locale).toBe(expected);
    expect([...elements(provider?.props.children)]).toContain(page);
  });
});

describe("app/layout.tsx without a cookie", () => {
  it.each([
    ["de-AT,de;q=0.9,en;q=0.5", "de"],
    ["nl-BE,nl;q=0.9", "nl"],
    ["pt-PT,pt;q=0.9", "es"],
  ])("follows the browser's languages (%s → %s) and never lets the browser translate", async (header, expected) => {
    cookieJar.acceptLanguage = header;
    const tree = await RootLayout({ children: <p>page</p> });
    const html = [...elements(tree)].find((e) => e.type === "html");
    expect(html?.props.lang).toBe(expected);
    expect(html?.props.translate).toBe("no");
    const provider = [...elements(tree)].find((e) => e.type === LocaleProvider);
    expect(provider?.props.locale).toBe(expected);
  });
});

describe("app/error.tsx in every portal language", () => {
  it.each(["de", "it", "nl", "fr"] as const)("speaks %s", async (locale) => {
    const { dictionaries } = await import("@/lib/i18n");
    renderCrash(locale);
    await waitFor(() => expect(screen.getByRole("heading").textContent).toBe(dictionaries[locale].error.title));
  });
});
