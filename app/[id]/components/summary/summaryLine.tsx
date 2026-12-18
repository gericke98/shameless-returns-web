"use client";

import { productsOrder } from "@/db/schema";
import { useLocale } from "@/lib/i18n/context";
import { formatEuros } from "@/lib/i18n";

type SummaryLineProps = {
  item: typeof productsOrder.$inferSelect;
  newAction: boolean;
  /** The garment named on this row: the original for a return, the
   *  REPLACEMENT for an exchange — never the original's title on an exchange row. */
  title: string;
  /**
   * The row's amount from the wizard's one valuation (lib/basket.ts): the
   * returned line total, or the replacement's. Null when the line cannot be
   * valued — then `note` says why, and no number is shown. There is no
   * fallback to `item.price`: a failed valuation must not look like a free swap.
   */
  amountCents: number | null;
  note?: string | null;
};

const ProductTitle = ({ title }: { title: string }) => (
  <h6 className="text-sm tracking-wide font-light">{title}</h6>
);

const ProductPrice = ({
  cents,
  newAction,
}: {
  cents: number;
  newAction: boolean;
}) => {
  // Matches the sibling ShippingCost in summaryShipping.tsx: read the locale in
  // the leaf rather than threading it down from SummaryComponent. Without this
  // the same accordion showed two formats — "4.50 €" here, "4,50 €" above.
  const locale = useLocale();
  return (
    <h6 className="text-sm font-light">
      {newAction && "- "}
      {formatEuros(cents / 100, locale)}
    </h6>
  );
};

const ProductVariant = ({
  variantTitle,
  newVariantTitle,
  newAction,
}: {
  variantTitle: string;
  newVariantTitle: string | null;
  newAction: boolean;
}) => (
  <h6 className="text-xs tracking-wide font-light">
    {newAction ? newVariantTitle : variantTitle}
  </h6>
);

export const SummaryLine = ({ item, newAction, title, amountCents, note }: SummaryLineProps) => {
  return (
    <div className="w-full h-full flex flex-col pl-4 mt-4 gap-2">
      <div className="w-full h-full flex flex-col sm:flex-row sm:justify-between sm:items-center">
        <ProductTitle title={title} />
        {amountCents !== null && <ProductPrice cents={amountCents} newAction={newAction} />}
      </div>
      <ProductVariant
        variantTitle={item.variant_title}
        newVariantTitle={item.new_variant_title}
        newAction={newAction}
      />
      {note && (
        <p role="alert" className="text-xs text-red-600">
          {note}
        </p>
      )}
    </div>
  );
};
