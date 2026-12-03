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

  /** The timeout for ONE external call: min(remaining, 10 s). Throws when nothing is left. */
  call(what: string): number {
    const left = this.remaining();
    if (left <= 0) throw new BudgetExhausted(what);
    return Math.min(left, CALL_TIMEOUT_MS);
  }
}
