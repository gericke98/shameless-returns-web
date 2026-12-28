// One durable run per UNPLANNED effect (F4-2 §1, rev 2 R7).
//
// Started by lib/lifecycle/run.ts `startEffectDispatch` with the effect id as
// its start token, so a duplicate start while it lives names the existing run.
// The body only calls one step; the step runs the effect through the effect
// engine (lib/lifecycle/dispatch.ts), where once-only lives: a re-run after a
// crash finds the row dispatched and never sends again.
import type { DispatchInput, DispatchResult } from "@/lib/lifecycle/dispatch";

export async function effectDispatch(input: DispatchInput): Promise<DispatchResult> {
  "use workflow";
  return dispatch(input);
}

// A step is invoked only by Workflow's own signed queue: it mints the system
// credential for the effect's order (F1 rule 4), as the lifecycle steps do.
async function dispatch(input: DispatchInput): Promise<DispatchResult> {
  "use step";
  const [{ dispatchEffect }, { systemTarget }] = await Promise.all([
    import("@/lib/lifecycle/dispatch"),
    import("@/lib/server/identity"),
  ]);
  return dispatchEffect(systemTarget(input.orderId, "effect-dispatch"), input);
}
