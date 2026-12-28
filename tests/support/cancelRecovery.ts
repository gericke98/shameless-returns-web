// K1: recoverSettlements resumes cancel commands (lib/cancellation/recovery.ts)
// and so needs their follow-up providers. A test with no cancel command in
// flight passes these: any use fails the test loudly.
import type { CancelRecoveryDeps } from "@/lib/cancellation/recovery";
import { vid } from "./verified";

const unexpected = (what: string) => async (): Promise<never> => {
  throw new Error(`unexpected cancel follow-up in this test: ${what}`);
};

export function cancelRecoveryForTests(overrides: Partial<CancelRecoveryDeps> = {}): CancelRecoveryDeps {
  return {
    mintOrder: (orderId) => vid(orderId),
    registration: {
      amphoraCancel: unexpected("amphoraCancel"),
      shopifyCancel: unexpected("shopifyCancel"),
      refundSender: unexpected("refundSender") as any,
      finish: unexpected("finish"),
    } as CancelRecoveryDeps["registration"],
    customer: { shopifyCancel: unexpected("shopifyCancel"), refundSender: unexpected("refundSender") as any, startNotice: unexpected("startNotice") },
    ...overrides,
  };
}
