import { orders, productsOrder } from "@/db/schema";
import type { TrackingPhase, TrackingStatus } from "@/lib/trackingStatus";
import type { ReturnMethod } from "@/lib/returnMethods";
import { Dispatch, ReactNode, SetStateAction } from "react";

// ==========================================
// Base Types
// ==========================================

export type DiscountAllocation = {
  /**
   * Shopify REST sends this as a decimal STRING ("2.95"), not a number, and it
   * is allocated against the LINE, not the unit. Typed as both because the
   * shape is not ours to control; always read it through Number().
   */
  amount: string | number;
};

export type ProductVariant = {
  id: string;
  price: string;
  title: string;
  inventoryQuantity: number;
  /** Variant weight in grams, normalised from whatever unit Shopify reports.
   *  Null when the variant carries no weight — see `parcelGrams` in
   *  lib/basket.ts for how that is handled rather than silently treated as
   *  weightless. */
  grams: number | null;
};

export type ProductImage = {
  url: string;
  src: string;
};

// ==========================================
// Domain Types
// ==========================================

export type Product = {
  id: string;
  title: string;
  /** Shopify product status. `getProducts()` reads only ACTIVE ones; the
   *  replacement predicate (lib/replacementCatalogue.ts) still checks it. */
  status: string;
  handle: string;
  description: string;
  images: {
    edges: {
      node: ProductImage;
    }[];
  };
  variants: {
    edges: {
      node: ProductVariant;
    }[];
  };
  image: {
    src: string;
  };
};

export type OrderLineItem = {
  id: string;
  title: string;
  price: string;
  variant_id: string;
  variant_title: string;
  quantity: number;
  action: string | null;
  reason?: string;
  confirmed?: boolean;
  changed?: boolean;
  new_variant_id?: string;
  new_variant_title?: string;
  discount_allocations?: DiscountAllocation[];
  product_id: number;
};

export type OrderItem = typeof productsOrder.$inferSelect & {
  newp?: Product;
};

export type OrderData = {
  id: string;
  customer: {
    id: string;
  };
  fulfillment_status: string | null;
  fulfillments: Array<{
    admin_graphql_api_id: string;
    shipment_status: string;
    updated_at: string;
    line_items: OrderLineItem[];
  }>;
  line_items: OrderLineItem[];
  note?: string;
  /** Comma-separated, as Shopify REST returns it. */
  tags?: string;
  /** REST `source_identifier`: on an exchange order settlement created, the
   *  id of the `exchange_order` operation that created it. */
  source_identifier?: string | null;
  name: string;
  contact_email: string;
  subtotal_price: string;
  shipping_address: {
    name: string;
    address1: string;
    address2?: string;
    zip: string;
    city: string;
    province: string;
    country: string;
    phone?: string;
  };
};

// ==========================================
// UI Component Types
// ==========================================

export type FormBaseProps = {
  name: string;
  title: string;
  required?: boolean;
  disabled?: boolean;
  className?: string;
};

export type FormInputProps = FormBaseProps & {
  icon: boolean;
  valueini?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  placeholder?: string;
  onChange?: (value: string) => void;
};

export type FormSelectBaseProps = FormBaseProps & {
  options: { value: string; label: string }[];
  valueini?: string;
  onChange?: (value: string) => void;
};

export type FormSelectProps = FormSelectBaseProps;

export type FormSelectSizeProps = FormSelectBaseProps & {
  options: { value: string; label: string; disabled?: boolean }[];
};

export type ProductImageProps = {
  src: string;
  alt: string;
  width: number;
  height: number;
};

export type ProductInfoProps = {
  title: string;
  variant: string;
  price: string;
  action: string | null;
  reason: string | null;
  confirmed: boolean;
  changed: boolean;
  newVariant?: string;
};

export type ButtonProps = {
  children: React.ReactNode;
  type?: "button" | "submit" | "reset";
  variant?: "primary" | "secondary" | "outline" | "ghost";
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  onClick?: () => void;
};

// ==========================================
// Product Line Types
// ==========================================

export type ProductLineProps = {
  orderProduct: typeof productsOrder.$inferSelect;
  /** The line's product as the page loaded it (`OrderItem.newp`); null when it
   *  was not loaded. Never a stand-in object: identity is `orderProduct.productId`. */
  product: Product | null;
  onItemChange?: (updatedItem: typeof productsOrder.$inferSelect) => void;
  allProducts: Product[];
  /**
   * The order's median discount ratio — `orderRatio(items, index)` from
   * lib/replacementPricing.ts, computed ONCE by an ancestor that holds the
   * full order (firstWindow.tsx / lastWindow.tsx) and threaded down verbatim.
   * This line's own replacement price falls back to it only when this line's
   * own original variant is not in the catalogue; it must be the SAME value
   * summary.tsx and payments.ts use, or the "median" basis renders a
   * different price on this card than on the summary/Stripe total for the
   * same line. Null when the caller has no order-wide item list to derive it
   * from, or genuinely no line in the order resolves a ratio.
   */
  fallbackRatio: number | null;
};

export type ProductDialogProps = ProductLineProps & {
  changed: boolean;
  setChanged: React.Dispatch<React.SetStateAction<boolean>>;
  imageSrc: string;
  imageAlt: string;
  onSuccess: () => void;
  onItemChange?: (updatedItem: typeof productsOrder.$inferSelect) => void;
  allProducts: Product[];
};

