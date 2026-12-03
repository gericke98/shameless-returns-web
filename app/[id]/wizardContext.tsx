"use client";

// The portal wizard, provided to every window: React's "Scaling up with a
// reducer and context" pattern. ClientOrder owns the reducer; each window reads
// the current step, the terms and the actions it needs, instead of position,
// credito and method being threaded through four layers of props (which is
// how five different components each came to move the step on their own).
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useState } from "react";
import type { Tender } from "@/lib/agreement";
import { valueBasket } from "@/lib/basket";
import {
  canContinue,
  canSubmit,
  currentStep,
  initialWizard,
  wizardReducer,
  type Step,
  type WizardContext,
} from "@/lib/portalWizard";
import type { ReturnMethod } from "@/lib/returnMethods";
import { selectionTerms, type SelectionTerms, type ValuedBasket } from "@/lib/selectionTerms";
import type { OrderItem, Product } from "@/types";
import { useFeeLegs } from "./feesContext";

export type PortalWizard = {
  /** The step to render — derived, so it can never be past a missing payout. */
  readonly step: Step;
  readonly payout: Tender | null;
  readonly method: ReturnMethod;
  readonly basket: ValuedBasket;
  /** The same terms the server agrees the submit from (lib/selectionTerms). */
  readonly terms: SelectionTerms;
  readonly canContinue: boolean;
  readonly canSubmit: boolean;
  /** F4-2 R5: the submit command for this selection (null until the summary step mints it). */
  readonly commandId: string | null;
  next(): void;
  back(): void;
  itemChanged(): void;
  addressSaved(): void;
  choosePayout(payout: Tender): void;
  chooseMethod(method: ReturnMethod): void;
  payoutRefused(): void;
  /** The server answered `command-spent` / `command-reused`: a new command is minted. */
  commandSpent(): void;
  /** The submit was answered with a page to go to: this tab's command is done. */
  commandAnswered(): void;
};

/** R5: per order, per tab — a reload keeps the command, so a submit that got no answer is sent again as itself. */
const commandKey = (orderId: string) => `return-command:${orderId}`;
const storedCommand = (orderId: string): string | null => {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage.getItem(commandKey(orderId));
  } catch {
    return null;
  }
};

const WizardCtx = createContext<PortalWizard | null>(null);

export function PortalWizardProvider({
  orderId,
  items,
  allProducts,
  children,
}: {
  orderId: string;
  items: OrderItem[];
  allProducts: Product[];
  children: React.ReactNode;
}) {
  // "CORREOS" is what the submit sent before self-booking existed; the server
  // re-derives the real lane and honours only an explicit "SELF". The command
  // this tab stored for the order, if any, is restored (R5).
  const [state, dispatch] = useReducer(wizardReducer, "CORREOS" as ReturnMethod, (method) => ({
    ...initialWizard(method),
    commandId: storedCommand(orderId),
  }));
  const legs = useFeeLegs();

  const basket = useMemo(() => valueBasket(items, allProducts), [items, allProducts]);
  const terms = useMemo(
    () => selectionTerms(basket, legs, state.method, state.payout),
    [basket, legs, state.method, state.payout]
  );
  const hasItems = basket.hasItems;
  // React's "adjusting state when a prop changes": the selection arrives as
  // props after the server saves it, so the moment it becomes empty is seen
  // here, during render, not in an effect (which would paint the stale step
  // first).
  const [hadItems, setHadItems] = useState(hasItems);
  if (hadItems !== hasItems) {
    setHadItems(hasItems);
    if (!hasItems) dispatch({ type: "selectionEmptied" });
  }
  const payoutRequired = terms.payoutRequired;
  const ctx: WizardContext = useMemo(
    () => ({ hasItems, payoutRequired }),
    [hasItems, payoutRequired]
  );

  const next = useCallback(() => dispatch({ type: "next", ctx }), [ctx]);
  const back = useCallback(() => dispatch({ type: "back", ctx }), [ctx]);
  const addressSaved = useCallback(() => dispatch({ type: "addressSaved", ctx }), [ctx]);
  const itemChanged = useCallback(() => dispatch({ type: "itemChanged" }), []);
  const choosePayout = useCallback(
    (payout: Tender) => dispatch({ type: "payoutChosen", payout }),
    []
  );
  const chooseMethod = useCallback(
    (method: ReturnMethod) => dispatch({ type: "methodChanged", method }),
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
  // R5: the summary step mints the command for this selection; the tab keeps
  // it (sessionStorage) until the terms change or the server answers.
  useEffect(() => {
    if (step === "summary" && state.commandId === null) {
      dispatch({ type: "commandMinted", commandId: crypto.randomUUID() });
    }
  }, [step, state.commandId]);
  useEffect(() => {
    try {
      if (state.commandId) window.sessionStorage.setItem(commandKey(orderId), state.commandId);
      else window.sessionStorage.removeItem(commandKey(orderId));
    } catch {
      // Storage unavailable (private mode): the command lives as long as this page.
    }
  }, [orderId, state.commandId]);

  const value = useMemo<PortalWizard>(
    () => ({
      step,
      payout: state.payout,
      method: state.method,
      basket,
      terms,
      canContinue: canContinue(state, ctx),
      canSubmit: canSubmit(state, ctx),
      commandId: state.commandId,
      next,
      back,
      itemChanged,
      addressSaved,
      choosePayout,
      chooseMethod,
      payoutRefused,
      commandSpent,
      commandAnswered,
    }),
    [state, step, ctx, basket, terms, next, back, itemChanged, addressSaved, choosePayout, chooseMethod, payoutRefused, commandSpent, commandAnswered]
  );

  return <WizardCtx.Provider value={value}>{children}</WizardCtx.Provider>;
}

export function usePortalWizard(): PortalWizard {
  const wizard = useContext(WizardCtx);
  if (!wizard) throw new Error("usePortalWizard must be used inside PortalWizardProvider");
  return wizard;
}
