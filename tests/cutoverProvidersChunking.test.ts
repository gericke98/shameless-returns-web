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
