"use client";

import { useState, useTransition } from "react";
import { confirmSelfTracking, rejectSelfTracking } from "@/actions/selfTrackingReview";
import { useCallAction } from "@/lib/callAction";

export type TrackingToConfirm = {
  /** The tracking attempt this row shows; review acts on it and nothing else (F4-2 §3). */
  attemptId: string;
  orderId: string;
  orderNumber: string;
  email: string | null;
  carrier: string;
  locator: string;
  carrierUrl: string;
  /**
   * 17track plan R4-5: set while the automatic check still owns the attempt
   * (ISO time it hands over). Confirm/Reject stay available: an operator may
   * decide early, and the cron's write is a CAS on ownership.
   */
  autoUntil: string | null;
};

/** "checking automatically until 5 Dec, 14:00" — Madrid time, the warehouse's. */
export function checkingUntil(autoUntil: string): string {
  const when = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Madrid",
  }).format(new Date(autoUntil));
  return `Checking automatically until ${when}`;
}

/**
 * Self-booked tracking we could not check with the carrier. Saved, but not
 * sent to the warehouse (Amphora pins it write-once) until an admin opens the
 * link and confirms it. Rendered only when there is something to confirm.
 */
export default function SelfTrackingReview({ rows }: { rows: TrackingToConfirm[] }) {
  return (
    <section
      aria-labelledby="tracking-to-confirm"
      className="mb-6 rounded-lg border border-amber-300 bg-amber-50 p-4 shadow-sm"
    >
      <h2 id="tracking-to-confirm" className="text-base font-semibold text-amber-900">
        Tracking to confirm ({rows.length})
      </h2>
      <p className="mt-1 text-sm text-amber-900">
        We couldn&apos;t check these numbers with the carrier, so the warehouse hasn&apos;t been
        told yet. Open the link: confirm if the parcel is real; reject and we&apos;ll email the
        customer for the right number.
      </p>
      <ul className="mt-3 divide-y divide-amber-200">
        {rows.map((row) => (
          // Keyed by the ATTEMPT, not the order: a new number on the same
          // order is a new review, and must not inherit the last one's state.
          <ReviewRow key={row.attemptId} row={row} />
        ))}
      </ul>
    </section>
  );
}

function ReviewRow({ row }: { row: TrackingToConfirm }) {
  const [isPending, startTransition] = useTransition();
  const [confirmingReject, setConfirmingReject] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const callAction = useCallAction();

  const act = (action: typeof confirmSelfTracking | typeof rejectSelfTracking, done: string) =>
    startTransition(async () => {
      const outcome = await callAction(action, { orderId: row.orderId, attemptId: row.attemptId });
      if (outcome.kind === "unknown") return setMessage("No answer from the server. Refresh before trying again.");
      const { result } = outcome;
      setMessage(
        result.ok
          ? done
          : result.reason === "not-pending"
            ? "Already handled. Refresh the page."
            : result.reason === "tracking-in-use"
              ? "Another return already holds this number. Not confirmed."
            : result.reason === "not-admin"
              ? "Not allowed: sign in again."
              : "Failed. Ops has been alerted."
      );
    });

  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 text-sm">
        <p className="font-medium text-gray-900">
          {row.orderNumber} · {row.carrier}
        </p>
        <p className="break-all font-mono text-gray-800">{row.locator}</p>
        {row.carrierUrl ? (
          <a
            href={row.carrierUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-indigo-700 underline"
          >
            Open tracking link
          </a>
        ) : null}
        <p className="text-gray-600">{row.email}</p>
        {row.autoUntil ? <p className="text-amber-800">{checkingUntil(row.autoUntil)}</p> : null}
      </div>
      {message ? (
        <p role="status" className="text-sm font-medium text-gray-900">
          {message}
        </p>
      ) : (
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            disabled={isPending}
            onClick={() => act(confirmSelfTracking, "Confirmed and sent to the warehouse.")}
            className="rounded-md bg-green-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            Confirm
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={() => {
              // Two steps: a reject emails the customer for a new number.
              if (!confirmingReject) return setConfirmingReject(true);
              act(rejectSelfTracking, "Rejected. The customer has been asked for the right number.");
            }}
            className="rounded-md border border-red-600 px-3 py-2 text-sm font-medium text-red-700 disabled:opacity-50"
          >
            {confirmingReject ? "Reject and email customer" : "Reject"}
          </button>
        </div>
      )}
    </li>
  );
}
