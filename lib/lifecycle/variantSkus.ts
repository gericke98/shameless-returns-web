import "server-only";
// F4-1 T9 fix round (Codex findings 1 + 6): the lifecycle's own SKU read, on
// the pinned client (`shopifyGraphQL`, SHOPIFY_LIFECYCLE_API_VERSION).
//
// `checkAgreement` turns an absent SKU into a refusal of the WHOLE agreement
// (D-T9a), which fails the submission permanently. So absence may only come
// from an AUTHORITATIVE answer, exactly as `refundableQuantities` does it
// (lib/fulfillmentLines.ts): HTTP success, no GraphQL errors, and `nodes`
// answering every id asked, in order. Within such an answer:
//   - a ProductVariant node without a SKU  → absent (Shopify says: no SKU);
//   - a null node                          → absent (Shopify says: no such id);
//   - a node that is not a ProductVariant  → absent (that id is no variant).
// Anything else — a transport failure, a non-2xx status, GraphQL errors, no
// `data.nodes`, the wrong length, a node answering another id — is a READ
// FAILURE: an ordinary Error, so the step retries and nothing is refused.
//
// The legacy `getVariantSkusByIds` (db/queries.ts) and its callers
// (auto-approve, amphoraStock, receiptShortfallSweep) are deliberately left as
// they are.
import { readShopifyGraphQL } from "@/db/queries";

const VARIANT_SKUS = `
  query getVariantSkus($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ProductVariant { id sku }
    }
  }
`;

/** `nodes` is capped by Shopify's query cost; 40 ids per call stays well inside it. */
const PAGE = 40;

const GID = "gid://shopify/ProductVariant/";
const numeric = (id: string) => String(id).replace(/^gid:\/\/shopify\/ProductVariant\//, "");

/** Rev 5 R5-2a: a SKU read's typed answer — authoritative (absence included) or unreadable. */
export type VariantSkusRead = { ok: true; skus: Record<string, string> } | { ok: false; error: string };

/** The codes of a GraphQL `errors` array (extensions.code), never its messages. */
const graphQLErrorCodes = (errors: unknown) =>
  Array.isArray(errors) ? errors.map((e: any) => String(e?.extensions?.code ?? "UNCODED")).join(", ") : "malformed";

/**
 * The SKU of each variant (numeric id or GID), keyed by the numeric id, as a
 * typed answer. A variant absent from `skus` is one Shopify AUTHORITATIVELY
 * answered with no SKU (see above); anything that could not establish that —
 * the transport included — is `ok: false`. Configuration and programming
 * errors still throw.
 */
export async function readVariantSkus(variantIds: readonly string[]): Promise<VariantSkusRead> {
  const ids = Array.from(new Set(variantIds.map(numeric)));
  // An id that is no variant id is not "absent": nothing was asked (Rev 5 code review, P2).
  const invalid = ids.filter((id) => !/^[1-9]\d*$/.test(id));
  if (invalid.length) return { ok: false, error: `variantSkus: ${invalid.length} id(s) are not variant ids` };
  const skus: Record<string, string> = {};
  for (let i = 0; i < ids.length; i += PAGE) {
    const asked = ids.slice(i, i + PAGE).map((id) => `${GID}${id}`);
    // Rev 5 code review (P1-5): the typed read (db/queries.ts readShopifyGraphQL) —
    // a transport failure is `no-answer` by where it happened, never by its
    // wording. Provider text never enters the error (redaction): the status,
    // the error codes, the counts.
    const answer = await readShopifyGraphQL(VARIANT_SKUS, { ids: asked });
    if (answer.kind === "no-answer") return { ok: false, error: `variantSkus: no answer (${answer.error})` };
    const { status, body } = answer;
    if (status < 200 || status >= 300) return { ok: false, error: `variantSkus: Shopify answered HTTP ${status}` };
    if (body?.errors) return { ok: false, error: `variantSkus: GraphQL errors (${graphQLErrorCodes(body.errors)})` };
    const nodes = body?.data?.nodes;
    if (!Array.isArray(nodes) || nodes.length !== asked.length) {
      return { ok: false, error: `variantSkus: incomplete answer (asked ${asked.length} ids, got ${Array.isArray(nodes) ? nodes.length : "no"} nodes)` };
    }
    for (let n = 0; n < nodes.length; n += 1) {
      const node: any = nodes[n];
      if (node === null) continue; // no node with this id
      if (node?.id === undefined) continue; // a node, but not a ProductVariant
      if (node.id !== asked[n]) return { ok: false, error: `variantSkus: node ${n} answers another id than ${asked[n]}` };
      if (node.sku === null || node.sku === "") continue; // the variant has no SKU
      if (typeof node.sku !== "string") return { ok: false, error: `variantSkus: incomplete answer for ${asked[n]} (sku is ${typeof node.sku})` };
      skus[numeric(asked[n])] = node.sku;
    }
  }
  return { ok: true, skus };
}

/**
 * The same read for a lifecycle STEP: a read failure throws an ordinary
 * Error, so the step retries and nothing is refused (the contract above).
 */
export async function variantSkus(variantIds: readonly string[]): Promise<Record<string, string>> {
  const read = await readVariantSkus(variantIds);
  if (!read.ok) throw new Error(read.error);
  return read.skus;
}
