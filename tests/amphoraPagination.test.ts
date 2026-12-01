import { beforeEach, describe, expect, it, vi } from "vitest";

// GET /returns is paginated (company-api.yaml, tag "Pagination"): `next_url`
// while results remain, null at the end. The lifecycle's read-back (F4 R3)
// looks for ONE record by external_id, so a reader that stops at page one can
// miss it and turn a booked collection into an "unknown" — or worse.

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
process.env.AMPHORA_COMPANY_API_URL = "https://api.amphora.test/prod-integrations-api";

const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, request: http.request } };
});

import { getAmphoraReturnsByIds, getAmphoraReturnsByOrderName, nextAmphoraPage } from "@/lib/server/amphora";

const BASE = "https://api.amphora.test/prod-integrations-api";
const page = (ids: string[], next: string | null) => ({ data: { return_orders: ids.map((id) => ({ id, external_id: id })), next_url: next } });

describe("Amphora GET /returns pagination", () => {
  beforeEach(() => http.request.mockReset());

  it("follows next_url to the end — absolute or a path under the base — and returns every record", async () => {
    http.request
      .mockResolvedValueOnce(page(["RET 1", "RET 2"], `${BASE}/Shameless/returns?order_names=%23100&cursor=2`))
      .mockResolvedValueOnce(page(["RET 3"], "/Shameless/returns?order_names=%23100&cursor=3"))
      .mockResolvedValueOnce(page(["RET 4"], null));
    const all = await getAmphoraReturnsByOrderName("#100");
    expect(all.map((r) => r.id)).toEqual(["RET 1", "RET 2", "RET 3", "RET 4"]);
    expect(http.request.mock.calls.map(([c]) => [c.url, c.params])).toEqual([
      [`${BASE}/Shameless/returns`, { order_names: "#100" }],
      [`${BASE}/Shameless/returns?order_names=%23100&cursor=2`, undefined],
      [`${BASE}/Shameless/returns?order_names=%23100&cursor=3`, undefined],
    ]);
    for (const [c] of http.request.mock.calls) expect(c.headers["x-api-key"]).toBe("amphora-key");
  });

  it("by ids, the same way", async () => {
    http.request.mockResolvedValueOnce(page(["RET 9"], `${BASE}/Shameless/returns?ids=RET%209&cursor=2`)).mockResolvedValueOnce(page(["RET 10"], ""));
    expect((await getAmphoraReturnsByIds(["RET 9"])).map((r) => r.id)).toEqual(["RET 9", "RET 10"]);
    expect(http.request.mock.calls[0][0].params).toEqual({ ids: "RET 9" });
  });

  it("never sends the key to another host, never loops, never guesses a shape", async () => {
    http.request.mockResolvedValueOnce(page(["RET 1"], "https://elsewhere.test/returns?cursor=2"));
    await expect(getAmphoraReturnsByOrderName("#100")).rejects.toThrow(/leaves/);
    expect(http.request).toHaveBeenCalledTimes(1);

    http.request.mockReset();
    const again = `${BASE}/Shameless/returns?cursor=2`;
    http.request.mockResolvedValueOnce(page(["RET 1"], again)).mockResolvedValueOnce(page(["RET 2"], again));
    await expect(getAmphoraReturnsByOrderName("#100")).rejects.toThrow(/repeated/);

    expect(() => nextAmphoraPage(BASE, "returns?cursor=2")).toThrow(/unknown shape/);
    expect(nextAmphoraPage(BASE, null)).toBeNull();
  });
});
