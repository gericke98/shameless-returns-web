"use client";

import { startTransition, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useT } from "@/lib/i18n/context";
import { reportClientError } from "@/lib/reportClientError";

/**
 * Route-level error boundary. Without one, an uncaught throw anywhere under
 * app/ renders Next's default error screen — and this branch adds throw sites
 * to the free return path, which is the flow a customer is most likely to be
 * in when something fails.
 *
 * A boundary lower down (e.g. app/[id]/error.tsx) would keep more of the
 * surrounding page alive, but there is none today; this is the minimum that
 * stops a customer hitting a blank framework error page.
 *
 * Errors thrown by app/layout.tsx itself go to app/global-error.tsx instead.
 */
export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // The root layout provides the locale it resolved from the `locale` cookie
  // (app/layout.tsx), above this boundary, so the crash screen is in the
  // customer's language from its first frame — on the server too.
  const t = useT();
  const router = useRouter();

  useEffect(() => {
    console.error("Unhandled error rendered by app/error.tsx:", error);
    // The customer is looking at the crash screen. Without this report the
    // only trace was their console — #312973 left nothing we could read.
    reportClientError("boundary", error);
  }, [error]);

  return (
    <main className="min-h-screen grid place-items-center bg-brand-paper">
      <div className="bg-white rounded-3xl py-8 px-5 lg:px-8 w-[85%] lg:w-[30%] flex flex-col items-center gap-5 text-center">
        <h1 className="font-bold text-xl">{t.error.title}</h1>
        <p className="text-sm text-gray-700">{t.error.body}</p>
        <button
          type="button"
          // `reset()` alone re-renders the same (possibly stale) server
          // payload; refreshing first fetches it again (F1 spec §7).
          onClick={() =>
            startTransition(() => {
              router.refresh();
              reset();
            })
          }
          className="bg-white text-black border border-black py-4 rounded-full hover:bg-gray-100 focus:bg-gray-100 transition-colors flex items-center justify-center w-full font-bold"
        >
          {t.error.retry}
        </button>
      </div>
    </main>
  );
}
