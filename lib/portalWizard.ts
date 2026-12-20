// The returns portal wizard as data: one reducer, steps by name, and the one
// rule the server enforces — no submit while a required payout is missing —
// enforced here in one place. Pure: no React, so it is unit-tested directly.
//
// Why it exists: the step used to be a number moved from five places
// (`prevState + 1` from a server action, `position - 1`, `position - 2`,
// `Math.min(prev, 3)`, an effect resetting to 1). A double-tap on step 2 queued
// two server actions and the counter skipped the payout step (#312875,
// reproduced 2026-11-24). Here no event can skip it: which steps exist is
// derived from the current terms every time, never counted.
import type { Tender } from "@/lib/agreement";
import type { NewReturnMethod } from "@/lib/returnMethods";
import type { ShownTerms } from "@/lib/shownTerms";
import { sameSubmitRequest, type SubmitRequest, type TabCommand } from "@/lib/submitCommand";

export type Step = "items" | "address" | "payout" | "summary";

export type WizardState = {
  /** Where the customer last navigated. Read it through `currentStep`. */
  readonly step: Step;
  /** Null until chosen on the payout step; voided by anything that reprices. */
  readonly payout: Tender | null;
  /** The lane WE book (CORREOS or AMPHORA): resolved by the server from the
   *  order's address, never by the browser. A new return is never SELF. */
  readonly method: NewReturnMethod;
  /**
   * F4-2 R5: the tab's submit command — its id AND the canonical request it
   * was minted for (Codex r2 B6). Rev 6.1 item 8: EVERY payload change voids
   * it — an item edit, an address save, another payout, a newly resolved lane,
   * the server's changed terms or refusals — so a customer who goes back to an
   * earlier request gets a new command, never the old one. `currentCommand`
   * also checks it against the request on screen before it is sent.
   */
  readonly command: TabCommand | null;
};

/** What the wizard needs to know about the selection right now. */
export type WizardContext = {
  /** Any line selected and not yet submitted. */
  readonly hasItems: boolean;
  /** From selectionTerms: money comes back, so a payout must be chosen. */
  readonly payoutRequired: boolean;
  /**
   * Every selected line was valued from its own facts (lib/basket.ts). When
   * one cannot be, there are no terms at all: the customer stays on the items
   * step, where the line says why, and nothing can be submitted.
   */
  readonly priceable: boolean;
};

export type WizardEvent =
  | { type: "next"; ctx: WizardContext }
  | { type: "back"; ctx: WizardContext }
  /** An item was added, edited or cleared: the terms changed. */
  | { type: "itemChanged" }
  /**
   * The selection went from something to nothing. Navigation starts over: a
   * customer who clears everything and picks again walks every step again
   * (the delivery address), instead of landing back where they
   * left off.
   */
  | { type: "selectionEmptied" }
  /** The address form was saved. Its delivery address can reprice the outbound leg. */
  | { type: "addressSaved"; ctx: WizardContext }
  | { type: "payoutChosen"; payout: Tender }
  /** The server refused the submit because a payout is required (safety net). */
  | { type: "payoutRefused" }
  /** R5: the summary step minted a command for the request on screen; ignored when the tab already holds one for it. */
  | { type: "commandMinted"; command: TabCommand }
  /** Q2: the server answered `command-spent` (or `command-reused`): the next submit needs a new command. */
  | { type: "commandSpent" }
  /** The server resolved our lane for the order again (the page reloaded with a new address). */
  | { type: "laneResolved"; lane: NewReturnMethod }
  /**
   * The server refused the submit because its terms are not the ones on screen
   * (`terms-changed`, rev 3 R5), and sent its own. The wizard adopts the
   * server's method (its lane); anything
   * chosen for the old terms is void, so the customer confirms the new ones,
   * choosing a payout again if one is owed.
   */
  | { type: "termsChanged"; terms: Pick<ShownTerms, "method"> };

/** The wizard for an order whose lane the server resolved as `lane`, with the command this tab kept, if any. */
export function initialWizard(lane: NewReturnMethod, command: TabCommand | null = null): WizardState {
  return { step: "items", payout: null, method: lane, command };
}

