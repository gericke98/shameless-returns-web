"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { submitTracking } from "@/actions/tracking";
import { useCallAction } from "@/lib/callAction";
import {
  CARRIERS,
  carrierById,
  checkTrackingNumber,
  type TrackingNumberProblem,
} from "@/lib/carriers";
import { checkTrackingUrl } from "@/lib/trackingUrl";
import { useT } from "@/lib/i18n/context";

/**
 * Shown when a self-booked return is still waiting for its tracking number.
 *
 * The confirm step is not decoration: Amphora pins `carrier_number` and
 * `carrier_url` at approve and they can never be corrected, so a typo desyncs
 * the warehouse permanently.
 *
 * For a carrier whose tracking link we cannot build ("Other"), the link is
 * required (Santi, 2026-11-24): Amphora's approve needs one, and sending `""`
 * is what failed #312783 and #312737. The same check runs on the server.
 *
 * The number is checked here too, with the server's own rules: it cannot be
 * the customer's order number (#311595 and #313127 sent theirs, and Amphora
 * pinned it), and it must be one this carrier can link (NACEX needs agency/note).
 */
export function TrackingCapture({ id, submissionId, orderNumber }: { id: string; submissionId: string; orderNumber: string }) {
  const t = useT();
  // The OPTION's id (17track R4-1): "DHL Parcel (Spain)" and "DHL" share an Amphora code.
  const [carrier, setCarrier] = useState(CARRIERS[0].id);
  const [number, setNumber] = useState("");
  const [link, setLink] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<"idle" | "done" | "pending" | "error" | "invalid-url">(
    "idle"
  );
  // A refusal of the number from the server, shown until the number changes.
  // "not-at-carrier": the carrier itself says it has no such number.
  const [refusedNumber, setRefusedNumber] = useState<TrackingNumberProblem | "not-at-carrier" | null>(
    null
  );
  const [isPending, startTransition] = useTransition();
  const router = useRouter();
  const callAction = useCallAction();

  // Derived during render: whether this carrier needs the customer's link,
  // and whether what they typed is one.
  const option = carrierById(carrier);
  const needsLink = option?.link.kind === "customer";
  const trimmed = number.trim();
  // The server's own check (lib/carriers), run as the customer types.
  const numberCheck = option ? checkTrackingNumber(option, number, { orderNumber, id }) : null;
  const numberProblem = numberCheck && !numberCheck.ok ? numberCheck.reason : null;
  // "Empty" is not an error to show while nothing is typed yet.
  const shownNumberProblem =
    (numberProblem === "empty-tracking" ? null : numberProblem) ?? refusedNumber;
  const linkCheck = needsLink ? checkTrackingUrl(link) : null;
  const linkTyped = link.trim() !== "";
  const linkBad = linkCheck !== null && !linkCheck.ok && linkTyped;
  const ready = numberProblem === null && (linkCheck === null || linkCheck.ok);

  if (result === "done") {
    return <p className="text-sm font-bold">{t.tracking.done}</p>;
  }
  if (result === "pending") {
    return <p className="text-sm font-bold">{t.tracking.pending}</p>;
  }

  return (
    <div className="w-full flex flex-col gap-3 mt-4">
      <h3 className="font-bold text-base">{t.tracking.title}</h3>
      <p className="text-sm text-slate-600">{t.tracking.intro}</p>

      <label className="flex flex-col gap-1 text-sm">
        {t.tracking.carrier}
        <select
          className="border rounded-lg p-2"
          value={carrier}
          onChange={(e) => {
            setCarrier(e.target.value);
            setConfirming(false);
            setRefusedNumber(null);
          }}
        >
          {CARRIERS.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      </label>

      <label className="flex flex-col gap-1 text-sm">
        {t.tracking.number}
        <input
          className="border rounded-lg p-2"
          value={number}
          placeholder={option?.example}
          aria-invalid={shownNumberProblem !== null}
          onChange={(e) => {
            setNumber(e.target.value);
            setConfirming(false);
            setRefusedNumber(null);
          }}
        />
      </label>
      {shownNumberProblem === "order-number" ? (
        <p role="alert" className="text-xs text-red-600">
          {t.tracking.orderNumber}
        </p>
      ) : shownNumberProblem === "wrong-format" ? (
        <p role="alert" className="text-xs text-red-600">
          {option?.example ? `${t.tracking.wrongFormat} ${option.example}` : t.tracking.error}
        </p>
      ) : shownNumberProblem === "too-long" ? (
        <p role="alert" className="text-xs text-red-600">
          {t.tracking.tooLong}
        </p>
      ) : shownNumberProblem === "invalid-tracking" ? (
        <p role="alert" className="text-xs text-red-600">
          {t.tracking.invalidTracking}
        </p>
      ) : shownNumberProblem === "not-at-carrier" ? (
        <p role="alert" className="text-xs text-red-600">
          {t.tracking.notAtCarrier}
        </p>
      ) : null}

      {needsLink ? (
        <div className="flex flex-col gap-1">
          <label className="flex flex-col gap-1 text-sm">
            {t.tracking.link}
            <input
              className="border rounded-lg p-2"
              type="url"
              inputMode="url"
              autoComplete="off"
              required
              aria-invalid={linkBad}
              aria-describedby="tracking-link-help"
              placeholder="https://"
              value={link}
              onChange={(e) => {
                setLink(e.target.value);
                setConfirming(false);
                if (result === "invalid-url") setResult("idle");
              }}
            />
          </label>
          <p id="tracking-link-help" className="text-xs text-slate-600">
            {t.tracking.linkHelp}
          </p>
          {(linkBad || result === "invalid-url") && (
            <p role="alert" className="text-xs text-red-600">
              {t.tracking.linkInvalid}
            </p>
          )}
          <p className="text-xs text-slate-600">{t.tracking.noLink}</p>
        </div>
      ) : null}

      <p className="text-xs text-slate-600">{t.tracking.permanent}</p>
      {result === "error" && (
        <p className="text-xs text-red-600">{t.tracking.error}</p>
      )}

      {confirming && needsLink && linkCheck?.ok ? (
        // What will be pinned, shown back before the click that pins it.
        <p className="text-xs break-all">{linkCheck.url}</p>
      ) : null}

      <button
        type="button"
        className="bg-white text-black border border-black py-3 rounded-full font-bold disabled:opacity-60"
        disabled={isPending || !ready}
        onClick={() => {
          if (!confirming) {
            setConfirming(true);
            return;
          }
          startTransition(async () => {
            const outcome = await callAction(submitTracking, {
              expectedOrderId: id,
              submissionId,
              carrierOption: carrier,
              trackingNumber: trimmed,
              ...(needsLink ? { trackingUrl: link.trim() } : {}),
            });
            if (outcome.kind === "unknown") {
              // Whether it was saved is unknown: the page gates on
              // `trackingSubmittedAt`, so a refresh shows the truth.
              router.refresh();
              setResult("error");
            } else if (outcome.result.ok) {
              setResult(outcome.result.value.pending ? "pending" : "done");
            } else {
              const reason = outcome.result.reason;
              // Someone (this customer, another tab) already gave us tracking.
              if (reason === "already-submitted") setResult("done");
              else if (reason === "missing-url" || reason === "invalid-url") setResult("invalid-url");
              else if (
                reason === "order-number" ||
                reason === "wrong-format" ||
                reason === "too-long" ||
                reason === "invalid-tracking" ||
                reason === "not-at-carrier"
              ) {
                setRefusedNumber(reason);
              } else if (reason !== "no-session") setResult("error");
            }
            setConfirming(false);
          });
        }}
      >
        {/* What will be pinned: the canonical number (R4-7), shown back before the click that pins it. */}
        {confirming && numberCheck?.ok ? `${t.tracking.submit} — ${numberCheck.number}` : t.tracking.submit}
      </button>
    </div>
  );
}
