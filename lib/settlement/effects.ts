// The ONE money boundary (S2 plan L7).
//
// `import "server-only"`, NOT "use server": every export of a "use server"
// module is a public endpoint, and nothing here may be one. This file holds the
// only copies of the settlement mutations — returnProcess, refundCreate,
// giftCardCreate, orderCreate and draftOrderDelete — all on SHOPIFY_API_VERSION
// and each validated against the 2026-04 schema with validate.mjs.
//
// Its exports that post are `send(op, dispatchToken)` and
// `releaseHoldDraft(authority)`. The dispatch token is the row the ledger's
// dispatch UPDATE returned (lib/settlement/ledger.ts): a caller that does not
// hold a dispatched row for this exact op, attempt and lease generation cannot
// send. The hold-release authority is minted only by lib/settlement/
// holdRelease.ts, the one-off MIGRATION that releases the stock-hold drafts
// placed before FX, from the order's persisted pointer and after reading the
// draft (FX §#8). Nothing places a stock-hold draft any more. Same document,
// same transport, same API version as the historical release_hold.
// Variables are the op's frozen request, posted verbatim — nothing is built or
// recomputed here.
import "server-only";
import type { DispatchToken } from "./ledger";
import type { Operation } from "./types";
import { shopifyGraphQL, type ShopifyAnswer } from "./shopify";
import {
  GIFT_CARD_EVIDENCE_FIELDS,
  ORDER_EVIDENCE_FIELDS,
  REFUND_EVIDENCE_FIELDS,
  RETURN_EVIDENCE_FIELDS,
} from "./reads";

export const RETURN_PROCESS = `
  mutation SettlementReturnProcess($input: ReturnProcessInput!) {
    returnProcess(input: $input) {
      return {${RETURN_EVIDENCE_FIELDS}
      }
      userErrors { code field message }
    }
  }`;

export const REFUND_CREATE = `
  mutation SettlementRefundCreate($input: RefundInput!, $idempotencyKey: String!) {
    refundCreate(input: $input) @idempotent(key: $idempotencyKey) {
      refund {${REFUND_EVIDENCE_FIELDS}
      }
      userErrors { field message }
    }
  }`;

export const GIFT_CARD_CREATE = `
  mutation SettlementGiftCardCreate($input: GiftCardCreateInput!) {
    giftCardCreate(input: $input) {
      giftCard {${GIFT_CARD_EVIDENCE_FIELDS}
      }
      userErrors { code field message }
    }
  }`;

export const ORDER_CREATE = `
  mutation SettlementOrderCreate($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
    orderCreate(order: $order, options: $options) {
      order {${ORDER_EVIDENCE_FIELDS}
      }
      userErrors { field message }
    }
  }`;

export const DRAFT_ORDER_DELETE = `
  mutation SettlementDraftOrderDelete($input: DraftOrderDeleteInput!) {
    draftOrderDelete(input: $input) {
      deletedId
      userErrors { field message }
    }
  }`;

declare const holdAuthority: unique symbol;
/** Proof that the FX migration read this order's persisted pointer and this draft (§#8). */
export type HoldReleaseAuthority = {
  readonly orderId: string;
  readonly draftOrderId: string;
  readonly by: "migration";
  readonly [holdAuthority]: true;
};

/** Delete a pre-FX stock-hold draft outside the ledger, with the migration's authority. */
export async function releaseHoldDraft(authority: HoldReleaseAuthority): Promise<ShopifyAnswer> {
  if (!authority?.draftOrderId || !authority.orderId) {
    throw new Error("releaseHoldDraft: no hold-release authority");
  }
  return shopifyGraphQL(DRAFT_ORDER_DELETE, { input: { id: authority.draftOrderId } });
}

/** The refundCreate idempotency key: one per (op, attempt). */
export function idempotencyKeyOf(op: Pick<Operation, "id" | "attempt">): string {
  return `${op.id}:${op.attempt}`;
}

export async function send(op: Operation, token: DispatchToken, timeoutMs?: number): Promise<ShopifyAnswer> {
  if (
    token.state !== "dispatched" ||
    token.id !== op.id ||
    token.attempt !== op.attempt ||
    token.leaseGen !== op.leaseGen ||
    !token.owner ||
    token.owner !== op.owner
  ) {
    throw new Error(`send: op ${op.id} attempt ${op.attempt} holds no dispatch for this call`);
  }
  const request = token.request;
  switch (request.kind) {
    case "process_goods":
    case "process_refund":
      return shopifyGraphQL(RETURN_PROCESS, request.variables, timeoutMs);
    case "root_refund":
      return shopifyGraphQL(
        REFUND_CREATE,
        {
          ...request.variables,
          idempotencyKey: idempotencyKeyOf(token),
        },
        timeoutMs
      );
    case "gift_card":
      return shopifyGraphQL(GIFT_CARD_CREATE, request.variables, timeoutMs);
    case "exchange_order":
      return shopifyGraphQL(ORDER_CREATE, request.variables, timeoutMs);
    case "release_hold":
      return shopifyGraphQL(DRAFT_ORDER_DELETE, request.variables, timeoutMs);
  }
}