// ==========================================
// Dashboard Types
// ==========================================

/** One return on the dashboard (F4-2 §4): a submission, with its order's
 *  display fields and its parcel registration's tracking. */
export type DashboardOrder = {
  /** The order the submission belongs to (display, search). */
  id: string;
  orderNumber: string;
  email: string;
  shippingName: string;
  /** The submission this group is — the group's identity. */
  submissionId: string;
  /** Its parcel registration, when it has one: the Status column reads it. */
  registrationId: string | null;
  locator: string | null;
  /** Decides whether the parcel can be looked up in the Correos localizador. */
  carrier: string | null;
  /** The registration's Amphora status, as observed. */
  registrationStatus: string | null;
  /** F3b: an incident Amphora reported (EXCEPTION*), stored apart from the ranked status; shown beside it. */
  registrationException?: string | null;
};

export type DashboardProduct = {
  id: number;
  /** The submission a click on this row settles: the one the dashboard read
   *  the row from (D3 — explicit, never looked up from the row's id). */
  submissionId: string;
  title: string;
  variant_title: string;
  quantity: number;
  price: string;
  action: string | null;
  refunded: boolean | null;
  new_variant_title: string | null;
  new_product_info?: {
    title: string;
    variant_title: string;
  } | null;
};

export type DashboardReturn = {
  order: DashboardOrder;
  product: DashboardProduct;
  status: TrackingStatus;
};

export type ReturnTableProps = {
  returns: DashboardReturn[];
};

export type RefundFilter = "all" | "refunded" | "not_refunded";

/** Filter values for the dashboard's Shipping Status control.
 *
 * These used to be free-form Spanish labels compared with `===` against
 * whatever text Correos returned — which meant "admitido" never matched
 * "Admitido." (note the period) and the filter silently matched nothing.
 * They are now the canonical TrackingPhase values, derived from the same
 * mapping that produces the label, so display and filter cannot drift apart. */
export type ShippingStatus = "all" | TrackingPhase;

export type TableRowProps = {
  order: DashboardOrder;
  product: DashboardProduct;
  status: TrackingStatus;
};

export type DashboardHeaderProps = {
  username: string;
};

// ==========================================
// API Response Types
// ==========================================

export type Warning = {
  message: string;
};

export type TrackingEvent = {
  codigoEvento: string;
  descripcionEvento: string;
  fecha: string;
  ubicacion: string;
};

export type TrackingResponse = {
  envios: {
    numeroEnvio: string;
    eventos: TrackingEvent[];
  }[];
};

// ==========================================
// Context Types
// ==========================================

export type OrderContextType = {
  orderItems: OrderLineItem[];
  addProductOrder: (item: OrderLineItem) => void;
  updateProductOrder: (
    orderProduct: OrderLineItem,
    newProduct: Product,
    action: string,
    motivo: string
  ) => void;
};

// ==========================================
// Component Props Types
// ==========================================

export type ClientOrderProps = {
  name: string;
  items: OrderItem[];
  order: typeof orders.$inferSelect;
  id: string;
  allProducts: Product[];
  /**
   * Rendered at the top of the wizard card, inside the page chrome.
   *
   * `ClientOrder` owns the entire visible shell — `min-h-screen`, the paper
   * background, the header and the centred card — and `app/layout.tsx` is a
   * bare `<main>` with none of it. So anything rendered as a SIBLING of
   * `ClientOrder` lands full-bleed above the logo on the default background,
   * which is where the cancel panel was. Passing it through as a node keeps
   * eligibility computed on the server in `page.tsx` while letting the shell
   * decide where it sits.
   */
  statusPanel?: ReactNode;
  /** F4-2 §3: each live self-booked submission and where its tracking stands (lib/selfTracking.ts). */
  selfTracking?: Array<{ submissionId: string; state: "awaiting" | "pending" | "verified" }>;
};

export type ClientOrderWindowContentProps = {
  name: string;
  items: OrderItem[];
  order: typeof orders.$inferSelect;
  id: string;
  allProducts: Product[];
};

/**
 * What a window needs besides the wizard. The step, the payout choice and the
 * return method are NOT props: every window reads them from the wizard
 * context (app/[id]/wizardContext.tsx), so none of them can move the step on
 * its own.
 */
export type OrderWindowContentProps = ClientOrderWindowContentProps & {
  onItemChange?: (updatedItem: any) => void;
};

// ==========================================
// Constants
// ==========================================

export const ACTION_TYPES = {
  CHANGE: "CAMBIO",
  RETURN: "DEVOLUCIÓN",
} as const;

export type ActionType = (typeof ACTION_TYPES)[keyof typeof ACTION_TYPES];

export type ContinueButtonProps = {
  /** The wizard's canContinue for the current step. */
  visible: boolean;
  onClick: () => void;
  isPending: boolean;
};

export type FulfillmentLineItem = {
  node: {
    id: string;
    lineItem: {
      /** The line item gid — how a fulfillment line is matched to our row. */
      id: string;
      /** How many of this line Shopify will still take back. Absent on older
       *  reads; zero once the line has been refunded. */
      refundableQuantity?: number | null;
      variant: {
        id: string;
      };
    };
  };
};
