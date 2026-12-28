// Admission's operation set (S2 plan L3): from the agreement and the facts read
// at admission, every external effect the admitted lines require, each with
// its exact frozen request. Pure — no db, no network, no clock, no randomness
// (ids and gift-card codes are passed in).
//
// Amounts come from `submission_lines` only. Nothing here recomputes a price,
// a fee or a credit multiplier: `pay_cents` is already the agreed amount in
// tender units (credit already ×1.15, S1).
import { refundTransactionAmount, type MoneySet } from "@/lib/returnPayload";
import { returnOwnedBy } from "./returnOwnership";
import { buildExchangeOrderVariables, type ExchangeInputRefusal, type ExchangeOrderSource } from "./exchangeOrderInput";
import type { NewOperation, SubmissionForAdmission, SubmissionLineRow } from "./ledger";
import type { FrozenMoney, OpKind, OpRequest } from "./types";
import { isSettlementEligible } from "@/lib/submissionStates";

export type ReturnFacts = {
  returnGid: string;
  status: string;
  hasExchangeLineItems: boolean;
  /** Return line item gid → its quantity, and how much of it Shopify has processed. */
  returnLines: Map<string, { quantity: number; processedQuantity: number }>;
  /** Fulfillment line item gid → the reverse-fulfillment line covering it. */
  reverseByFulfillment: Map<string, { id: string; totalQuantity: number }>;
  orderGid: string;
  customerGid: string | null;
  presentment: MoneySet | null;
};

/** The order that holds the customer's real payment (a replacement's root). */
export type PayingOrder = {
  orderGid: string;
  presentment: MoneySet | null;
  /** Transaction gid → gateway, for every transaction a refund may name. */
  gateways: Map<string, string>;
  /** The transaction a refund on this order is charged against. */
  transactionId: string | null;
};

export type PlanInput = {
  submission: SubmissionForAdmission;
  /** EVERY line of the submission. */
  lines: SubmissionLineRow[];
  /** The productsorder ids being admitted (already expanded to whole exchanges). */
  admit: number[];
  /** Every operation already in the ledger for this submission, with the lines it pays or serves. */
  existing: Array<{ id: string; kind: OpKind; scopeKey: string; members: number[] }>;
  /** productsorder row facts: its Shopify return and its stored refund parent. */
  rows: Map<number, { returnId: string | null; transactionId: string | null }>;
  returns: Map<string, ReturnFacts>;
  /** Set when the order is one of our replacement orders (exchange_of). */
  isReplacement: boolean;
  /** Required for refund-tender money outside a returnProcess (root/residual). */
  paying: PayingOrder | null;
  /** Santi's recorded approvals for lines of this submission (drizzle/0010). */
  approved?: ReadonlyMap<number, { amountCents: number; basis: string }>;
  order: ExchangeOrderSource & { id: string };
  newId: () => string;
  newGiftCardCode: () => string;
};

/**
 * What a Shopify return the plan needed is, when its facts were not in the
 * caller's read (the return of a row, or the one the exchange or the residual
 * is planned against). Explicit data: nobody parses a string to learn it.
 */
export type ReturnSubject = { kind: "return"; returnId: string } | { kind: "exchange" } | { kind: "residual" };

/**
 * Why the plan refuses — typed at its producer (F4 cutover D9-A; B3 left
 * this). `renderPlanRefusal` is presentation only: it gives the strings the
 * dashboard and the ledger's line status have always shown.
 */
export type PlanRefusal =
  | { kind: "not-accepted"; state: string }
  | { kind: "cancelling" }
  | { kind: "taken-by-hand" }
  | { kind: "not-in-submission"; productsorderId: number }
  | { kind: "no-return-line"; productsorderId: number }
  | { kind: "no-return"; productsorderId: number }
  /** The return's facts are not in the caller's read: the caller could not read it (F4 cutover R2-3, P1-3). */
  | { kind: "return-facts-missing"; subject: ReturnSubject }
  | { kind: "return-of-other-order"; returnOrderGid: string | null }
  | { kind: "native-exchange" }
  | { kind: "return-line-missing"; productsorderId: number }
  | { kind: "return-quantity"; productsorderId: number }
  | { kind: "approval-amount"; productsorderId: number }
  | { kind: "approval-partly-processed"; productsorderId: number }
  | { kind: "no-reverse-fulfillment-line"; productsorderId: number }
  /** A line's own refund parent is missing (`productsorderId`), or the paying order's (null). */
  | { kind: "no-refund-transaction"; productsorderId: number | null }
  | { kind: "return-not-open"; status: string }
  | { kind: "exchange-input"; reason: ExchangeInputRefusal }
  | { kind: "residual-without-paying-line" }
  | { kind: "no-customer-for-gift-card" }
  | { kind: "refund-transaction-not-on-paying-order" };

