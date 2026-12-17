// One time budget per handler (F4-3 §8, R2-9): created on the handler's first
// line and passed through every external call it makes — refresh, admission
// reads, operation dispatch, pagination. Each call asks it first, and gets
// `min(remaining, 10 s)` as its timeout, so no single call can spend the rest
// of the function's life and the handler always has time to report.

export class BudgetExhausted extends Error {
  constructor(what: string) {
    super(`budget exhausted before ${what}`);
    this.name = "BudgetExhausted";
  }
}

export const CALL_TIMEOUT_MS = 10_000;

/** One external call's time limit, and which limit set it (`Budget.timeoutFor`). */
export type CallTimeout = { ms: number; setBy: "deadline" | "call-cap" };

/**
 * Did this call end because its OWN time limit fired, with no answer from the
 * provider? The one classifier of every budgeted reader (F4 cutover D8-A),
 * from the error's typed fields only — never its message:
 *   - fetch with `signal: AbortSignal.timeout(ms)`: rejects with a DOMException
 *     named `TimeoutError` (`AbortError` for any other abort of that signal);
 *   - axios `timeout` (node http adapter, axios 1.21 lib/adapters/http.js
 *     createTimeoutError): code `ECONNABORTED`, or `ETIMEDOUT` with
 *     `transitional.clarifyTimeoutError`;
 *   - axios `signal`: a `CanceledError`, code `ERR_CANCELED`.
 * An error that carries a response is an answer, never a time-out.
 */
export function timedOut(error: unknown): boolean {
  const e = error as { name?: unknown; code?: unknown; response?: unknown } | null;
  if (e === null || typeof e !== "object") return false;
  if (e.response !== undefined && e.response !== null) return false;
  if (e.name === "TimeoutError" || e.name === "AbortError" || e.name === "CanceledError") return true;
  return e.code === "ECONNABORTED" || e.code === "ETIMEDOUT" || e.code === "ERR_CANCELED";
}

/**
 * A failed call judged against the limit that set its time: cut by the
 * caller's own deadline → `BudgetExhausted` (the budget's, never the
 * provider's); anything else → null, and the failure stays the provider's —
 * including a time-out at the 10 s per-call cap with deadline left.
 */
export function deadlineCut(timeout: CallTimeout | null | undefined, error: unknown, what: string): BudgetExhausted | null {
  return timeout?.setBy === "deadline" && timedOut(error) ? new BudgetExhausted(what) : null;
}

export class Budget {
  constructor(
    private readonly deadline: number,
    private readonly clock: () => number = () => Date.now()
  ) {}

  /** A budget of `ms` from now. */
  static of(ms: number, clock: () => number = () => Date.now()): Budget {
    return new Budget(clock() + ms, clock);
  }

  remaining(): number {
    return Math.max(0, this.deadline - this.clock());
  }

  exhausted(): boolean {
    return this.remaining() <= 0;
  }

  /** The absolute deadline (epoch ms): for callees that take `{ deadline }` instead of a Budget. */
  deadlineAt(): number {
    return this.deadline;
  }

  /**
   * A share of THIS budget (F4 cutover D8-A): at most `ms` from now, never
   * past this budget's own deadline — so a phase's cap can only shorten the
   * route's one end-to-end budget, never extend it.
   */
  share(ms: number): Budget {
    return new Budget(Math.min(this.clock() + ms, this.deadline), this.clock);
  }

  /** The timeout for ONE external call: min(remaining, 10 s). Throws when nothing is left. */
  call(what: string): number {
    return this.timeoutFor(what).ms;
  }

  /**
   * The same timeout, with WHICH limit set it (D8-A): `deadline` when this
   * budget's remainder was the smaller — a call that then times out ran into
   * the caller's own deadline (the budget's, never the provider's fault);
   * `call-cap` when the per-call 10 s cap was — a time-out is the provider's.
   */
  timeoutFor(what: string): CallTimeout {
    const left = this.remaining();
    if (left <= 0) throw new BudgetExhausted(what);
    return left <= CALL_TIMEOUT_MS ? { ms: left, setBy: "deadline" } : { ms: CALL_TIMEOUT_MS, setBy: "call-cap" };
  }
}
