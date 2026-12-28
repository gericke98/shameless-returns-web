import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { track17Register, track17TrackInfo, verifyWithCarrier } from "@/lib/carrierLookup";
import { carrierById } from "@/lib/carriers";

// Codex review: a body that fails AFTER the headers arrived (connection drop,
// timeout during arrayBuffer) escaped the lookup and made submit throw instead
// of sending the number to ops. Every failure is "unreadable".
describe("verifyWithCarrier", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["NACEX", "BPOST", "CORREOS"] as const)("is unreadable when %s's body cannot be read", async (verifier) => {
    process.env.USERNAME_CORREOS ??= "u";
    process.env.PASSWORD_CORREOS ??= "p";
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.reject(new Error("aborted")),
      json: () => Promise.reject(new Error("aborted")),
    }));
    const number = verifier === "NACEX" ? "7280/13972666" : "CE643871536BE";
    await expect(verifyWithCarrier(carrierById(verifier)!, number)).resolves.toBe("unreadable");
  });

  it("is unreadable when the request itself fails", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("ECONNRESET")));
    await expect(verifyWithCarrier(carrierById("NACEX")!, "7280/13972666")).resolves.toBe("unreadable");
  });
});

// 17track plan R4-1 / R4-4: the network half — what is sent (our proven key,
// the warehouse postcode where 17track requires it, the 17token header), and
// every failure as data, never a throw.
const fixture = (name: string) => JSON.parse(readFileSync(`tests/fixtures/track17/${name}.json`, "utf8"));

describe("17track requests", () => {
  const sent: Array<{ url: string; headers: any; body: any }> = [];
  const answer = (status: number, body: unknown) =>
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: status >= 200 && status < 300, status, json: async () => body };
    });
  afterEach(() => {
    vi.unstubAllGlobals();
    sent.length = 0;
    delete process.env.TRACK17_TOKEN;
  });

  it("no token: nothing is sent, the lookup is disabled and the verdict unreadable", async () => {
    answer(200, {});
    expect(await track17TrackInfo([{ number: "1Z3EF3226828092006", key: 100002 }])).toEqual({ kind: "disabled" });
    expect(await verifyWithCarrier(carrierById("UPS")!, "1Z3EF3226828092006")).toBe("unreadable");
    expect(sent).toEqual([]);
  });

  it("at submit 17track is only read, with our key: the UPS capture is verified", async () => {
    process.env.TRACK17_TOKEN = "t";
    answer(200, fixture("ups_real_1Z3EF3226828092006__gettrackinfo").response);
    expect(await verifyWithCarrier(carrierById("UPS")!, "1Z3EF3226828092006")).toBe("verified");
    expect(sent).toEqual([
      { url: "https://api.17track.net/track/v2.4/gettrackinfo", headers: expect.objectContaining({ "17token": "t" }), body: [{ number: "1Z3EF3226828092006", carrier: 100002 }] },
    ]);
  });

  it("GLS Spain registers with the warehouse postcode; an accepted or already-registered number is registered", async () => {
    process.env.TRACK17_TOKEN = "t";
    answer(200, fixture("gls_spain_real_610003228800080017__register_with_postcode").response);
    const out = await track17Register([{ number: "610003228800080017", key: 100189, postcode: "28110" }]);
    expect(sent[0].body).toEqual([{ number: "610003228800080017", carrier: 100189, destination_postal_code: "28110" }]);
    expect(out).toEqual({ kind: "answered", outcomes: [{ registered: true }] });
    answer(200, fixture("ups_real_1Z3EF3226828092006__register").response);
    expect(await track17Register([{ number: "1Z3EF3226828092006", key: 100002 }])).toEqual({ kind: "answered", outcomes: [{ registered: true }] });
  });

  it.each([
    [429, { kind: "rate-limited" }],
    [401, { kind: "failed", failure: "http-401" }],
    [503, { kind: "failed", failure: "http-503" }],
  ] as const)("HTTP %s is data, not a throw", async (status, expected) => {
    process.env.TRACK17_TOKEN = "t";
    answer(status, {});
    expect(await track17TrackInfo([{ number: "X1", key: 100002 }])).toEqual(expected);
    expect(await track17Register([{ number: "X1", key: 100002 }])).toEqual(expected);
  });

  it("a timeout is a failure; a body that is not JSON is malformed", async () => {
    process.env.TRACK17_TOKEN = "t";
    vi.stubGlobal("fetch", () => Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" })));
    expect(await track17Register([{ number: "X1", key: 100002 }])).toEqual({ kind: "failed", failure: "timeout" });
    vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError("x")) }));
    expect(await track17TrackInfo([{ number: "X1", key: 100002 }])).toEqual({ kind: "failed", failure: "malformed" });
  });
});