export type Plan =
  | { ok: true; ops: NewOperation[]; reverseFulfillment: Array<{ productsorder_id: number; rfo: string }> }
  | { ok: false; refusal: PlanRefusal };

/** The refusal as the dashboard and the ledger's line status have always shown it. Presentation only. */
export function renderPlanRefusal(r: PlanRefusal): string {
  switch (r.kind) {
    case "cancelling":
    case "taken-by-hand":
    case "native-exchange":
    case "residual-without-paying-line":
    case "no-customer-for-gift-card":
    case "refund-transaction-not-on-paying-order":
      return r.kind;
    case "not-accepted":
      return `not-accepted:${r.state}`;
    case "not-in-submission":
    case "no-return-line":
    case "no-return":
    case "return-line-missing":
    case "return-quantity":
    case "approval-amount":
    case "approval-partly-processed":
    case "no-reverse-fulfillment-line":
      return `${r.kind}:${r.productsorderId}`;
    case "no-refund-transaction":
      return r.productsorderId === null ? r.kind : `${r.kind}:${r.productsorderId}`;
    case "return-facts-missing":
      return `shopify-unreadable:${r.subject.kind === "return" ? r.subject.returnId : r.subject.kind}`;
    case "return-of-other-order":
      return `return-of-other-order:${r.returnOrderGid || "(none)"}`;
    case "return-not-open":
      return `return-not-open:${r.status}`;
    case "exchange-input":
      return r.reason.kind === "bad-replacement-variant" ? `bad-replacement-variant:${r.reason.productsorderId}` : r.reason.kind;
    default: {
      const never: never = r;
      throw new Error(`renderPlanRefusal: unhandled ${JSON.stringify(never)}`);
    }
  }
}

const held = (refusal: PlanRefusal): Plan => ({ ok: false, refusal });
const unreadable = (subject: ReturnSubject): Plan => held({ kind: "return-facts-missing", subject });

export const scopeKeys = {
  money: (s: string, po: number) => `money:${s}:${po}`,
  goods: (s: string, po: number) => `goods:${s}:${po}`,
  exchange: (s: string) => `exchange:${s}`,
  /** Historical only: release_hold ops admitted before FX (none is planned now). */
  hold: (s: string) => `hold:${s}`,
  residual: (s: string) => `residual:${s}`,
  /** One store-credit card for the paying lines one admission covers (ids sorted). */
  credit: (s: string, pos: readonly number[]) => `credit:${s}:${[...pos].sort((a, b) => a - b).join(",")}`,
};

/** The operation kinds that move money to the customer. */
const MONEY_KINDS: ReadonlySet<OpKind> = new Set<OpKind>(["process_refund", "root_refund", "gift_card"]);

const euros = (cents: number) => cents / 100;
/** S1 freezes the REST (bare) line item id; Shopify's refunds name the gid. */
const lineItemGid = (id: string) => (id.startsWith("gid://") ? id : `gid://shopify/LineItem/${id}`);
const shopMoney = (cents: number, currencyCode: string): FrozenMoney => ({
  amount: (cents / 100).toFixed(2),
  currencyCode,
});

