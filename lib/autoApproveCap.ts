// The armed auto-approve run's capacity rules (app/api/cron/auto-approve/
// route.ts), shared with the preview's capped forecast
// (lib/server/autoApprovePreview.ts) so the forecast cannot re-derive them
// differently (Codex P1):
//   · the run stops entering orders once the counted lines reach the cap;
//   · at each order it asks for the gate's lines in order, only as many as
//     the capacity left ON ENTRY — sliced before anything is settled, and the
//     run never returns to the order;
//   · a line counts against the cap unless settlement reports it held.
//
// NOT "use server". Pure.

/** The run enters no further order. */
export const capReached = (cap: number, counted: number): boolean => counted >= cap;

/** The lines the run asks for at one order, given the lines counted before it. */
export function admitUnderCap<T>(lineIds: readonly T[], cap: number, counted: number): { take: T[]; cut: boolean } {
  const room = Math.max(0, cap - counted);
  return { take: lineIds.slice(0, room), cut: lineIds.length > room };
}

/** A reported line counts against the cap unless settlement held it (`held:<why>`). */
export const countsAgainstCap = (status: string): boolean => !status.startsWith("held:");

/** What the capped forecast is, and what it does not simulate (Codex review 3, disclosure). */
export const FORECAST_BASIS = {
  traversal: "the baseline armed traversal when every effect succeeds; rows past it are not reached and not predicted",
  notSimulated: [
    "newly planned operations are not simulated against a legacy-plan hold that an existing operation's claim would open: " +
      "they are admitted and count against the cap, but such a hold would stop them being dispatched (and their notifications sent) this run; " +
      "existing operations are simulated (existingExecution.refused)",
  ],
} as const;
