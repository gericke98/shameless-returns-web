// What `/success?submission=<id>` shows (F4-2 §4, R9, rev 3 Q5, A1). Pure — no
// database, no cookies — so the whole matrix is testable without a page.
//
// The page shows ONE submission, from its own data: its state, and the
// outcomes of its lane's planned effects up to and including the one that
// books the parcel. Notify outcomes never change the page (Q5).
import { isAwaitingPayment, isFailedSubmission, isSubmittedCommand } from "@/lib/submissionStates";

export type SuccessEffect = {
  kind: string;
  seq: number | null;
  state: string;
  resolution: string | null;
};

export type SuccessTracking = { locator: string; carrier: string | null; carrierUrl: string | null };

export type SuccessInput = {
  state: string;
  method: string;
  effects: readonly SuccessEffect[];
  /** CORREOS: a label PDF is stored for the submission's registration. */
  labelStored: boolean;
  /** The submission's registration, as observed. */
  tracking: SuccessTracking | null;
};

export type SuccessView =
  /** No session, an unknown id, or a submission the page has nothing to say about. */
  | { kind: "generic" }
  | { kind: "payment-pending" }
  /** A1: booking in progress — the page refreshes itself every 5 s, up to 60 s. */
  | { kind: "processing" }
  /** Q5: a booking effect's outcome is unknown — "taking longer, we'll email you". */
  | { kind: "taking-longer" }
  /** Q5: Correos registered the parcel and no PDF is stored yet. */
  | { kind: "label-pending" }
  /** Q5: refused/rejected, or the submission failed — "we will email you". */
  | { kind: "needs-attention" }
  | { kind: "booked"; lane: "CORREOS" | "AMPHORA" | "SELF"; tracking: SuccessTracking | null };

/** Q5: the effect that books the parcel, per lane. */
const BOOKING: Record<string, string> = {
  CORREOS: "correos_label",
  AMPHORA: "amphora_create",
  SELF: "amphora_create",
};

type Outcome = "done" | "pending" | "slow" | "bad";

/** An effect's outcome as the page reads it; an operator's resolution counts as its verdict. */
function outcomeOf(e: SuccessEffect): Outcome {
  switch (e.state) {
    case "confirmed":
      return "done";
    case "refused":
    case "rejected":
      return "bad";
    case "unknown":
      return "slow";
    case "resolved":
      return e.resolution === "confirmed" ? "done" : "bad";
    default:
      return "pending";
  }
}

export function successView(input: SuccessInput | null): SuccessView {
  if (!input) return { kind: "generic" };
  if (isAwaitingPayment(input.state)) return { kind: "payment-pending" };
  if (isFailedSubmission(input.state)) return { kind: "needs-attention" };
  if (!isSubmittedCommand(input.state)) return { kind: "generic" };

  const booking = BOOKING[input.method];
  // Planned effects only (seq set); every lane plans its notify AFTER the
  // booking effect (lib/lifecycle/lanes.ts), so the slice below never reads it.
  const planned = input.effects
    .filter((e) => e.seq !== null)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  const at = planned.findIndex((e) => e.kind === booking);
  if (!booking || at < 0) return { kind: "generic" };
  const outcomes = planned.slice(0, at + 1).map(outcomeOf);

  if (outcomes.includes("bad")) return { kind: "needs-attention" };
  if (outcomes.includes("slow")) return { kind: "taking-longer" };
  if (outcomes.some((o) => o !== "done")) return { kind: "processing" };
  if (input.method === "CORREOS" && !input.labelStored) return { kind: "label-pending" };
  return { kind: "booked", lane: input.method as "CORREOS" | "AMPHORA" | "SELF", tracking: input.tracking };
}
