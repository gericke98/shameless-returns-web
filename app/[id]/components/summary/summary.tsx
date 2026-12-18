"use client";

import { productsOrder } from "@/db/schema";
import { SummaryLine } from "./summaryLine";
import { SummaryShipping } from "./summaryShipping";
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from "@/components/ui/accordion";
import { Product } from "@/types";
import { useFeeLegs } from "../../feesContext";
import { usePortalWizard } from "../../wizardContext";
import { centsToEuros } from "@/lib/fees";
import { shownTotalEuros, type Tender } from "@/lib/agreement";
import { selectionTerms, termsOrNull } from "@/lib/selectionTerms";
import { replacementDisplay, unpriceableNote } from "@/lib/valuationDisplay";
import { useLocale, useT } from "@/lib/i18n/context";
import { formatEuros } from "@/lib/i18n";
import type { ReturnMethod } from "@/lib/returnMethods";

type Props = {
  items: (typeof productsOrder.$inferSelect)[];
  shipping: boolean;
  final: boolean;
  /**
   * The payout the customer chose, or null. Never defaulted: a null payout on
   * money coming back shows the cash total and no tender-specific line, where
   * `credito || false` once showed "Reembolso tradicional" for a choice
   * nobody made (#312875).
   */
  payout?: Tender | null;
  allProducts?: Product[];
  /**
   * The lane the customer has chosen, where a choice has been offered. This box
   * and the refund paragraph below it are rendered two lines apart on the same
   * screen, so a component that cannot see the choice states a total that
   * disagrees with the one beside it by exactly the return leg — and itemises a
   * return-shipping charge the customer is not paying. Optional: the earlier
   * windows render before the choice exists, and undefined behaves exactly as
   * before self-booking.
   */
  method?: ReturnMethod;
};

