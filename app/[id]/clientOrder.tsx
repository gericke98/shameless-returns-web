"use client";
import { useTransition } from "react";
import { ClientOrderProps } from "@/types";
import { AsyncButton } from "@/app/[id]/components/buttons/asyncButton";
import { TrackingCapture } from "@/app/[id]/components/trackingCapture";
import { ContinueButton } from "./components/buttons/nextButton";
import { OrderWindow } from "./windows/orderWindow";
import { Header } from "./windows/header";
import { useT } from "@/lib/i18n/context";
import { PortalWizardProvider, usePortalWizard } from "./wizardContext";

export const ClientOrder = (props: ClientOrderProps) => (
  // The wizard (lib/portalWizard) lives here: the lowest common ancestor of
  // the windows that move through it and the buttons below them.
  <PortalWizardProvider
    orderId={props.id}
    items={props.items}
    allProducts={props.allProducts}
    facts={props.facts}
    confirmedAmounts={props.confirmedAmounts}
    defaultMethod={props.defaultMethod}
  >
    <ClientOrderShell {...props} />
  </PortalWizardProvider>
);

const ClientOrderShell = ({
  name,
  items,
  order,
  id,
  allProducts,
  statusPanel,
  selfTracking = [],
}: ClientOrderProps) => {
  const wizard = usePortalWizard();
  const [isPending, startTransition] = useTransition();
  const t = useT();

  return (
    <div className="flex min-h-screen flex-col items-center justify-between bg-brand-paper gap-10 pb-20">
      <Header />
      <div className="flex-1 flex items-center justify-center w-full">
        <div className="bg-white-pattern flex flex-col lg:w-[30%] w-[85%] rounded-3xl items-center py-10 px-4 lg:px-6 min-h-[500px]">
          {/* The customer's existing return and its cancel control, above the
              wizard that would start a new one. Inside this card on purpose:
              it is the only styled surface on the page, and a money-moving
              action rendered outside it appeared as an unstyled full-bleed
              strip above the logo. Server-rendered in page.tsx and passed
              down, so eligibility is never decided on the client. */}
          {statusPanel}
          {/* F4-2 §3: one capture per live self-booked submission still
              waiting for its tracking, and the "waiting for ops" note for one
              whose number is under review — from its attempts (server-read in
              page.tsx), never from order columns. */}
          {selfTracking.map((self) =>
            self.state === "awaiting" ? (
              <TrackingCapture
                key={self.submissionId}
                id={order.id}
                submissionId={self.submissionId}
                orderNumber={order.orderNumber}
              />
            ) : self.state === "pending" ? (
              <p key={self.submissionId} className="text-sm font-bold">{t.tracking.pending}</p>
            ) : null
          )}
          <OrderWindow
            name={name}
            items={items}
            order={order}
            id={id}
            onItemChange={wizard.itemChanged}
            allProducts={allProducts}
          />
          {wizard.termsNotice && (
            <p role="alert" className="text-sm text-red-600 text-center mt-4">
              {t.action.termsChanged}
            </p>
          )}
          <div className="w-full mt-4">
            {wizard.step === "summary" ? (
              <AsyncButton
                text={t.common.updateOrder}
                id={id}
                // Never a default (#312385): null only when nothing comes back,
                // which is the one case the server accepts it.
                isCredit={wizard.payout === null ? null : wizard.payout === "credit"}
                shownTerms={wizard.shownTerms}
                disabled={!wizard.canSubmit || wizard.shownTerms === null}
                commandId={wizard.commandId}
                onPayoutRefused={wizard.payoutRefused}
                onCommandSpent={wizard.commandSpent}
                onAnswered={wizard.commandAnswered}
                onTermsChanged={wizard.termsChanged}
              />
            ) : wizard.step === "address" ? null : (
              // The address step submits its own form (SecondWindowForm).
              <ContinueButton
                visible={wizard.canContinue}
                onClick={() => startTransition(() => wizard.next())}
                isPending={isPending}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
