import Image from "next/image";
import SuccessIcon from "@/public/check_circle.svg";
import Logo from "@/public/LOGO_2025.svg";
import Link from "next/link";
import { cookies } from "next/headers";
import { LOCALE_COOKIE, dictionaries, readLocale } from "@/lib/i18n";
import { currentOrderId } from "@/lib/orderAccess";
import { successInputOf } from "@/lib/server/successRead";
import { successView, type SuccessView } from "@/lib/successPresentation";
import { longDate, selfInstructions } from "@/lib/emails";
import { SuccessRefresh } from "./successRefresh";

// F4-2 §4 / R9 / Q5: `/success?submission=<id>` shows THAT submission, read
// from its own data for the portal session's order — never "the order's
// return". Reaching the page proves nothing by itself, so the page verifies:
// an unknown id, another order's id or no session is the neutral page.
export const dynamic = "force-dynamic";

export default async function SuccessPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const locale = readLocale((await cookies()).get(LOCALE_COOKIE)?.value);
  const t = dictionaries[locale];

  const { submission } = await searchParams;
  const orderId = await currentOrderId();
  const view: SuccessView =
    orderId && typeof submission === "string" ? successView(await successInputOf(orderId, submission)) : { kind: "generic" };
  const attention = view.kind === "needs-attention";

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-brand-paper p-4">
      <div className="bg-white-pattern flex flex-col w-full max-w-md rounded-3xl items-center py-5 px-5 sm:px-10">
        <Link href="https://shamelesscollective.com">
          {/* 96px — half the 192px the old PNG rendered at. See header.tsx for
              why the width is pinned in CSS and why the SVG is unoptimized. */}
          <Image src={Logo} alt="Logo" width={96} height={34} className="w-24 h-auto" unoptimized />
        </Link>
        <span className="border w-full border-slate-100 mt-5" />
        <div className="flex flex-col items-center px-2">
          {(view.kind === "booked" || view.kind === "collection-booked") && (
            <Image src={SuccessIcon} alt="Icon 1" width={100} height={100} className="mt-5" />
          )}
          <h1 className="text-base sm:text-lg font-semibold mt-5 mb-2 text-center px-5">
            {attention ? t.error.title : t.success.title}
          </h1>
          <SuccessBody view={view} t={t} locale={locale} />
          {attention && orderId && (
            <Link
              href={`/${orderId}`}
              className="mt-5 mb-2 bg-white text-black border border-black py-3 px-8 rounded-full hover:bg-gray-100 transition-colors font-bold text-sm"
            >
              {t.error.retry}
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}

type Dict = (typeof dictionaries)[keyof typeof dictionaries];

function SuccessBody({ view, t, locale }: { view: SuccessView; t: Dict; locale: keyof typeof dictionaries }) {
  const line = (text: string) => <h5 className="text-sm sm:text-base text-center">{text}</h5>;
  switch (view.kind) {
    case "generic":
      return line(t.success.body);
    case "payment-pending":
      return line(t.success.paymentPending);
    case "processing":
      return <SuccessRefresh processing={t.success.processing} timedOut={t.success.processingTimeout} />;
    case "taking-longer":
      return line(t.success.takingLonger);
    case "label-pending":
      return line(t.success.labelPending);
    case "needs-attention":
      return line(t.success.needsAttention);
    case "collection-arranging":
      return line(t.success.collectionArranging.replace("{date}", longDate(locale, view.requestedDate)));
    case "collection-requested":
      return line(t.success.collectionRequested);
    case "collection-booked":
      return (
        <>
          {line(t.success.collectionBookedFor.replace("{date}", longDate(locale, view.date)))}
          <Tracking tracking={view.tracking ?? null} t={t} />
        </>
      );
    case "booked":
      return (
        <>
          {view.lane === "SELF" ? <SelfInstructions locale={locale} /> : line(t.success.labelByEmail)}
          <Tracking tracking={view.tracking} t={t} />
        </>
      );
  }
}

function Tracking({ tracking, t }: { tracking: { locator: string; carrier: string | null; carrierUrl: string | null } | null; t: Dict }) {
  if (!tracking) return null;
  return (
    <div className="mt-5 mb-2 w-full text-center text-sm">
      {tracking.carrier && (
        <p>
          {t.success.carrierLabel}: {tracking.carrier}
        </p>
      )}
      <p className="font-semibold break-all">
        {t.success.trackingLabel}: {tracking.locator}
      </p>
      {tracking.carrierUrl && (
        <a href={tracking.carrierUrl} className="underline break-all" target="_blank" rel="noopener noreferrer">
          {tracking.carrierUrl}
        </a>
      )}
    </div>
  );
}

/** Q5: a booked self-booked return shows the instructions (the email's own copy). */
function SelfInstructions({ locale }: { locale: keyof typeof dictionaries }) {
  const c = selfInstructions(locale);
  return (
    <div className="mt-3 text-sm sm:text-base">
      <p className="font-semibold">{c.stepsTitle}</p>
      <ol className="list-decimal ml-5 mt-2 space-y-1">
        {c.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <p className="font-semibold mt-4">{c.addressTitle}</p>
      <p>
        {c.address.map((l) => (
          <span key={l} className="block">
            {l}
          </span>
        ))}
      </p>
    </div>
  );
}