export function planAdmission(input: PlanInput): Plan {
  const { submission: s, lines } = input;
  const byId = new Map(lines.map((l) => [l.productsorderId, l]));
  const scopes = new Set(input.existing.map((o) => o.scopeKey));
  const ops: NewOperation[] = [];
  const reverseFulfillment: Array<{ productsorder_id: number; rfo: string }> = [];
  const add = (op: Omit<NewOperation, "currency"> & { currency?: string }) => {
    if (scopes.has(op.scope_key)) return;
    scopes.add(op.scope_key);
    ops.push({ currency: s.currency, ...op });
  };

  // Store credit is ONE balance the customer spends as one, so the unit of
  // payment is the admission, not the line (#312385 received 86,82 + 86,82 +
  // 0,01 as three cards). Credit lines are collected here and paid by a single
  // gift card after the loop; each line's share stays explicit data
  // (`pay_cents`, the card's `members`).
  const isCredit = s.tender === "credit";
  const creditShares: Array<{ po: number; ret: ReturnFacts }> = [];
  // Whether a line's money is already owned by an operation: read from the
  // operations' `members` (explicit ownership), never from the shape of a
  // scope key, so a card paying several lines owns each of them. Per-line
  // `money:` keys of operations admitted before one-card-per-admission are
  // members-owned the same way.
  const ownsMoney = (po: number) =>
    scopes.has(scopeKeys.money(s.id, po)) ||
    input.existing.some((o) => MONEY_KINDS.has(o.kind) && o.members.includes(po)) ||
    creditShares.some((c) => c.po === po);

  // Shopify's return lifecycle gates every NEW obligation (finding 2): an
  // operation may only be created against an OPEN return. A closed or
  // cancelled return was settled or withdrawn outside this ledger, so creating
  // money against it could pay twice. Operations admitted while it was OPEN
  // are untouched by this — recovery executes them after closure.
  const notOpen = (ret: ReturnFacts, scopeKey: string): Plan | null =>
    !scopes.has(scopeKey) && ret.status !== "OPEN" ? held({ kind: "return-not-open", status: ret.status }) : null;

  if (!isSettlementEligible(s.state)) return held({ kind: "not-accepted", state: s.state });
  if (s.holder === "cancellation") return held({ kind: "cancelling" });
  if (s.holder === "manual") return held({ kind: "taken-by-hand" });

  // FX §#4 — exchange first. A submission with an exchange gets ONE
  // replacement order, and it is the gate of everything else planned for the
  // submission: goods, refunds, cards and the residual all carry
  // `after: gate`, so nothing of the submission moves before the replacement
  // order exists (claim, recovery and settle.runnable already honour `after`).
  // The gate id is fixed here, before any other op is planned: the existing
  // exchange op's, or the one about to be planned. An approved line's exchange
  // was made before the ledger: what is approved is money (D1), never a
  // second replacement order.
  const cambio = lines.filter((l) => l.action === "CAMBIO" && !input.approved?.has(l.productsorderId));
  const existingExchange = input.existing.find((o) => o.scopeKey === scopeKeys.exchange(s.id));
  const gate: string | null = cambio.length > 0 ? existingExchange?.id ?? input.newId() : null;

  for (const po of input.admit) {
    const line = byId.get(po);
    if (!line) return held({ kind: "not-in-submission", productsorderId: po });
    if (!line.returnLineItemId) return held({ kind: "no-return-line", productsorderId: po });
    const row = input.rows.get(po);
    if (!row?.returnId) return held({ kind: "no-return", productsorderId: po });
    const ret = input.returns.get(row.returnId);
    if (!ret) return unreadable({ kind: "return", returnId: row.returnId });
    // A row's return is identity only when it is this order's (returnOwnership).
    if (!returnOwnedBy(input.order.id, ret.orderGid)) return held({ kind: "return-of-other-order", returnOrderGid: ret.orderGid || null });
    const approval = input.approved?.get(po);
    // Historical native exchanges are not ours to settle (L6): S3 lists them.
    // An approved payment on one is money only, paid on Santi's authority.
    if (ret.hasExchangeLineItems && !approval) return held({ kind: "native-exchange" });

    const rli = ret.returnLines.get(line.returnLineItemId);
    if (!rli) return held({ kind: "return-line-missing", productsorderId: po });
    if (rli.quantity < line.quantity) return held({ kind: "return-quantity", productsorderId: po });

    const resolveRfo = (): string | null => {
      if (line.reverseFulfillmentLineItemId) return line.reverseFulfillmentLineItemId;
      const found = line.fulfillmentLineItemId
        ? ret.reverseByFulfillment.get(line.fulfillmentLineItemId)
        : undefined;
      if (!found) return null;
      reverseFulfillment.push({ productsorder_id: po, rfo: found.id });
      return found.id;
    };

    if (approval) {
      // S3 D1/D2: a payment Santi approved after the reconciliation found no
      // evidence of one, for exactly the amount he stated. The approval
      // replaces the OPEN gate (it is the explicit finding that nothing was
      // settled outside the ledger), so the return may be closed. Money is
      // never folded into a returnProcess here — it goes to the payment (a
      // refundCreate on the order holding it) or a gift card — and the goods
      // are processed only where Shopify still can: an OPEN return whose line
      // is not processed at all. A processed line, or a closed return, gets no
      // goods operation: it would be refused forever. A partly processed line
      // is neither, and waits for a human.
      if (approval.amountCents !== line.payCents || line.payCents <= 0) return held({ kind: "approval-amount", productsorderId: po });
      const processed = rli.processedQuantity;
      if (processed > 0 && processed < line.quantity) return held({ kind: "approval-partly-processed", productsorderId: po });
      if (ret.status === "OPEN" && processed === 0) {
        const rfo = resolveRfo();
        if (!rfo) return held({ kind: "no-reverse-fulfillment-line", productsorderId: po });
        add({
          id: input.newId(),
          kind: "process_goods",
          scope_key: scopeKeys.goods(s.id, po),
          members: [po],
          after: gate,
          request: {
            kind: "process_goods",
            variables: {
              input: {
                returnId: ret.returnGid,
                notifyCustomer: false,
                returnLineItems: [
                  {
                    id: line.returnLineItemId,
                    quantity: line.quantity,
                    dispositions: [
                      { reverseFulfillmentOrderLineItemId: rfo, quantity: line.quantity, dispositionType: "NOT_RESTOCKED" },
                    ],
                  },
                ],
              },
            },
            check: {
              returnId: ret.returnGid,
              returnLineItemId: line.returnLineItemId,
              reverseFulfillmentLineItemId: rfo,
              quantity: line.quantity,
            },
          },
          amount_cents: 0,
        });
      }
      // The approval replaces the OPEN gate, so the share joins without it.
      if (isCredit) {
        if (!ownsMoney(po)) creditShares.push({ po, ret });
        continue;
      }
      const money = moneyOperation(input, ret, line.payCents, scopeKeys.money(s.id, po), [po], gate);
      if ("refusal" in money) return held(money.refusal);
      add(money);
      continue;
    }

    const rfo = resolveRfo();
    if (!rfo) return held({ kind: "no-reverse-fulfillment-line", productsorderId: po });

    const goodsInput = (financialTransfer?: Record<string, unknown>, notify = false) => ({
      input: {
        returnId: ret.returnGid,
        notifyCustomer: notify,
        returnLineItems: [
          {
            id: line.returnLineItemId,
            quantity: line.quantity,
            dispositions: [
              {
                reverseFulfillmentOrderLineItemId: rfo,
                quantity: line.quantity,
                dispositionType: "NOT_RESTOCKED",
              },
            ],
          },
        ],
        ...(financialTransfer ? { financialTransfer } : {}),
      },
    });
    const goodsCheck = {
      returnId: ret.returnGid,
      returnLineItemId: line.returnLineItemId,
      reverseFulfillmentLineItemId: rfo!,
      quantity: line.quantity,
    };

    const refundInReturn = s.tender === "refund" && !input.isReplacement && line.payCents > 0;
    if (refundInReturn) {
      // Goods and money in ONE returnProcess: the money is bounded by the
      // line's unprocessed quantity, so it cannot apply twice.
      const parentId = row.transactionId;
      if (!parentId) return held({ kind: "no-refund-transaction", productsorderId: po });
      const money = refundTransactionAmount(euros(line.payCents), ret.presentment);
      const closed = notOpen(ret, scopeKeys.money(s.id, po));
      if (closed) return closed;
      const request: OpRequest = {
        kind: "process_refund",
        variables: goodsInput(
          {
            issueRefund: {
              orderTransactions: [
                { parentId, transactionAmount: { amount: money.amount, currencyCode: money.currencyCode } },
              ],
            },
          },
          true
        ),
        check: {
          ...goodsCheck,
          refund: { parentTransactionId: parentId, money, lineItemGid: lineItemGid(line.shopifyLineItemId) },
        },
      };
      add({
        id: input.newId(),
        kind: "process_refund",
        scope_key: scopeKeys.money(s.id, po),
        members: [po],
        after: gate,
        request,
        amount_cents: line.payCents,
      });
      continue;
    }

    const goodsClosed = notOpen(ret, scopeKeys.goods(s.id, po));
    if (goodsClosed) return goodsClosed;
    add({
      id: input.newId(),
      kind: "process_goods",
      scope_key: scopeKeys.goods(s.id, po),
      members: [po],
      after: gate,
      request: { kind: "process_goods", variables: goodsInput(), check: goodsCheck },
      amount_cents: 0,
    });

    if (line.payCents > 0 && isCredit) {
      if (!ownsMoney(po)) {
        if (ret.status !== "OPEN") return held({ kind: "return-not-open", status: ret.status });
        creditShares.push({ po, ret });
      }
    } else if (line.payCents > 0) {
      const moneyClosed = notOpen(ret, scopeKeys.money(s.id, po));
      if (moneyClosed) return moneyClosed;
      const money = moneyOperation(input, ret, line.payCents, scopeKeys.money(s.id, po), [po], gate);
      if ("refusal" in money) return held(money.refusal);
      add(money);
    }
  }

  // One replacement order for every exchanged garment of the submission,
  // always with the shop's inventory policy (FX §#4): Shopify refuses an
  // oversell instead of creating a stockless order. Its own `after` is null.
  if (gate && !existingExchange) {
    const members = cambio.map((l) => l.productsorderId);
    // The customer the order is created for: the one on the return's order.
    const anyReturn = input.returns.get(input.rows.get(members[0])?.returnId ?? "");
    if (!anyReturn) return unreadable({ kind: "exchange" });
    const exchangeClosed = notOpen(anyReturn, scopeKeys.exchange(s.id));
    if (exchangeClosed) return exchangeClosed;
    const built = buildExchangeOrderVariables({
      opId: gate,
      order: input.order,
      customerGid: anyReturn.customerGid,
      lines: cambio.map((l) => ({
        productsorderId: l.productsorderId,
        newVariantId: l.newVariantId,
        quantity: l.quantity,
      })),
    });
    if (!built.ok) return held({ kind: "exchange-input", reason: built.refusal });
    const lineItems = built.variables.order.lineItems as Array<{ variantId: string; quantity: number }>;
    add({
      id: gate,
      kind: "exchange_order",
      scope_key: scopeKeys.exchange(s.id),
      members,
      after: null,
      request: {
        kind: "exchange_order",
        variables: built.variables,
        check: {
          sourceIdentifier: gate,
          customerGid: anyReturn.customerGid,
          lines: cambio.map((l, i) => ({
            sourceProductsorderId: l.productsorderId,
            variantGid: lineItems[i].variantId,
            quantity: l.quantity,
            stripeFundedCents: l.stripeFundedCents,
          })),
        },
      },
      amount_cents: 0,
    });
  }

  // The submission's own indivisible cents: once, and only when this
  // admission leaves no line that owes money without its money operation.
  // Its members are EVERY paying line (finding 7): completion is "every op a
  // line belongs to is done", so no paying line — and so not the return —
  // reads as settled or refunded while the residual is still owed.
  const payLines = lines.filter((l) => l.payCents > 0);
  const residualDue = s.residualCents > 0 && !scopes.has(scopeKeys.residual(s.id));
  if (residualDue && payLines.length === 0) return held({ kind: "residual-without-paying-line" });
  const completes = residualDue && payLines.every((l) => ownsMoney(l.productsorderId));
  const residualReturn = (): ReturnFacts | undefined => {
    const anyLine = lines.find((l) => input.rows.get(l.productsorderId)?.returnId);
    return anyLine ? input.returns.get(input.rows.get(anyLine.productsorderId)!.returnId!) : undefined;
  };

  if (isCredit) {
    // ONE card for this admission: every credit share it covers, plus the
    // residual when it leaves no paying line uncovered. That card owns the
    // residual scope (one per submission), so the residual can never be minted
    // twice; otherwise its key names exactly the lines it pays.
    if (creditShares.length > 0 || completes) {
      const ret = creditShares[0]?.ret ?? residualReturn();
      if (!ret) return unreadable({ kind: "residual" });
      if (completes) {
        const residualClosed = notOpen(ret, scopeKeys.residual(s.id));
        if (residualClosed) return residualClosed;
      }
      const sharePos = creditShares.map((c) => c.po);
      const cents =
        sharePos.reduce((sum, po) => sum + byId.get(po)!.payCents, 0) + (completes ? s.residualCents : 0);
      const members = Array.from(
        new Set([...sharePos, ...(completes ? payLines.map((l) => l.productsorderId) : [])])
      ).sort((a, b) => a - b);
      const money = moneyOperation(
        input,
        ret,
        cents,
        completes ? scopeKeys.residual(s.id) : scopeKeys.credit(s.id, sharePos),
        members,
        gate
      );
      if ("refusal" in money) return held(money.refusal);
      add(money);
    }
  } else if (completes) {
    const ret = residualReturn();
    if (!ret) return unreadable({ kind: "residual" });
    const residualClosed = notOpen(ret, scopeKeys.residual(s.id));
    if (residualClosed) return residualClosed;
    const money = moneyOperation(
      input,
      ret,
      s.residualCents,
      scopeKeys.residual(s.id),
      payLines.map((l) => l.productsorderId),
      gate
    );
    if ("refusal" in money) return held(money.refusal);
    add(money);
  }

  return { ok: true, ops, reverseFulfillment };
}

