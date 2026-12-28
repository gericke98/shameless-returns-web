// The one Shopify Admin GraphQL transport the settlement ledger uses.
//
// NOT "use server": nothing here may be a browser-callable endpoint. Reads
// (admission facts, evidence) and the ledger's mutations (lib/settlement/
// effects.ts, the only file holding mutation documents) both go through it,
// all on one pinned API version.
//
// The transport reports two outcomes and never more: Shopify ANSWERED (we have
// a parsed body — which may still carry userErrors or top-level errors, for
// the caller to judge), or there was NO ANSWER (network error, timeout,
// non-2xx, unparseable body). A no-answer says nothing about whether the
// effect happened; the ledger treats it as "stays dispatched".
//
// A no-answer keeps its typed cause (Codex review S2, 23 Dec): absent
// credentials, a non-2xx status (the provider answered with a failure), or
// the transport threw — and then the thrown error itself, unchanged, so a
// budgeted caller classifies a cut by its own deadline with the one
// classifier (lib/budget.ts `deadlineCut`, from the error's typed name),
// never from the clock afterwards or from the message text. Callers that
// only read `kind` and `error` are unaffected.

import { ServiceNotConfigured, shopifyEnv, type ShopifyEnv } from "@/lib/server/serviceEnv";
import { describeError } from "@/lib/describeError";

/** Every settlement call is made against this version (see the S2 plan). */
export const SHOPIFY_API_VERSION = "2026-04";

/** A request that has not answered in this long is a no-answer. */
const TIMEOUT_MS = 30_000;

export type ShopifyNoAnswer =
  /** Nothing was sent: the credentials are absent. */
  | { kind: "no-answer"; error: string; cause: "not-configured" }
  /** Shopify answered with a non-2xx status: the provider's failure. */
  | { kind: "no-answer"; error: string; cause: "http"; status: number }
  /** The request or its body threw (network, unparseable body, or the
   * signal's TimeoutError/AbortError): `thrown` is that error, untouched. */
  | { kind: "no-answer"; error: string; cause: "transport"; thrown: unknown };

export type ShopifyAnswer = { kind: "answer"; body: any } | ShopifyNoAnswer;

export async function shopifyGraphQL(
  query: string,
  variables: Record<string, unknown>,
  /** F4-3 R2-9: the caller's Budget share for this call (`budget.call`), else 30 s. */
  timeoutMs: number = TIMEOUT_MS
): Promise<ShopifyAnswer> {
  let shopify: ShopifyEnv;
  try {
    shopify = shopifyEnv();
  } catch (error) {
    // Nothing was sent. Reported the way the transport has always reported
    // absent credentials, so the ledger's handling of it is unchanged.
    if (error instanceof ServiceNotConfigured) return { kind: "no-answer", error: error.message, cause: "not-configured" };
    throw error;
  }
  try {
    const response = await fetch(`${shopify.shopUrl}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "X-Shopify-Access-Token": shopify.adminToken, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { kind: "no-answer", error: `HTTP ${response.status}`, cause: "http", status: response.status };
    const body = await response.json();
    return { kind: "answer", body };
  } catch (error: any) {
    return { kind: "no-answer", error: describeError(error), cause: "transport", thrown: error };
  }
}

/** Top-level GraphQL errors: Shopify answered but gave no verdict. */
export function graphQLErrors(body: any): string | null {
  return Array.isArray(body?.errors) && body.errors.length > 0
    ? JSON.stringify(body.errors).slice(0, 2000)
    : null;
}