export const SummaryComponent = ({
  items,
  shipping,
  final,
  payout = null,
  allProducts = [],
  method,
}: Props) => {
  const t = useT();
  const locale = useLocale();
  // The money comes from the wizard's one valuation (lib/basket.ts) — the
  // same function the server charges from — so no figure here is derived
  // separately. The accordion bodies render rows, so those filters stay local;
  // they are the predicates the valuation itself applies.
  const wizard = usePortalWizard();
  const valuation = wizard.valuation;
  const itemsToDevolver = items.filter((item) => Boolean(item.action) && !item.confirmed);
  const itemsToCambio = items.filter((item) => item.action === "CAMBIO" && !item.confirmed);

  /** A row's amount from its own valuation, or the reason it has none. */
  const rowOf = (item: (typeof items)[number], replacement: boolean) => {
    const r = wizard.lineValuation(item.id);
    if (!r) return { amountCents: null, note: null };
    if (!r.ok) return { amountCents: null, note: unpriceableNote(t, r.failure.reason) };
    return { amountCents: replacement ? r.line.replacementCents : r.line.returnedCents, note: null };
  };

  const legs = useFeeLegs();
  // The terms the server agrees the submit from (lib/selectionTerms), so the
  // box, the paragraph under it and the charge cannot disagree. None while a
  // selected line cannot be valued: no total is shown then.
  const terms = termsOrNull(
    valuation.kind === "complete" ? selectionTerms(valuation, legs, method ?? "CORREOS", payout) : null
  );
  const totalPriceDevolver = valuation.kind === "complete" ? valuation.returnPrice : 0;
  const totalPriceCambio = valuation.kind === "complete" ? valuation.exchangePrice : 0;
  const returnLegCents = terms?.fee.returnLegCents ?? 0;
  const outboundLegCents = terms?.fee.outboundLegCents ?? 0;
  const feeCents = terms?.fee.feeCents ?? 0;
  // A self-booked return pays the outbound leg only, never the return leg.
  // The customer is paying their own courier for that journey.
  const selfBooked = method === "SELF";
  const chargeCents = selfBooked ? outboundLegCents : feeCents;
  const shippingCost = centsToEuros(chargeCents);
  // Split for display only. The charge is chargeCents; these two add up to it.
  const returnLegCost = centsToEuros(selfBooked ? 0 : returnLegCents);
  const outboundLegCost = centsToEuros(outboundLegCents);

  // The second section holds replacement items and the shipping fee, and its
  // heading has to describe whichever of those it actually contains. A pure
  // return has no replacements, so calling it "New items & Shipping" named a
  // row that was not there.
  //
  // One value drives the heading, the amount and the shipping line, because
  // they previously disagreed: the heading appended "& Shipping" only when
  // there were DEVOLUCIÓN items, while the amount added the fee whenever
  // anything was selected. An exchange-only basket was charged shipping under
  // a heading that did not mention it.
  const hasNewItems = itemsToCambio.length > 0;
  // `chargeCents > 0` because a self-booked pure return is charged nothing at
  // all: heading the section "& Shipping" and itemising "- 0.00" bills the
  // customer, on screen, for a leg they arranged and paid for themselves.
  const showsShipping =
    shipping && itemsToDevolver.length > 0 && chargeCents > 0;

  // Until a required payout is chosen there is no agreement: show the cash
  // value, never a tender's.
  const agreement = terms?.agreement ?? null;
  const finalTotal = agreement ? shownTotalEuros(agreement) : (terms?.netCents ?? 0) / 100;
  const isCredit = agreement?.tender === "credit" && agreement.netCents > 0;
  // The bonus is what credit adds on top of the cash value — only ever on
  // money coming back, never on a charge.
  const creditBonus = isCredit ? (agreement.owedCents - agreement.netCents) / 100 : 0;

  return (
    // Reduced top margin & padding on mobile, larger on desktop
    <div className="w-full h-full flex flex-col mt-2 p-1 sm:mt-5 sm:p-2">
      <h3 className="text-sm tracking-wider">{t.summary.heading}</h3>

      <Accordion type="multiple" className="w-full mt-2 sm:mt-4 space-y-1">
        {/* Productos a devolver */}
        <AccordionItem
          value="productos_devolver"
          className="border-b rounded-lg"
        >
          <AccordionTrigger className="w-full px-2 py-1">
            <div className="flex flex-row w-full justify-between items-center">
              {/* Left side (multiline text, left-aligned) */}
              <span className="font-medium text-left w-full">
                {t.summary.toReturn} <br />
                <span className="font-normal text-xs text-gray-600"></span>
              </span>

              {/* Right side (total, right-aligned) */}
              <span className="font-semibold text-sm text-right mt-1 sm:mt-0 w-full">
                {terms ? formatEuros(totalPriceDevolver, locale) : "—"}
              </span>
            </div>
          </AccordionTrigger>
          <AccordionContent className="mt-1 sm:mt-2">
            {itemsToDevolver.map((item) => (
              <SummaryLine
                key={item.id}
                item={item}
                newAction={false}
                title={item.title}
                {...rowOf(item, false)}
              />
            ))}
          </AccordionContent>
        </AccordionItem>

        {/* Nuevos productos & Logística */}
        <AccordionItem value="productos_cambio" className="border-b">
          <AccordionTrigger className="w-full px-2 py-1">
            <div className="flex flex-row w-full justify-between items-center">
              {/* Left side (multiline text, left-aligned) */}
              <span className="font-medium text-left w-full">
                {hasNewItems
                  ? `${t.summary.newProducts}${
                      showsShipping ? ` ${t.summary.andLogistics}` : ""
                    }`
                  : t.summary.shipping}
                <span className="font-normal text-xs text-gray-600"></span>
              </span>

              {/* Right side (total, right-aligned) */}
              <span className="font-semibold text-sm text-right mt-1 sm:mt-0 w-full">
                {terms
                  ? `${totalPriceCambio > 0 || showsShipping ? "-" : ""}${formatEuros(
                      showsShipping ? totalPriceCambio + shippingCost : totalPriceCambio,
                      locale
                    )}`
                  : "—"}
              </span>
            </div>
          </AccordionTrigger>
          <AccordionContent className="mt-1 sm:mt-2">
            {itemsToCambio.map((item) => (
              <SummaryLine
                key={item.id}
                item={item}
                newAction={true}
                title={replacementDisplay(allProducts, wizard.facts, item.new_variant_id).title ?? ""}
                {...rowOf(item, true)}
              />
            ))}
            {showsShipping && (
                <SummaryShipping
                  returnCost={returnLegCost}
                  outboundCost={outboundLegCost}
                />
              )}
          </AccordionContent>
        </AccordionItem>
      </Accordion>

      {/* Crédito en tienda */}
      {isCredit && (
        <div className="w-full flex flex-row justify-between items-center mt-3 sm:mt-4">
          <span className="font-semibold text-sm">{t.summary.bonus}</span>
          <span className="font-semibold text-sm">
            {formatEuros(creditBonus, locale)}
          </span>
        </div>
      )}

      {/* Total row */}
      {/* White rather than grey. It needs the border to still read as a box:
          the card behind it is the off-white paper texture, not pure white. */}
      {/* No total while any selected line cannot be valued: an incomplete
          basket has no aggregate money (lib/basket.ts). */}
      {terms && (
        <div className="bg-white border border-gray-200 flex flex-row justify-between items-center px-1 py-2 my-3 sm:px-2 sm:py-3 sm:my-4 rounded-sm">
          <span className="font-semibold">
            {finalTotal > 0 ? t.summary.totalRefund : t.summary.totalToPay}
          </span>
          <span className="font-semibold">
            {formatEuros(Math.abs(finalTotal), locale)}
          </span>
        </div>
      )}

      {!final && (
        <span className="text-xs font-light">{t.summary.provisional}</span>
      )}
      <span className="border w-full border-gray-300 my-3" />
    </div>
  );
};
