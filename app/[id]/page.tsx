import { getOrderById, getProduct, getProducts, readVariantFacts } from "@/db/queries";
import { defaultMethodFor } from "@/lib/returnMethods";
import { factIdsFor } from "@/lib/basket";
import { readConfirmedAmounts } from "@/lib/server/confirmedAmounts";
import { ClientOrder } from "./clientOrder";
import { redirect } from "next/navigation";
import { getFeeTable } from "@/db/fees";
import { normalizeCountry } from "@/lib/countries";
import { FeesProvider } from "./feesContext";
import { requestLocale } from "@/lib/i18n/server";
import { LocaleProvider } from "@/lib/i18n/context";
import { hasOrderAccess } from "@/lib/orderAccess";
import { readCarrierMovement } from "@/lib/server/shipping";
import { cancelEligibility } from "@/lib/cancelEligibility";
import { ReturnStatusPanel } from "./components/returnStatusPanel";
import { selfTrackingStates } from "@/lib/selfTracking";
import { liveReturnsOf } from "@/lib/server/liveReturns";

/**
 * The return submission runs as a server action on THIS segment, and it is a
 * chain of third-party calls: Shopify `returnCreate`, then either the Correos
 * SOAP preregistro or the Amphora booking (create + read-back), then Postmark.
 *
 * On the platform default of 15s that chain does not fit. Order #310957 died
 * mid-flight — Shopify had the return and Amphora had the collection, but the
 * function was killed before the confirmation email, so the customer was
 * charged for a pickup and told nothing. Raising this is the difference between
 * a slow submit and a silently half-created return.
 */
export const maxDuration = 60;

type OrderPageProps = {
  params: Promise<{
    id: string;
  }>;
};

async function fetchOrderWithProducts(orderId: string) {
  const order = await getOrderById(orderId);

  if (!order) {
    return null;
  }

  // ONE read per product (rev 4.5 F3): two lines of the same garment share
  // the same product, so the picker and its offer facts have one source for it.
  const reads = new Map<string, ReturnType<typeof getProduct>>();
  const productOf = (id: string) => {
    if (!reads.has(id)) reads.set(id, getProduct(id));
    return reads.get(id)!;
  };
  const productsWithDetails = await Promise.all(
    order.products.map(async (product) => {
      // Display only (image, title, the picker's sizes of the same garment).
      // Null when Shopify no longer has the product: the line still renders,
      // and its valuation refuses it from the facts (original-absent).
      const productDetails = await productOf(product.productId.toString());
      return {
        ...product,
        newp: productDetails ?? undefined,
      };
    })
  );

  return {
    ...order,
    products: productsWithDetails,
  };
}

export default async function OrderPage(props: OrderPageProps) {
  const params = await props.params;
  // Before anything is fetched or rendered. orders.id is the raw Shopify order
  // id — sequential and enumerable — and this page renders the customer's name,
  // street address and phone, so possession of the URL cannot be the credential.
  //
  // Absent, expired, and issued-for-another-order are treated identically on
  // purpose: the response must not reveal whether this id names a real order.
  if (!(await hasOrderAccess(params.id))) {
    redirect("/?session=expired");
  }

  const orderData = await fetchOrderWithProducts(params.id);

  if (!orderData) {
    redirect("/");
  }

  // The OFFER: what a customer may choose as a replacement (ACTIVE products).
  // It feeds the picker only. Prices and weights come from the facts below.
  const allProducts = await getProducts();
  // The FACTS, read once, after the access check: every line's original
  // variant and every saved replacement, by exact id (V5). Serializable, so
  // the wizard values the basket with the same function the server charges
  // from. A Shopify failure throws, as any other read here does.
  const facts = await readVariantFacts(factIdsFor(orderData.products));
  // A confirmed line shows what was persisted for it, never a live price (R6).
  const confirmedAmounts = orderData.products.some((line: any) => line?.confirmed === true)
    ? await readConfirmedAmounts(orderData.id)
    : {};

  const feeTable = await getFeeTable();
  // F4-2 §3: where each live SELF submission's tracking stands, from its
  // attempts. Display only — the action binds the submission again.
  const selfTracking = await selfTrackingStates(params.id);
  // Our lane for this order, resolved here as submit resolves it
  // (lib/server/handlers/customer/submitReturn.ts, `defaultMethodFor`), so the
  // terms the customer confirms bind the method that will be booked (R5).
  const defaultMethod = defaultMethodFor(orderData.shippingCountry, process.env.AMPHORA_INTL_RETURNS_ENABLED === "true");

  const locale = await requestLocale();

  // F4-2 §4/R3: each live return is a submission, shown from its own data —
  // its registration (status, locator, carrier) and its tracking attempts —
  // with its own cancel. Computed here for what to SHOW: the cancel action
  // reads and decides again under its own lock (R4).
  const live = await liveReturnsOf(params.id);
  const panels = await Promise.all(
    live.map(async (ret) => ({
      ret,
      decision: cancelEligibility(ret, await readCarrierMovement(ret.locator, ret.carrier)),
    }))
  );

  // Handed to `ClientOrder` rather than rendered beside it. `ClientOrder` owns
  // the whole page shell — background, header, centred card — and the root
  // layout is a bare `<main>`, so a sibling renders full-bleed above the logo
  // on the default background. The panels are still client components.
  const statusPanel =
    panels.length > 0 ? (
      <>
        {panels.map(({ ret, decision }) => (
          <ReturnStatusPanel
            key={ret.submissionId}
            decision={decision}
            orderId={params.id}
            submissionId={ret.submissionId}
            locator={ret.locator}
            carrier={ret.carrier}
          />
        ))}
      </>
    ) : null;

  return (
    <LocaleProvider locale={locale}>
      <FeesProvider table={feeTable} order={orderData as any}>
        <ClientOrder
          name={orderData.orderNumber}
          items={orderData.products}
          order={orderData}
          id={orderData.id}
          allProducts={allProducts}
          facts={facts}
          confirmedAmounts={confirmedAmounts}
          defaultMethod={defaultMethod}
          statusPanel={statusPanel}
          selfTracking={selfTracking}
        />
      </FeesProvider>
    </LocaleProvider>
  );
}
