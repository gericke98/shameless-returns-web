"use client";
import Image from "next/image";
import { FormInput } from "../../../components/formInput";
import { FormSelect } from "../../../components/formSelect";
import { FormSelectSize } from "../../../components/formSelectSize";
import { useState, useRef, useEffect, useMemo } from "react";
import { DialogFooter } from "@/components/ui/dialog";
import { Product } from "@/types";
import { productsOrder } from "@/db/schema";
import { clearLineSelection, setLineSelection } from "@/actions/lines";
import { sharedRefusalKey, useCallAction } from "@/lib/callAction";
import {
  offered,
  openingIntent,
  resolveIntent,
  seedExchange,
  type ExchangeIntent,
} from "@/lib/exchangeSelection";
import type { ReasonKey } from "@/placeholder";
import { ACTIONS, REASON_KEYS } from "@/placeholder";
import { useT } from "@/lib/i18n/context";
import { toReasonKey } from "@/lib/reasons";
import {
  indexCatalogue,
  replacementPriceForVariant,
  type PricedLine,
} from "@/lib/replacementPricing";

type Props = {
  /** The original garment as the page loaded it; null when it was not. Its
   *  identity comes from `orderProduct.productId`, never from this object. */
  product: Product | null;
  orderProduct: typeof productsOrder.$inferSelect;
  changed: boolean;
  setChanged: React.Dispatch<React.SetStateAction<boolean>>;
  onSuccess: () => void;
  onItemChange?: (updatedItem: typeof productsOrder.$inferSelect) => void;
  allProducts: Product[];
  /** Same order-wide ratio ProductLineClient receives — see
   *  ProductLineProps.fallbackRatio in types/index.ts for why it must be the
   *  identical value the summary/Stripe total is priced from. */
  fallbackRatio: number | null;
};

