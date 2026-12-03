import { getServerSession } from "next-auth/next";
import { redirect } from "next/navigation";
import { authOptions } from "@/lib/auth";
import { LogoutButton } from "./LogoutButton";
import { getReturns, getVariantsByIds } from "@/db/queries";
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

/** The rows the returns table shows. Throws what its reads throw. */
async function loadReturnRows() {
  const returns = await getReturns();

  const variantIds = Array.from(
    new Set(
      returns
        .flatMap((order) => order.products)
        .map((product) => product.new_variant_id)
        .filter(Boolean)
    )
  ) as string[];

  let variantInfoById: Record<string, { productTitle: string; variantTitle: string }> = {};
  try {
    variantInfoById = await getVariantsByIds(variantIds);
  } catch (error) {
    console.error("Error fetching variant info:", describeErrorWithStack(error));
  }

  // Which submission each row's settle button executes (finding 10).
  const submissionByRow = await submissionsOfRows(
    returns.flatMap((order) => order.products.map((product) => product.id))
  );

  const keyed = returns.map((order) => ({
    ...order,
    products: order.products.map((product) => ({
      ...product,
      settlementKey: settlementKeyOf(product, submissionByRow),
    })),
  }));

  const flattenedReturns = keyed.flatMap((order) => {
    // The initial status, before the client asks the carrier.
    //
    // For an Amphora collection that IS the final answer — its status comes
    // from the return-status webhook, not from a lookup, and asking Correos
    // about a DHL/UPS consignment number would return "no traceability",
    // which is precisely the response the old code rendered as
    // "Prerregistrado". Only Correos parcels get looked up client-side.
    const status = tracksWithCorreos(order.carrier)
      ? order.locator
        ? { label: "Consultando…", phase: "sin_informacion" as const }
        : { label: "Sin número de seguimiento", phase: "sin_informacion" as const }
      : amphoraTrackingStatus(order.returnStatus);

    return order.products.map((product) => {
      let newProductInfo = null;

      // If this is a change action and we have a new variant ID, fetch the product info
      if (product.action === "CAMBIO" && product.new_variant_id) {
        try {
          const variantInfo = variantInfoById[product.new_variant_id];

          if (variantInfo) {
            newProductInfo = {
              title: variantInfo.productTitle,
              variant_title: variantInfo.variantTitle,
            };
          } else if (product.new_variant_title) {
            // Try to parse the new_variant_title to separate product and variant
            // Format is usually "Product Name - Variant Name"
            const parts = product.new_variant_title.split(" - ");
            if (parts.length >= 2) {
              newProductInfo = {
                title: parts[0].trim(),
                variant_title: parts.slice(1).join(" - ").trim(),
              };
            } else {
              // If we can't parse it, use the full title as product name
              newProductInfo = {
                title: product.new_variant_title,
                variant_title: "Unknown variant",
              };
            }
          } else {
            newProductInfo = {
              title: "Unknown Product",
              variant_title: "Unknown variant",
            };
          }
        } catch (error) {
          console.error(
            `Error processing new product info for variant ${product.new_variant_id}:`,
            describeErrorWithStack(error)
          );
          // Fallback to just the variant title if we can't process it
          newProductInfo = {
            title: "Unknown Product",
            variant_title: product.new_variant_title || "Unknown variant",
          };
        }
      }

      return {
        order,
        product: {
          ...product,
          new_variant_title: product.new_variant_title || null,
          new_product_info: newProductInfo,
        },
        status,
      };
    });
  });

  return flattenedReturns;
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
