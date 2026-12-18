import { describe, expect, it, vi } from "vitest";

// Rev 5 R5-4 (F-B8-3): the census reads Amphora for every name / id at once;
// the real provider chunks at the Company API's 50 values per request
// (company-api.yaml: order_names and ids, max 50), each chunk a complete read.
const calls = vi.hoisted(() => ({ names: [] as string[][], ids: [] as string[][] }));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByOrderNames: async (names: readonly string[]) => {
    calls.names.push([...names]);
    return names.map((n) => ({ id: `RET ${n}`, order_id: `SHP ${n}`, name: n }));
  },
  getAmphoraReturnsByIds: async (ids: readonly string[]) => {
    calls.ids.push([...ids]);
    return ids.map((id) => ({ id }));
  },
}));

const shopify = vi.hoisted(() => ({ pages: [] as any[], asked: [] as any[] }));
vi.mock("@/lib/settlement/shopify", () => ({
  shopifyGraphQL: async (_q: string, variables: any) => {
    shopify.asked.push(variables);
    return { kind: "answer", body: shopify.pages.shift() };
  },
}));
const page = (nodes: any[], pageInfo: any) => ({ data: { order: { returns: { nodes, pageInfo } } } });
const ret = (id: string, lines: any[] = [{ id: "gid://shopify/ReturnLineItem/1", quantity: 1, fulfillmentLineItem: { lineItem: { sku: "A" } } }], linesInfo: any = { hasNextPage: false }) => ({
  id, status: "OPEN", returnLineItems: { nodes: lines, pageInfo: linesInfo },
});

describe("cutoverProviders: complete Shopify returns (Rev 5 code review, P2)", () => {
  const read = async () => (await import("@/lib/parcels/providers")).cutoverProviders.orderReturns("gid://shopify/Order/1");
  it("reads every page while the cursor moves", async () => {
    shopify.pages = [page([ret("gid://shopify/Return/1")], { hasNextPage: true, endCursor: "c1" }), page([ret("gid://shopify/Return/2")], { hasNextPage: false })];
    const r = await read();
    expect(r.ok && r.returns.map((x) => x.id)).toEqual(["gid://shopify/Return/1", "gid://shopify/Return/2"]);
  });
  it("a cursor that does not move, a line connection without pageInfo, a line without an id or a whole quantity: unreadable", async () => {
    shopify.pages = [page([], { hasNextPage: true, endCursor: "c1" }), page([], { hasNextPage: true, endCursor: "c1" })];
    expect(await read()).toEqual({ ok: false, error: "the returns connection's cursor did not move" });
    shopify.pages = [page([ret("gid://shopify/Return/1", undefined, undefined as any)], { hasNextPage: false })];
    shopify.pages[0].data.order.returns.nodes[0].returnLineItems.pageInfo = undefined;
    expect(await read()).toEqual({ ok: false, error: "gid://shopify/Return/1: return lines missing from the answer" });
    shopify.pages = [page([ret("gid://shopify/Return/1", [{ quantity: 1 }])], { hasNextPage: false })];
    expect(await read()).toEqual({ ok: false, error: "gid://shopify/Return/1: a return line without its id" });
    shopify.pages = [page([ret("gid://shopify/Return/1", [{ id: "x", quantity: "1" }])], { hasNextPage: false })];
    expect(await read()).toEqual({ ok: false, error: "gid://shopify/Return/1: line x without a whole quantity" });
    shopify.pages = [page([{ status: "OPEN" }], { hasNextPage: false })];
    expect(await read()).toEqual({ ok: false, error: "a return without its id in the answer" });
  });
});

describe("cutoverProviders: chunked Amphora reads", () => {
  it("51 names are two requests (50 + 1); 101 ids are three (50 + 50 + 1); every record is returned", async () => {
    const { cutoverProviders } = await import("@/lib/parcels/providers");
    const names = Array.from({ length: 51 }, (_, i) => `#${i}`);
    const ids = Array.from({ length: 101 }, (_, i) => `RET ${i}`);
    expect(await cutoverProviders.amphoraByOrderNames(names)).toHaveLength(51);
    expect(await cutoverProviders.amphoraByIds(ids)).toHaveLength(101);
    expect(calls.names.map((c) => c.length)).toEqual([50, 1]);
    expect(calls.ids.map((c) => c.length)).toEqual([50, 50, 1]);
  });
});
