import type { Metadata } from "next";
import { cookies } from "next/headers";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";
import { Providers } from "@/components/providers";
import { ClientErrorReporter } from "@/components/clientErrorReporter";
import { siteConfig } from "@/lib/config";
import { LOCALE_COOKIE, readLocale } from "@/lib/i18n";
import { LocaleProvider } from "@/lib/i18n/context";

export const metadata: Metadata = {
  title: `${siteConfig.name} | ${siteConfig.description}`,
  description: `${siteConfig.name} | ${siteConfig.description}`,
};

export default async function RootLayout(
  {
    children,
  }: {
    children: React.ReactNode;
  }
) {
  // The portal is Spanish by default and switchable to English, so `lang` has
  // to follow the same cookie the pages read rather than being hardcoded.
  // `readLocale` falls back to "es" for an absent or junk cookie.
  //
  // The admin pages are English whatever this says — see components/htmlLang.tsx.
  const locale = readLocale((await cookies()).get(LOCALE_COOKIE)?.value);

  return (
    <html lang={locale}>
      {/* Type comes from the Tailwind `sans` stack (Helvetica, then Arial),
          not a webfont — see tailwind.config.ts. */}
      <body>
        <Providers>
          {/* Above every route's error boundary, so app/error.tsx speaks the
              customer's language. Pages that read the locale themselves still
              resolve the same cookie the same way. */}
          <LocaleProvider locale={locale}>
            <main>{children}</main>
          </LocaleProvider>
          <Toaster />
        </Providers>
        <ClientErrorReporter />
      </body>
    </html>
  );
}
