import { getServerSession } from "next-auth/next";
import { redirect } from "next/navigation";
import { authOptions } from "@/lib/auth";
import { LogoutButton } from "./LogoutButton";
import { getVariantsByIds } from "@/db/queries";
import { dashboardReturns } from "@/lib/server/dashboardReturns";
import type { DashboardOrder, DashboardReturn } from "@/types";
import { selfTrackingToConfirm } from "@/lib/selfTracking";
import SelfTrackingReview from "./components/SelfTrackingReview";
import DashboardHeader from "./components/DashboardHeader";
import ReturnsTable from "./components/ReturnsTable";
import EmptyState from "./components/EmptyState";
import { Suspense } from "react";
import { Metadata } from "next";
import { ErrorBoundary } from "react-error-boundary";
import ErrorMessage from "./components/ErrorMessage";
import {
  amphoraTrackingStatus,
  tracksWithCorreos,
} from "@/lib/trackingStatus";
import { submissionsOfRows } from "@/lib/settlement/ledger";
import { settlementKeyOf } from "@/lib/dashboardGrouping";
import { describeErrorWithStack } from "@/lib/describeError";

export const metadata: Metadata = {
  title: "Admin Dashboard | Shameless Returns",
  description: "Manage returns and refunds for Shameless Returns",
};

function LoadingSpinner() {
  return (
    <div className="bg-white shadow-sm rounded-lg p-6 text-center">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600 mx-auto"></div>
      <p className="mt-4 text-gray-500">Loading returns...</p>
    </div>
  );
}

/** What a CAMBIO line is exchanged for, for display. */
function newProductInfo(
  line: { action: string | null; new_variant_id: string | null; new_variant_title: string | null },
  variantInfoById: Record<string, { productTitle: string; variantTitle: string }>
) {
  if (line.action !== "CAMBIO" || !line.new_variant_id) return null;
  const known = variantInfoById[line.new_variant_id];
  if (known) return { title: known.productTitle, variant_title: known.variantTitle };
  if (line.new_variant_title) {
    // Usually "Product Name - Variant Name".
    const parts = line.new_variant_title.split(" - ");
    return parts.length >= 2
      ? { title: parts[0].trim(), variant_title: parts.slice(1).join(" - ").trim() }
      : { title: line.new_variant_title, variant_title: "Unknown variant" };
  }
  return { title: "Unknown Product", variant_title: "Unknown variant" };
}

/** The rows the returns table shows (F4-2 §4: per submission, from its registration). Throws what its reads throw. */
async function loadReturnRows(): Promise<DashboardReturn[]> {
  const submissions = await dashboardReturns();

  const variantIds = Array.from(
    new Set(submissions.flatMap((s) => s.lines).map((l) => l.new_variant_id).filter(Boolean))
  ) as string[];
  let variantInfoById: Record<string, { productTitle: string; variantTitle: string }> = {};
  try {
    variantInfoById = await getVariantsByIds(variantIds);
  } catch (error) {
    console.error("Error fetching variant info:", describeErrorWithStack(error));
  }

  // Which submission each row's settle button executes (finding 10).
  const submissionByRow = await submissionsOfRows(submissions.flatMap((s) => s.lines.map((l) => l.id)));

  return submissions.flatMap((sub) => {
    const reg = sub.registration;
    // The initial status, before the client asks the carrier. An Amphora
    // collection's status IS its registration's (observed from Amphora);
    // only a Correos parcel is looked up client-side, by registration id.
    const status = tracksWithCorreos(reg?.carrier ?? null)
      ? reg?.locator
        ? { label: "Consultando…", phase: "sin_informacion" as const }
        : { label: "Sin número de seguimiento", phase: "sin_informacion" as const }
      : amphoraTrackingStatus(reg?.status ?? null);
    const order: DashboardOrder = {
      ...sub.order,
      submissionId: sub.submissionId,
      registrationId: reg?.id ?? null,
      locator: reg?.locator ?? null,
      carrier: reg?.carrier ?? null,
      registrationStatus: reg?.status ?? null,
    };
    return sub.lines.map((line) => ({
      order,
      product: {
        id: line.id,
        settlementKey: settlementKeyOf(line, submissionByRow),
        title: line.title,
        variant_title: line.variant_title,
        quantity: line.quantity,
        price: line.price,
        action: line.action,
        refunded: line.refunded,
        new_variant_title: line.new_variant_title || null,
        new_product_info: newProductInfo(line, variantInfoById),
      },
      status,
    }));
  });
}

async function ReturnsList() {
  // Data in the try, JSX outside it: a throw while React renders the JSX is
  // not caught here anyway — the ErrorBoundary around this component owns it.
  let rows: Awaited<ReturnType<typeof loadReturnRows>>;
  try {
    rows = await loadReturnRows();
  } catch (error) {
    throw error instanceof Error ? error : new Error("Failed to load returns");
  }

  return rows.length === 0 ? <EmptyState /> : <ReturnsTable returns={rows} />;
}

/** Self-booked tracking waiting for ops (actions/selfTrackingReview). */
async function TrackingToConfirm() {
  const rows = await selfTrackingToConfirm();
  return rows.length === 0 ? null : <SelfTrackingReview rows={rows} />;
}

async function validateSession() {
  const session = await getServerSession(authOptions);

  if (!session?.user) {
    redirect("/login");
  }

  if (session.user.role !== "admin") {
    redirect("/login");
  }

  return session;
}

export default async function DashboardPage() {
  const session = await validateSession();

  return (
    <div className="min-h-screen bg-gray-100">
      <nav className="bg-white shadow-sm sticky top-0 z-10">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between h-16">
            <div className="flex items-center">
              <h1 className="text-xl font-semibold">Admin Dashboard</h1>
            </div>
            <div className="flex items-center">
              <span className="mr-4 text-gray-700">{session.user.email}</span>
              <LogoutButton />
            </div>
          </div>
        </div>
      </nav>
      <main className="max-w-7xl mx-auto py-6 sm:px-6 lg:px-8">
        <DashboardHeader username={session.user.username} />
        <ErrorBoundary FallbackComponent={ErrorMessage}>
          <Suspense fallback={null}>
            <TrackingToConfirm />
          </Suspense>
        </ErrorBoundary>
        <ErrorBoundary FallbackComponent={ErrorMessage}>
          <Suspense fallback={<LoadingSpinner />}>
            <ReturnsList />
          </Suspense>
        </ErrorBoundary>
      </main>
    </div>
  );
}