export const FormProduct = ({
  product,
  orderProduct,
  changed,
  setChanged,
  onSuccess,
  onItemChange,
  allProducts,
  fallbackRatio,
}: Props) => {
  const t = useT();
  const [action, setAction] = useState<string | null>(
    orderProduct.action === "CAMBIO" ? ACTIONS.CHANGE : ACTIONS.RETURN
  );
  // The persisted reason is a REASON_KEYS key, not a sentence. Legacy rows hold
  // the old Spanish sentence, so normalise to a key that actually exists as an
  // option in the select below.
  const [motivo, setMotivo] = useState<string>(toReasonKey(orderProduct.reason));
  // What the customer wants, as intent (lib/exchangeSelection.ts). Starts from
  // the line as saved, and starts again whenever the line's saved selection
  // changes — the previous saved selection is kept so the change is noticed
  // during render
  // (https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes).
  // A refresh carrying the SAME saved selection keeps the customer's pick.
  const [intent, setIntent] = useState<ExchangeIntent>(() => openingIntent(orderProduct));
  // Keyed on the saved variant ID only: its title is display data, and a
  // label-only refresh must not throw away the customer's unsaved pick.
  const [intentFrom, setIntentFrom] = useState(orderProduct.new_variant_id);
  if (intentFrom !== orderProduct.new_variant_id) {
    setIntentFrom(orderProduct.new_variant_id);
    setIntent(openingIntent(orderProduct));
  }
  // What is shown and submitted: the intent against the CURRENT catalogue. The
  // size select's value is the submitted variant's id and its label that
  // variant's own title; nothing resolved shows the placeholder and submits "".
  const { product: new_product_change, variant: chosenVariant } = resolveIntent(
    intent,
    orderProduct,
    product,
    allProducts
  );
  const variantId = chosenVariant?.id ?? "";
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  /** Switching to an exchange starts on the original garment, unless something is already asked for. */
  const handleActionChange = (value: string) => {
    setAction(value);
    if (value === ACTIONS.CHANGE) setIntent((current) => seedExchange(current, orderProduct));
  };

  // Close dropdown when clicking outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node)
      ) {
        setIsDropdownOpen(false);
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  const [saveError, setSaveError] = useState<string | null>(null);
  const callAction = useCallAction();

  /** A refusal or no answer: the dialog stays open, nothing is voided, no callbacks. */
  const showRefusal = (reason: string) => {
    if (reason === "no-session") return;
    if (reason === "not-editable") return setSaveError(t.action.notEditable);
    if (reason === "variant-not-offered") return setSaveError(t.action.variantNotOffered);
    if (reason === "replacement-unavailable") return setSaveError(t.action.replacementUnavailable);
    if (reason === "stock-unreadable") return setSaveError(t.action.stockUnreadable);
    setSaveError(t.action[sharedRefusalKey(reason) ?? "failed"]);
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setIsSubmitting(true);
    setSaveError(null);
    const formData = new FormData(e.currentTarget);
    const isExchange = formData.get("accion") === ACTIONS.CHANGE;

    try {
      const outcome = await callAction(setLineSelection, {
        expectedOrderId: orderProduct.orderId ?? "",
        rowId: orderProduct.id,
        action: isExchange ? "CAMBIO" : "DEVOLUCIÓN",
        reason: String(formData.get("motivo") ?? "") as ReasonKey,
        notes: String(formData.get("notas") ?? ""),
        ...(isExchange ? { newVariantId: String(formData.get("variantId") ?? "") } : {}),
      });
      if (outcome.kind === "unknown") return setSaveError(t.action.notSaved);
      if (!outcome.result.ok) return showRefusal(outcome.result.reason);
      setChanged(!changed);
      if (onItemChange) {
        // Create a proper structure for the updated item based on console logs
        const updatedItem = {
          id: orderProduct.id,
          orderId: orderProduct.orderId,
          variant_id: orderProduct.variant_id,
          variant_title: orderProduct.variant_title,
          action: formData.get("accion") as string,
          reason: formData.get("motivo") as string,
          new_variant_id: formData.get("variantId") as string,
          new_variant_title: chosenVariant?.title ?? "",
          confirmed: orderProduct.confirmed,
          products: [
            {
              id: orderProduct.id,
              orderId: orderProduct.orderId,
              variant_id: orderProduct.variant_id,
              variant_title: orderProduct.variant_title,
              action: formData.get("accion") as string,
              reason: formData.get("motivo") as string,
              new_variant_id: formData.get("variantId") as string,
              new_variant_title: chosenVariant?.title ?? "",
              confirmed: orderProduct.confirmed,
            },
          ],
        };
        // Use type assertion to bypass TypeScript type checking
        onItemChange(updatedItem as any);
      }
      onSuccess();
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAnular = async () => {
    setIsSubmitting(true);
    setSaveError(null);
    try {
      const outcome = await callAction(clearLineSelection, {
        expectedOrderId: orderProduct.orderId ?? "",
        rowId: orderProduct.id,
      });
      if (outcome.kind === "unknown") return setSaveError(t.action.notSaved);
      if (!outcome.result.ok) return showRefusal(outcome.result.reason);
      setChanged(!changed);
      if (onItemChange) {
        // Create a proper structure with products array
        const updatedItem = {
          ...orderProduct,
          products: [orderProduct],
        };
        onItemChange(updatedItem);
      }
      onSuccess();
    } finally {
      setIsSubmitting(false);
    }
  };

  // The select's values are variant ids. The "Select a size" placeholder ("")
  // is not a variant and changes nothing: the select is controlled by the
  // resolved variant, so it keeps showing what will be submitted.
  const handleSizeChange = (id: string) => {
    if (!new_product_change) return;
    if (new_product_change.variants.edges.some((v) => v.node.id === id)) {
      setIntent({ kind: "picked", productId: new_product_change.id, variantId: id });
    }
  };

  const sizeStock =
    new_product_change?.variants.edges.map((variant) => ({
      value: variant.node.id,
      label: variant.node.title,
      disabled: !offered(new_product_change, variant.node),
    })) || [];

  const showNewProduct = action === ACTIONS.CHANGE && motivo !== "";

  // Hoisted so the index is not rebuilt on every render of the dropdown's
  // option list below.
  const catalogueIndex = useMemo(
    () => indexCatalogue(allProducts),
    [allProducts]
  );

  // The "Selected Product Preview" price, for whichever variant is actually
  // chosen (variantId) rather than the new product's first variant — this
  // used to show list price for a garment the customer would be charged the
  // sale-adjusted price for.
  //
  // Display-only: the price itself comes straight from
  // replacementPriceForVariant, which tests/replacementPricing.test.ts
  // exhaustively unit-tests (paid/ratio/median/none bases). Deliberately not
  // covered by a render test here — FormProduct's stateful, stock-aware size
  // selection makes a faithful harness for this specific call site
  // disproportionate to the risk (R15).
  const previewPrice = useMemo(() => {
    if (!new_product_change) return null;
    const selectedVariantId =
      variantId || new_product_change.variants.edges[0]?.node.id || null;
    return replacementPriceForVariant(
      orderProduct as unknown as PricedLine,
      selectedVariantId,
      catalogueIndex,
      fallbackRatio
    ).price;
  }, [orderProduct, variantId, new_product_change, catalogueIndex, fallbackRatio]);

  return (
    <div className="relative">
      <form
        className="mt-10 w-full flex flex-col gap-5"
        onSubmit={handleSubmit}
      >
        <input
          type="hidden"
          name="oldVariantId"
          value={orderProduct.variant_id}
          readOnly
        />
        <input type="hidden" name="id" value={orderProduct.id} readOnly />
        {/* The order this line belongs to. `name="id"` above is the
            productsorder ROW id, which a portal session cannot be checked
            against — the session names an order. */}
        <input
          type="hidden"
          name="orderId"
          value={orderProduct.orderId ?? ""}
          readOnly
        />
        <input type="hidden" name="variantId" value={variantId} readOnly />

        <FormSelect
          name="accion"
          title={t.dialog.actionTitle}
          options={[
            { value: ACTIONS.CHANGE, label: t.dialog.actionChange },
            { value: ACTIONS.RETURN, label: t.dialog.actionReturn },
          ]}
          valueini={action || ACTIONS.CHANGE}
          onChange={handleActionChange}
        />

        <FormSelect
          name="motivo"
          title={
            action === ACTIONS.CHANGE
              ? t.dialog.reasonChange
              : t.dialog.reasonReturn
          }
          options={REASON_KEYS.map((key) => ({
            value: key,
            label: t.reasons[key],
          }))}
          valueini={motivo}
          onChange={setMotivo}
        />

        <FormInput name="notas" title={t.dialog.notes} icon={false} valueini="" />

        {showNewProduct && (
          <div className="w-full flex flex-col mt-8 gap-3">
            <h3 className="text-base font-bold">
              {t.dialog.newProductHeading}
            </h3>

            {/* Custom Dropdown with Images */}
            <div className="w-full">
              <label
                htmlFor="newProduct"
                className="block text-sm font-medium text-gray-700 mb-1"
              >
                {t.dialog.selectProduct}
              </label>

              <div className="relative" ref={dropdownRef}>
                {/* Dropdown Button */}
                <button
                  type="button"
                  className="w-full px-3 py-2 border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-indigo-500 focus:border-indigo-500 flex items-center justify-between"
                  onClick={() => setIsDropdownOpen(!isDropdownOpen)}
                >
                  <div className="flex items-center">
                    {new_product_change?.id ? (
                      <>
                        <div className="relative w-8 h-8 mr-2">
                          <Image
                            src={new_product_change.image.src}
                            alt={new_product_change.title}
                            fill
                            sizes="32px"
                            className="object-cover rounded-sm"
                          />
                        </div>
                        <span>{new_product_change.title}</span>
                      </>
                    ) : (
                      <span className="text-gray-500">
                        {t.dialog.selectProductPlaceholder}
                      </span>
                    )}
                  </div>
                  <svg
                    className={`h-5 w-5 text-gray-400 transition-transform ${
                      isDropdownOpen ? "rotate-180" : ""
                    }`}
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 20 20"
                    fill="currentColor"
                  >
                    <path
                      fillRule="evenodd"
                      d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z"
                      clipRule="evenodd"
                    />
                  </svg>
                </button>

                {/* Hidden input for form submission */}
                <input
                  type="hidden"
                  name="newProduct"
                  value={new_product_change?.id || ""}
                />

                {/* Dropdown Options */}
                {isDropdownOpen && (
                  <div className="absolute z-10 mt-1 w-full bg-white shadow-lg max-h-60 rounded-md py-1 text-base overflow-auto focus:outline-none sm:text-sm">
                    {allProducts
                      .map((p) => {
                        // Calculate total stock across all variants
                        const totalStock = p.variants.edges.reduce(
                          (sum, v) => sum + v.node.inventoryQuantity,
                          0
                        );

                        // Offered while any of its sizes is (the same
                        // predicate the server checks the choice against).
                        const hasStock = p.variants.edges.some((v) => offered(p, v.node));

                        // Get the first variant with stock or the first variant if none have stock
                        const firstVariant = p.variants.edges[0]?.node;
                        // Priced against this line's own pairing (its paid
                        // price / discount depth), not the catalogue's raw
                        // list price — a raw price here showed €55 for a
                        // garment the customer would actually pay €42.75 for.
                        //
                        // Display-only: the price itself comes straight from
                        // replacementPriceForVariant, which
                        // tests/replacementPricing.test.ts exhaustively
                        // unit-tests. Deliberately not covered by a render
                        // test here — FormProduct's stateful, stock-aware
                        // size selection makes a faithful harness for this
                        // dropdown disproportionate to the risk (R15).
                        const price = firstVariant
                          ? String(
                              replacementPriceForVariant(
                                orderProduct as unknown as PricedLine,
                                firstVariant.id,
                                catalogueIndex,
                                fallbackRatio
                              ).price
                            )
                          : "";

                        return {
                          product: p,
                          totalStock,
                          hasStock,
                          price,
                        };
                      })
                      // Sort by total stock (highest first)
                      .sort((a, b) => b.totalStock - a.totalStock)
                      .map(({ product: p, hasStock, price }) => (
                        <div
                          key={p.id}
                          className={`relative py-2 pl-3 pr-9 flex items-center ${
                            new_product_change?.id === p.id ? "bg-cyan-50" : ""
                          } ${
                            hasStock
                              ? "cursor-pointer hover:bg-gray-100"
                              : "cursor-not-allowed opacity-50"
                          }`}
                          onClick={() => {
                            if (hasStock) {
                              // This product, at whatever size is offered first.
                              setIntent({ kind: "auto", productId: p.id });
                              setIsDropdownOpen(false);
                            }
                          }}
                        >
                          <div className="flex items-center w-full">
                            <div className="relative w-8 h-8 mr-2 flex-shrink-0">
                              <Image
                                src={p.image.src}
                                alt={p.title}
                                fill
                                sizes="32px"
                                className="object-cover rounded-sm"
                              />
                            </div>
                            <div className="flex flex-col">
                              <span className="block truncate">{p.title}</span>
                              <span className="text-xs text-gray-500">
                                {price} €
                              </span>
                            </div>
                          </div>

                          {new_product_change?.id === p.id && (
                            <span className="absolute inset-y-0 right-0 flex items-center pr-4 text-shameless-orange">
                              <svg
                                className="h-5 w-5"
                                xmlns="http://www.w3.org/2000/svg"
                                viewBox="0 0 20 20"
                                fill="currentColor"
                              >
                                <path
                                  fillRule="evenodd"
                                  d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                                  clipRule="evenodd"
                                />
                              </svg>
                            </span>
                          )}
                        </div>
                      ))}
                  </div>
                )}
              </div>

              {/* Selected Product Preview */}
              {new_product_change?.id && (
                <div className="mt-3 flex items-center p-2 border border-gray-200 rounded-md">
                  <div className="relative w-12 h-12 mr-3">
                    <Image
                      src={new_product_change.image.src}
                      alt={new_product_change.title}
                      fill
                      sizes="48px"
                      className="object-cover rounded-sm"
                    />
                  </div>
                  <div>
                    <p className="text-sm font-medium">
                      {new_product_change.title}
                    </p>
                    <p className="text-xs text-gray-500">
                      {previewPrice ?? ""} €
                    </p>
                  </div>
                </div>
              )}
            </div>

            {new_product_change && (
              <FormSelectSize
                name="newSize"
                title={t.dialog.newSize}
                options={sizeStock}
                value={variantId}
                onChange={handleSizeChange}
              />
            )}
          </div>
        )}

        {saveError && (
          <p role="alert" className="text-sm text-red-600 mt-4">
            {saveError}
          </p>
        )}

        <button
          type="submit"
          disabled={isSubmitting}
          className="bg-white text-black border border-black py-3 rounded-full hover:bg-gray-100 focus:bg-gray-100 transition-colors flex items-center justify-center w-full mt-8 font-bold"
        >
          {t.dialog.confirm}
        </button>

        <DialogFooter className="w-full" />
      </form>

      <button
        onClick={handleAnular}
        disabled={isSubmitting}
        // Secondary to the confirm button above, which is white-on-black-border.
        // A grey border and grey text keep the two distinguishable now that the
        // primary is no longer a filled colour.
        className="bg-white text-gray-600 border border-gray-300 py-3 rounded-full hover:bg-gray-100 focus:bg-gray-100 transition-colors flex items-center justify-center w-full -mt-2 mb-2 font-bold"
      >
        {t.dialog.clear}
      </button>

      {isSubmitting && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-white bg-opacity-80 z-10">
          <svg
            className="animate-spin h-8 w-8 text-shameless-orange"
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
          >
            <circle
              className="opacity-25"
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              strokeWidth="4"
            ></circle>
            <path
              className="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8v8H4z"
            ></path>
          </svg>
          <span className="mt-2 text-sm text-shameless-orange">{t.common.processing}</span>
        </div>
      )}
    </div>
  );
};