/** The tab's command, when it is the one for `request` (what the screen shows now); null otherwise. */
export function currentCommand(state: WizardState, request: SubmitRequest | null): TabCommand | null {
  return state.command !== null && request !== null && sameSubmitRequest(state.command.request, request) ? state.command : null;
}

/**
 * The step to render. Derived during render, never stored by an effect:
 * whatever `state.step` says, the customer cannot be on the summary while a
 * required payout is missing, and cannot be on a payout step that no longer
 * exists.
 */
export function currentStep(state: WizardState, ctx: WizardContext): Step {
  if (!ctx.hasItems || !ctx.priceable) return "items";
  if (state.step === "summary" && ctx.payoutRequired && state.payout === null) {
    return "payout";
  }
  if (state.step === "payout" && !ctx.payoutRequired) return "summary";
  return state.step;
}

/** Submit is offered only from the summary, and only with terms someone agreed to. */
export function canSubmit(state: WizardState, ctx: WizardContext): boolean {
  return (
    currentStep(state, ctx) === "summary" &&
    (!ctx.payoutRequired || state.payout !== null)
  );
}

/** Whether the generic Continue button may move on from the current step. */
export function canContinue(state: WizardState, ctx: WizardContext): boolean {
  switch (currentStep(state, ctx)) {
    case "items":
      return ctx.hasItems && ctx.priceable;
    case "payout":
      return state.payout !== null;
    // The address step submits its own form; the summary submits the return.
    case "address":
    case "summary":
      return false;
  }
}

function stepAfter(step: Step, ctx: WizardContext): Step {
  switch (step) {
    case "items":
      return "address";
    case "address":
      return ctx.payoutRequired ? "payout" : "summary";
    case "payout":
    case "summary":
      return "summary";
  }
}

function stepBefore(step: Step, ctx: WizardContext): Step {
  switch (step) {
    case "summary":
      return ctx.payoutRequired ? "payout" : "address";
    case "payout":
      return "address";
    case "address":
    case "items":
      return "items";
  }
}

/** Anything that changes the price voids the choice made for the old price. */
function repriced(state: WizardState): WizardState {
  return {
    ...state,
    payout: null,
    // Voiding the choice on the summary sends the customer to where it is
    // made (#312973). If nothing comes back any more, `currentStep` skips the
    // payout step and they stay on the summary.
    step: state.step === "summary" ? "payout" : state.step,
  };
}

export function wizardReducer(state: WizardState, event: WizardEvent): WizardState {
  switch (event.type) {
    case "next": {
      const from = currentStep(state, event.ctx);
      if (from === "payout" && state.payout === null) return state;
      return { ...state, step: stepAfter(from, event.ctx) };
    }
    case "back":
      return { ...state, step: stepBefore(currentStep(state, event.ctx), event.ctx) };
    case "itemChanged":
      // An edited line can keep every amount (another reason): the edit itself ends the command.
      return { ...repriced(state), command: null };
    case "selectionEmptied":
      return { ...state, step: "items", payout: null, command: null };
    case "addressSaved": {
      // Idempotent by construction: a second save (double-tap, retried POST)
      // lands on the same step as the first, whatever order they resolve in.
      // The old `prevState + 1` counted them. A saved address is a payload
      // change (Rev 6.1 item 8): the command is void.
      const after = repriced(state);
      return { ...after, step: stepAfter("address", event.ctx), command: null };
    }
    case "laneResolved": {
      if (event.lane === state.method) return state;
      return { ...state, method: event.lane, command: null };
    }
    case "payoutChosen":
      if (event.payout === state.payout) return state;
      return { ...state, payout: event.payout, command: null };
    case "payoutRefused":
      return { ...state, payout: null, step: "payout", command: null };
    case "commandMinted":
      return currentCommand(state, event.command.request) ? state : { ...state, command: event.command };
    case "commandSpent":
      return { ...state, command: null };
    case "termsChanged": {
      return { ...repriced(state), method: event.terms.method, command: null };
    }
  }
}
