import type { Metadata } from "next";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";
import { Providers } from "@/components/providers";
import { ClientErrorReporter } from "@/components/clientErrorReporter";
import { siteConfig } from "@/lib/config";
import { requestLocale } from "@/lib/i18n/server";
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
  // `lang` follows the same locale the pages render in (`requestLocale`:
  // the switcher cookie, else the browser languages, else Spanish).
  //
  // `translate="no"`: the portal already serves the customer's language,
  // and a browser translating it rewrites text nodes React owns, which crashes
  // React on the next update (facebook/react#11538; 6 crash alerts 24 Nov–
  // 7 Dec 2026, all from customers outside Spain).
  //
  // The admin pages are English whatever this says — see components/htmlLang.tsx.
  const locale = await requestLocale();

  return (
    <html lang={locale} translate="no">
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
