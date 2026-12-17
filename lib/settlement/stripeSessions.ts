// A COMPLETE listing of Stripe Checkout Sessions — every page, or no verdict
// (plan 2026-12-15 rev 4.2 W4 #6). Extracted from scripts/reconcile-legacy.ts
// so the reconciliation and scripts/approve-legacy-terms.ts read Stripe the
// same way: lib/settlement/legacyFunding.ts can only prove the ABSENCE of a
// payment from a listing that is complete.
//
// Stripe is only READ. NOT "use server".
import { describeError } from "@/lib/describeError";
import type { StripeSession, StripeSessions } from "./legacyFunding";

/** The one Stripe call this reads with: `checkout.sessions.list`, auto-paginated. */
export type CheckoutSessionLister = {
  checkout: {
    sessions: {
      list(params: { limit: number }): AsyncIterable<{
        id: string;
        payment_status?: string | null;
        amount_total?: number | null;
        currency?: string | null;
        metadata?: Record<string, string> | null;
      }>;
    };
  };
};

/**
 * Every checkout session, every page — or `{ ok: false }`, never a partial
 * list. The client is ACQUIRED inside the same failure boundary: a missing key
 * (`stripeClient()` throws ServiceNotConfigured) is an unreadable listing,
 * never an escaped exception.
 */
export async function listCheckoutSessions(
  acquire: () => CheckoutSessionLister | Promise<CheckoutSessionLister>
): Promise<StripeSessions> {
  try {
    const stripe = await acquire();
    const sessions: StripeSession[] = [];
    for await (const s of stripe.checkout.sessions.list({ limit: 100 })) {
      sessions.push({
        id: s.id,
        payment_status: s.payment_status ?? null,
        amount_total: s.amount_total ?? null,
        currency: s.currency ?? null,
        metadata: (s.metadata ?? null) as StripeSession["metadata"],
      });
    }
    return { ok: true, sessions };
  } catch (e) {
    return { ok: false, error: describeError(e) };
  }
}
