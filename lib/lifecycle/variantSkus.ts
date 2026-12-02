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
import { shopifyGraphQL } from "@/db/queries";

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

/**
 * The SKU of each variant (numeric id or GID), keyed by the numeric id. A
 * variant absent from the map is one Shopify AUTHORITATIVELY answered with no
 * SKU (see above); a read that could not establish that throws.
 */
export async function variantSkus(variantIds: readonly string[]): Promise<Record<string, string>> {
  const ids = Array.from(new Set(variantIds.map(numeric))).filter(Boolean);
  const skus: Record<string, string> = {};
  for (let i = 0; i < ids.length; i += PAGE) {
    const asked = ids.slice(i, i + PAGE).map((id) => `${GID}${id}`);
    const { status, body } = await shopifyGraphQL(VARIANT_SKUS, { ids: asked });
    if (status < 200 || status >= 300) throw new Error(`variantSkus: Shopify answered HTTP ${status}`);
    if (body?.errors) throw new Error(`variantSkus: GraphQL errors ${JSON.stringify(body.errors)}`);
    const nodes = body?.data?.nodes;
    if (!Array.isArray(nodes) || nodes.length !== asked.length) {
      throw new Error(
        `variantSkus: incomplete answer (asked ${asked.length} ids, got ${Array.isArray(nodes) ? nodes.length : "no"} nodes)`
      );
    }
    nodes.forEach((node: any, n: number) => {
      if (node === null) return; // no node with this id
      if (node?.id === undefined) return; // a node, but not a ProductVariant
      if (node.id !== asked[n]) {
        throw new Error(`variantSkus: node ${n} answers ${JSON.stringify(node.id)}, asked ${asked[n]}`);
      }
      if (node.sku === null || node.sku === "") return; // the variant has no SKU
      if (typeof node.sku !== "string") {
        throw new Error(`variantSkus: incomplete answer for ${asked[n]}: ${JSON.stringify(node)}`);
      }
      skus[numeric(asked[n])] = node.sku;
    });
  }
  return skus;
}
