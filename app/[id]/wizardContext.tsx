"use client";

// The portal wizard, provided to every window: React's "Scaling up with a
// reducer and context" pattern. ClientOrder owns the reducer; each window reads
// the current step, the terms and the actions it needs, instead of position,
// credito and method being threaded through four layers of props (which is
// how five different components each came to move the step on their own).
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useState } from "react";
import type { Tender } from "@/lib/agreement";
import { valueBasket, type BasketValuation, type LineValuation } from "@/lib/basket";
import { offerFacts, withDirectFacts, type VariantFacts } from "@/lib/variantFacts";
import { offerProducts } from "@/lib/exchangeSelection";
import { confirmedAmountOf, type ConfirmedAmount } from "@/lib/confirmedAmounts";
import { shownTermsOf, type ShownTerms } from "@/lib/shownTerms";
import { storedTabCommand, submitRequest, type TabCommand } from "@/lib/submitCommand";
import {
  canContinue,
  canSubmit,
  currentCommand,
  currentStep,
  initialWizard,
  wizardReducer,
  type Step,
  type WizardContext,
} from "@/lib/portalWizard";
import type { NewReturnMethod } from "@/lib/returnMethods";
import { selectionTerms, termsOrNull, type SelectionTerms } from "@/lib/selectionTerms";
import type { OrderItem, Product } from "@/types";
import { useDeliveryDraft, useFeeLegs } from "./feesContext";

export type PortalWizard = {
  /** The step to render — derived, so it can never be past a missing payout. */
  readonly step: Step;
  readonly payout: Tender | null;
  /** Our lane for this order (CORREOS or AMPHORA): never SELF for a new return. */
  readonly method: NewReturnMethod;
  /**
   * The facts every surface prices from: the offer list's variants projected
   * through the one fact mapper, with the page's direct reads (every original,
   * every saved replacement) on top (rev 3 R3).
   */
  readonly facts: VariantFacts;
  /** THE valuation of the current selection (lib/basket.ts). No surface does its own maths. */
  readonly valuation: BasketValuation;
  /** One selected line's own valuation, by `productsorder.id`; undefined when it is not selected. */
  lineValuation(productsorderId: number): LineValuation | undefined;
  /** A confirmed line's amount, from what was persisted — never revalued (R6). */
  confirmedAmount(productsorderId: number): ConfirmedAmount;
  /**
   * The same terms the server agrees the submit from (lib/selectionTerms).
   * Null while any selected line cannot be valued, or when its amounts do not
   * fit (`invalid-input`, rev 4.5 F2): there are no terms then.
   */
  readonly terms: SelectionTerms | null;
  /** What the submit sends as `shownTerms` (R5); null until there is an agreement. */
  readonly shownTerms: ShownTerms | null;
  readonly canContinue: boolean;
  readonly canSubmit: boolean;
  /** F4-2 R5: the submit command for exactly what is on screen, with its request (null until the summary step mints it). */
  readonly command: TabCommand | null;
  next(): void;
  back(): void;
  itemChanged(): void;
  addressSaved(): void;
  choosePayout(payout: Tender): void;
  payoutRefused(): void;
  /** The server answered `command-spent` / `command-reused`: a new command is minted. */
  commandSpent(): void;
  /** The submit was answered with a page to go to: this tab's command is done. */
  commandAnswered(): void;
  /**
   * The server's terms differ from the ones on screen (`terms-changed`): adopt
   * its method, drop the in-progress delivery draft so the fee legs come from
   * the stored (revalidated) order, void the payout (and the command: other
   * terms are another command), and confirm again. The selection itself
   * arrives as refreshed props from the same revalidation.
   */
  termsChanged(terms: ShownTerms): void;
  /** True after a `terms-changed` refusal, until the selection is edited: say why the customer must confirm again. */
  readonly termsNotice: boolean;
};

/** R5: per order, per tab — a reload keeps the command, so a submit that got no answer is sent again as itself. */
const commandKey = (orderId: string) => `return-command:${orderId}`;
const storedCommand = (orderId: string): TabCommand | null => {
  try {
    return typeof window === "undefined" ? null : storedTabCommand(window.sessionStorage.getItem(commandKey(orderId)));
  } catch {
    return null;
  }
};

const WizardCtx = createContext<PortalWizard | null>(null);

