import { afterEach, describe, expect, it } from "vitest";
import { gatewayRefusal, gatewaySecret } from "@/lib/server/gateway";
import { verifyCronRequest } from "@/lib/server/cron";

// Change-method C6 / R3-8 item 7: the gateway's credential. Bearer
// GATEWAY_SECRET, compared in constant time by the SAME comparison the cron
// check uses (lib/server/bearer.ts); unset → the API is switched off (503),
// wrong → 401. The routes' own tests call each route through this check.

const req = (authorization?: string) =>
  new Request("https://x.test/api/returns", authorization ? { headers: { authorization } } : {});

afterEach(() => {
  delete process.env.GATEWAY_SECRET;
  delete process.env.CRON_SECRET;
});

describe("gatewayRefusal", () => {
  it("lets exactly Bearer $GATEWAY_SECRET through", () => {
    process.env.GATEWAY_SECRET = "g4teway";
    expect(gatewayRefusal(req("Bearer g4teway"))).toBeNull();
  });

  it.each([[undefined], [""], ["g4teway"], ["Bearer g4tewa"], ["bearer g4teway"], ["Bearer  g4teway"], ["Bearer g4teway2"]])(
    "answers 401 unauthorized to %j",
    async (header) => {
      process.env.GATEWAY_SECRET = "g4teway";
      const res = gatewayRefusal(req(header))!;
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
  );

  it.each([[undefined], [""], ["   "]])("answers 503 gateway-disabled when GATEWAY_SECRET is %j, whatever is sent", async (secret) => {
    if (secret !== undefined) process.env.GATEWAY_SECRET = secret;
    expect(gatewaySecret()).toBeNull();
    for (const header of ["Bearer undefined", "Bearer ", `Bearer ${secret ?? ""}`, undefined]) {
      const res = gatewayRefusal(req(header))!;
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "gateway-disabled" });
    }
  });

  it("is never cached", () => {
    expect(gatewayRefusal(req())!.headers.get("cache-control")).toBe("no-store");
  });

  it("the cron secret does not open the gateway, nor the gateway secret the cron", () => {
    process.env.GATEWAY_SECRET = "g4teway";
    process.env.CRON_SECRET = "cr0n";
    expect(gatewayRefusal(req("Bearer cr0n"))!.status).toBe(401);
    expect(verifyCronRequest(req("Bearer g4teway"))).toBe(false);
    expect(verifyCronRequest(req("Bearer cr0n"))).toBe(true);
  });
});
