"use client";
// A1 / R9: while the booking is in progress, re-render the page from the
// server every 5 s (router.refresh keeps this component's state), for up to
// 60 s; then say the booking email will follow — the email is the durable
// channel, the page is not.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export const REFRESH_EVERY_MS = 5_000;
export const REFRESH_FOR_MS = 60_000;

export function SuccessRefresh({ processing, timedOut }: { processing: string; timedOut: string }) {
  const router = useRouter();
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started >= REFRESH_FOR_MS) {
        clearInterval(timer);
        setExpired(true);
        return;
      }
      router.refresh();
    }, REFRESH_EVERY_MS);
    return () => clearInterval(timer);
  }, [router]);
  return (
    <h5 className="text-sm sm:text-base text-center" aria-live="polite">
      {expired ? timedOut : processing}
    </h5>
  );
}