/**
 * Money that is not folded into a returnProcess: a gift card in credit, or a
 * refundCreate on the order holding the real payment (a replacement's root,
 * or — for the residual — the order itself).
 */
function moneyOperation(
  input: PlanInput,
  ret: ReturnFacts,
  cents: number,
  scopeKey: string,
  members: number[],
  /** The submission's exchange op when it has one (FX §#4): money waits for it. */
  after: string | null
): NewOperation | { refusal: PlanRefusal } {
  const id = input.newId();
  const marker = `[${id}]`;
  if (input.submission.tender === "credit") {
    if (!ret.customerGid) return { refusal: { kind: "no-customer-for-gift-card" } };
    const code = input.newGiftCardCode();
    const money = shopMoney(cents, input.submission.currency);
    return {
      id,
      kind: "gift_card",
      scope_key: scopeKey,
      members,
      after,
      currency: input.submission.currency,
      amount_cents: cents,
      request: {
        kind: "gift_card",
        variables: {
          input: {
            initialValue: money.amount,
            code,
            customerId: ret.customerGid,
            note: `Store credit for the return on ${input.order.orderNumber} ${marker}`,
          },
        },
        check: { code, customerGid: ret.customerGid, money, noteMarker: marker },
      },
    };
  }

  const paying = input.paying;
  if (!paying?.transactionId) return { refusal: { kind: "no-refund-transaction", productsorderId: null } };
  const gateway = paying.gateways.get(paying.transactionId);
  if (!gateway) return { refusal: { kind: "refund-transaction-not-on-paying-order" } };
  const money = refundTransactionAmount(euros(cents), paying.presentment);
  return {
    id,
    kind: "root_refund",
    scope_key: scopeKey,
    members,
    after,
    currency: input.submission.currency,
    amount_cents: cents,
    request: {
      kind: "root_refund",
      variables: {
        input: {
          orderId: paying.orderGid,
          notify: true,
          note: `${marker} Return on ${input.order.orderNumber}`,
          currency: money.currencyCode,
          transactions: [
            {
              orderId: paying.orderGid,
              parentId: paying.transactionId,
              amount: money.amount,
              gateway,
              kind: "REFUND",
            },
          ],
        },
      },
      check: {
        orderGid: paying.orderGid,
        marker,
        parentTransactionId: paying.transactionId,
        money,
      },
    },
  };
}
