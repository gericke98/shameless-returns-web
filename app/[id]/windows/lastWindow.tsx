import { memo } from "react";
import { Progress } from "@/components/ui/progress";
import { productsOrder } from "@/db/schema";
import { Product } from "@/types";
import { SummaryComponent } from "../components/summary/summary";
import { ProductLineClient } from "../components/productLineClient";
import { FaArrowAltCircleLeft } from "react-icons/fa";
import { shownTotalEuros } from "@/lib/agreement";
import { useLocale, useT } from "@/lib/i18n/context";
import { formatEuros } from "@/lib/i18n";
import { usePortalWizard } from "../wizardContext";

type Props = {
  items: (typeof productsOrder.$inferSelect & { newp?: Product })[];
  onItemChange?: (updatedItem: typeof productsOrder.$inferSelect) => void;
  id: string;
  allProducts: Product[];
};

const LastWindowBase = ({ items, onItemChange, allProducts }: Props) => {
  const wizard = usePortalWizard();
  const t = useT();
  const locale = useLocale();
  // The wizard never renders this step while a required payout is missing
  // (currentStep in lib/portalWizard), so the agreement exists here. The
  // number on screen is the number the server agrees and Stripe takes.
  const agreement = wizard.terms?.agreement ?? null;
  const finalTotal = agreement ? shownTotalEuros(agreement) : 0;

  return (
    <div className="w-full h-full flex flex-col mb-3">
      <Progress value={100} />
      <FaArrowAltCircleLeft
        size={25}
        className="mt-4 cursor-pointer"
        onClick={wizard.back}
      />
      <h3 className="font-bold text-2xl text-left mt-1">{t.last.title}</h3>
      <div className="w-full h-full mt-5 rounded-xl hover:cursor-pointer flex flex-col gap-4">
        {items.map(
          (product) =>
            product.action &&
            !product.confirmed && (
              <ProductLineClient
                key={product.id}
                orderProduct={product}
                product={product.newp ?? null}
                onItemChange={onItemChange}
                allProducts={allProducts}
              />
            )
        )}
      </div>
      <span className="border-b border-slate-200 w-full" />
      {/* The lane the customer confirms: the one the submit binds (shownTerms
          method) and the server books. Shown here so a lane the server changed
          (terms-changed) is visible on the screen they confirm again. */}
      <p className="mt-2 text-xs sm:text-sm" data-testid="return-method">
        <span className="font-semibold">{t.second.title}:</span>{" "}
        {wizard.method === "AMPHORA" ? t.second.pickup : t.second.dropoff}
      </p>
      <div className="w-full mt-2 flex flex-col">
        {items.some((item) => item.action !== null) && (
          <SummaryComponent
            items={items}
            shipping={true}
            final={true}
            payout={wizard.payout}
            allProducts={allProducts}
          />
        )}
        {finalTotal < 0 ? (
          <div className="w-full flex flex-col">
            <h3 className="font-bold text-base">{t.last.exchangeTitle}</h3>
            <p className="text-black text-sm mt-2">
              <span className="font-bold">{t.last.exchangeBodyBold}</span>{" "}
              {t.last.exchangeBodyRest}{" "}
            </p>
          </div>
        ) : !agreement || agreement.netCents <= 0 ? null : agreement.tender === "credit" ? (
          <div className="w-full flex flex-col">
            <h3 className="font-bold text-base">{t.last.creditTitle}</h3>
            <p className="text-black text-sm">
              {t.last.creditBodyStart}{" "}
              <span className="font-bold">
                {formatEuros(finalTotal, locale)}{" "}
              </span>
              {t.last.creditBodyMid}{" "}
              <span className="font-bold">{t.last.creditBodyEnd}</span>
            </p>
          </div>
        ) : (
          <div className="w-full flex flex-col">
            <h3 className="font-bold text-base">{t.last.refundTitle}</h3>
            <p className="text-black text-sm">
              {t.last.refundBodyStart}{" "}
              <span className="font-bold">
                {formatEuros(finalTotal, locale)}{" "}
              </span>
              {t.last.refundBodyMid}{" "}
              <span className="font-bold">{t.last.refundBodyEnd}</span>
            </p>
            <p className="text-black text-sm mt-2">
              {t.last.refundDelayStart}{" "}
              <span className="font-bold">{t.last.refundDelayBold}</span>{" "}
              {t.last.refundDelayEnd}
            </p>
          </div>
        )}
      </div>
    </div>
  );
};

export const LastWindow = memo(LastWindowBase);