export function PortalWizardProvider({
  orderId,
  items,
  allProducts,
  facts: directFacts,
  confirmedAmounts,
  defaultMethod,
  children,
}: {
  orderId: string;
  items: OrderItem[];
  allProducts: Product[];
  /** Our lane for this order (CORREOS or AMPHORA), resolved by the server at page load. */
  defaultMethod: NewReturnMethod;
  /** Read by the page, after its access check: every original and saved replacement. */
  facts: VariantFacts;
  confirmedAmounts: Readonly<Record<number, ConfirmedAmount>>;
  children: React.ReactNode;
}) {
  // Our lane comes from the server (page.tsx `defaultMethodFor`), so the terms
  // on screen bind the method it will actually book (rev 3 R5). The command
  // this tab stored for the order, if any, is restored with the request it was
  // minted for (F4-2 R5, Codex r2 B6).
  const [state, dispatch] = useReducer(wizardReducer, defaultMethod, (lane) => initialWizard(lane, storedCommand(orderId)));
  // A page reload with a new address can resolve another lane: follow it.
  const [laneFrom, setLaneFrom] = useState(defaultMethod);
  if (laneFrom !== defaultMethod) {
    setLaneFrom(defaultMethod);
    dispatch({ type: "laneResolved", lane: defaultMethod });
  }
  const legs = useFeeLegs();
  const { setDraft } = useDeliveryDraft();

  // Every product that supplies picker options goes through the one fact
  // mapper: exactly the products the picker shows (`offerProducts`, rev 4.5
  // F3) — the offer list's, else each line's original garment as the page
  // loaded it (`newp`, which may be outside the offer list's pages) — so every
  // size the picker offers is priced from the product it is shown on. Direct
  // reads take precedence (R3).
  const facts = useMemo(
    () => withDirectFacts(offerFacts(offerProducts(allProducts, items.map((item) => item.newp))), directFacts),
    [allProducts, items, directFacts]
  );
  const valuation = useMemo(() => valueBasket(items, facts), [items, facts]);
  const terms = useMemo(
    () => termsOrNull(valuation.kind === "complete" ? selectionTerms(valuation, legs, state.payout) : null),
    [valuation, legs, state.payout]
  );
  const shownTerms = useMemo(() => {
    if (!terms?.agreement) return null;
    const replacementOf = new Map(items.map((item) => [Number(item.id), item.new_variant_id]));
    return shownTermsOf(terms.agreement, state.method, (id) => replacementOf.get(id));
  }, [terms, items, state.method]);
  /** The canonical request a submit would send now; null while there are no terms. */
  const request = useMemo(
    () => (shownTerms ? submitRequest({ payout: state.payout, shownTerms }) : null),
    [shownTerms, state.payout]
  );
  const command = currentCommand(state, request);
  const resultsById = useMemo(
    () => new Map(valuation.results.map((r) => [r.id, r])),
    [valuation]
  );
  const lineValuation = useCallback((id: number) => resultsById.get(id), [resultsById]);
  const confirmedAmount = useCallback(
    (id: number) => confirmedAmountOf(confirmedAmounts, id),
    [confirmedAmounts]
  );
  const hasItems = valuation.hasItems;
  // Priceable means terms exist: a complete basket whose agreement fits (rev 4.5 F2).
  const priceable = terms !== null;
  // React's "adjusting state when a prop changes": the selection arrives as
  // props after the server saves it, so the moment it becomes empty is seen
  // here, during render, not in an effect (which would paint the stale step
  // first).
  const [hadItems, setHadItems] = useState(hasItems);
  if (hadItems !== hasItems) {
    setHadItems(hasItems);
    if (!hasItems) dispatch({ type: "selectionEmptied" });
  }
  const payoutRequired = terms?.payoutRequired ?? false;
  const ctx: WizardContext = useMemo(
    () => ({ hasItems, payoutRequired, priceable }),
    [hasItems, payoutRequired, priceable]
  );

  const next = useCallback(() => dispatch({ type: "next", ctx }), [ctx]);
  const back = useCallback(() => dispatch({ type: "back", ctx }), [ctx]);
  const addressSaved = useCallback(() => dispatch({ type: "addressSaved", ctx }), [ctx]);
  const [termsNotice, setTermsNotice] = useState(false);
  const itemChanged = useCallback(() => {
    dispatch({ type: "itemChanged" });
    setTermsNotice(false);
  }, []);
  const choosePayout = useCallback(
    (payout: Tender) => dispatch({ type: "payoutChosen", payout }),
    []
  );
  const payoutRefused = useCallback(() => dispatch({ type: "payoutRefused" }), []);
  const commandSpent = useCallback(() => dispatch({ type: "commandSpent" }), []);
  const commandAnswered = useCallback(() => {
    try {
      window.sessionStorage.removeItem(commandKey(orderId));
    } catch {
      // Storage unavailable: nothing was kept.
    }
  }, [orderId]);

  const step = currentStep(state, ctx);
  // R5: the summary step mints the command for the request on screen, unless
  // the tab holds one for exactly that request; the tab keeps both
  // (sessionStorage) until another is minted or the server answers.
  useEffect(() => {
    if (step === "summary" && request !== null && command === null) {
      dispatch({ type: "commandMinted", command: { id: crypto.randomUUID(), request } });
    }
  }, [step, request, command]);
  useEffect(() => {
    try {
      if (state.command) window.sessionStorage.setItem(commandKey(orderId), JSON.stringify(state.command));
      else window.sessionStorage.removeItem(commandKey(orderId));
    } catch {
      // Storage unavailable (private mode): the command lives as long as this page.
    }
  }, [orderId, state.command]);
  const termsChanged = useCallback(
    (serverTerms: ShownTerms) => {
      dispatch({ type: "termsChanged", terms: serverTerms });
      // The draft is what was being TYPED; the server priced the stored order.
      setDraft(null);
      setTermsNotice(true);
    },
    [setDraft]
  );

  const value = useMemo<PortalWizard>(
    () => ({
      step,
      payout: state.payout,
      method: state.method,
      facts,
      valuation,
      lineValuation,
      confirmedAmount,
      terms,
      shownTerms,
      canContinue: canContinue(state, ctx),
      canSubmit: canSubmit(state, ctx),
      command,
      next,
      back,
      itemChanged,
      addressSaved,
      choosePayout,
      payoutRefused,
      commandSpent,
      commandAnswered,
      termsChanged,
      termsNotice,
    }),
    [termsNotice, state, command, step, ctx, facts, valuation, lineValuation, confirmedAmount, terms, shownTerms, next, back, itemChanged, addressSaved, choosePayout, payoutRefused, commandSpent, commandAnswered, termsChanged]
  );

  return <WizardCtx.Provider value={value}>{children}</WizardCtx.Provider>;
}

export function usePortalWizard(): PortalWizard {
  const wizard = useContext(WizardCtx);
  if (!wizard) throw new Error("usePortalWizard must be used inside PortalWizardProvider");
  return wizard;
}
