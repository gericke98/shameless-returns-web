import { describe, expect, it, vi } from "vitest";
import { readOrderReturns } from "@/lib/operator/shopifyOrderReturns";
import type { ShopifyAnswer } from "@/lib/settlement/shopify";

// The Shopify half of a stray's evidence (cancel-stray plan §1, REV 2): every
// return on the order, every page, with each return's status and the
// fulfillment line items it holds — F4's own ORDER_RETURNS document
// (lib/lifecycle/providers/shopifyReturn.ts) plus the order's createdAt, which
// bounds the Amphora read. Anything short of a complete answer is unreadable.

const ORDER = "13586298732870";
const ret = (id: string, status: string, flis: Array<string | null>, more = false) => ({
  id,
  status,
  returnLineItems: {
    pageInfo: { hasNextPage: more },
    nodes: flis.map((f) => (f === null ? {} : { fulfillmentLineItem: { id: f } })),
  },
});
const answer = (returns: unknown[], next: string | null = null, createdAt = "2026-11-20T09:00:00Z"): ShopifyAnswer => ({
  kind: "answer",
  body: { data: { order: { createdAt, returns: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes: returns } } } },
});

describe("readOrderReturns", () => {
  it("reads every page of the order's returns, each with its status and lines", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(answer([ret("gid://shopify/Return/1", "REQUESTED", ["gid://shopify/FulfillmentLineItem/7"])], "c2"))
      .mockResolvedValueOnce(answer([ret("gid://shopify/Return/2", "CLOSED", ["gid://shopify/FulfillmentLineItem/8", null])]));
    const read = await readOrderReturns(ORDER, transport);
    expect(read).toEqual({
      ok: true,
      orderCreatedAt: new Date("2026-11-20T09:00:00Z"),
      returns: [
        { id: "gid://shopify/Return/1", status: "REQUESTED", lines: ["gid://shopify/FulfillmentLineItem/7"] },
        { id: "gid://shopify/Return/2", status: "CLOSED", lines: ["gid://shopify/FulfillmentLineItem/8", null] },
      ],
    });
    expect(transport.mock.calls.map(([q, v]) => [/query (\w+)/.exec(q)![1], v])).toEqual([
      ["OrderReturns", { id: `gid://shopify/Order/${ORDER}`, after: null }],
      ["OrderReturns", { id: `gid://shopify/Order/${ORDER}`, after: "c2" }],
    ]);
  });

  it("an order with no returns is a complete, empty read", async () => {
    expect(await readOrderReturns(ORDER, vi.fn().mockResolvedValueOnce(answer([])))).toMatchObject({ ok: true, returns: [] });
  });

  it("is unreadable on no answer, top-level errors, no order, an unknown body, or a return with more lines than one page", async () => {
    const cases: Array<[ShopifyAnswer, RegExp]> = [
      [{ kind: "no-answer", error: "HTTP 503" }, /HTTP 503/],
      [{ kind: "no-answer", error: "Shopify is not configured: SHOPIFY_ADMIN_TOKEN" }, /not configured/],
      [{ kind: "answer", body: { errors: [{ message: "Access denied for returns field" }] } }, /Access denied/],
      [{ kind: "answer", body: { data: { order: null } } }, /no order/],
      [{ kind: "answer", body: { data: { order: { createdAt: "2026-11-20T09:00:00Z" } } } }, /unknown shape/],
      [{ kind: "answer", body: { data: { order: { createdAt: "not a date", returns: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }, /createdAt/],
      [answer([{ id: "gid://shopify/Return/1", returnLineItems: { pageInfo: { hasNextPage: false }, nodes: [] } }]), /unknown shape/],
      [answer([ret("gid://shopify/Return/1", "OPEN", ["gid://shopify/FulfillmentLineItem/7"], true)]), /more line items/],
    ];
    for (const [reply, reason] of cases) {
      expect(await readOrderReturns(ORDER, vi.fn().mockResolvedValueOnce(reply))).toEqual({ ok: false, reason: expect.stringMatching(reason) });
    }
  });

  it("a page that says there is more but gives no cursor is unreadable, not complete", async () => {
    const reply: ShopifyAnswer = {
      kind: "answer",
      body: { data: { order: { createdAt: "2026-11-20T09:00:00Z", returns: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } },
    };
    expect(await readOrderReturns(ORDER, vi.fn().mockResolvedValueOnce(reply))).toMatchObject({ ok: false });
  });

  it("Codex P2: a cursor that repeats is unreadable, and no further page is asked for", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(answer([], "same"))
      .mockResolvedValueOnce(answer([], "same"))
      .mockResolvedValueOnce(answer([]));
    expect(await readOrderReturns(ORDER, transport)).toEqual({ ok: false, reason: expect.stringMatching(/page 2.*cursor "same" repeated/) });
    expect(transport.mock.calls.map(([, v]) => v.after)).toEqual([null, "same"]);
  });

  it("Codex P2: a cycle over several cursors is unreadable, and no further page is asked for", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(answer([], "a"))
      .mockResolvedValueOnce(answer([], "b"))
      .mockResolvedValueOnce(answer([], "c"))
      .mockResolvedValueOnce(answer([], "a"))
      .mockResolvedValueOnce(answer([]));
    expect(await readOrderReturns(ORDER, transport)).toEqual({ ok: false, reason: expect.stringMatching(/page 4.*cursor "a" repeated/) });
    expect(transport.mock.calls.map(([, v]) => v.after)).toEqual([null, "a", "b", "c"]);
  });

  it("a failure on page two is unreadable — what page one said is not kept", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(answer([ret("gid://shopify/Return/1", "DECLINED", [])], "c2"))
      .mockResolvedValueOnce({ kind: "no-answer", error: "timeout" });
    expect(await readOrderReturns(ORDER, transport)).toEqual({ ok: false, reason: expect.stringMatching(/page 2.*timeout/) });
  });
});
