// The portal wizard around a component under test (app/[id]/wizardContext.tsx):
// every surface reads its valuation and facts from there.
import type { ReactNode } from "react";
import { PortalWizardProvider } from "@/app/[id]/wizardContext";
import type { ConfirmedAmount } from "@/lib/confirmedAmounts";
import type { VariantFacts } from "@/lib/variantFacts";
import type { OrderItem, Product } from "@/types";

export function wizardWrapper(opts: {
  items?: OrderItem[];
  allProducts?: Product[];
  facts?: VariantFacts;
  confirmedAmounts?: Record<number, ConfirmedAmount>;
} = {}) {
  return function Wizard({ children }: { children: ReactNode }) {
    return (
      <PortalWizardProvider
        items={opts.items ?? []}
        allProducts={opts.allProducts ?? []}
        facts={opts.facts ?? new Map()}
        confirmedAmounts={opts.confirmedAmounts ?? {}}
      >
        {children}
      </PortalWizardProvider>
    );
  };
}
