import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { track17Item, track17Registration, track17Verdict } from "@/lib/trackingVerification";
import { CARRIERS, carrierById } from "@/lib/carriers";

// 17track plan R3-1 (Santi: existence at the carrier only), pinned to real
// v2.4 answers captured 3 Dec 2026 (tests/fixtures/track17, copied from the
// shameless-agent session's capture; no personal data in them).

const fixture = (name: string) => JSON.parse(readFileSync(`tests/fixtures/track17/${name}.json`, "utf8"));
const verdictOf = (name: string) => {
  const { request, response } = fixture(name);
  return track17Verdict(track17Item(response, request.number, request.carrier), request.number, request.carrier);
};

describe("track17Verdict over the captures", () => {
  it.each([
    ["ups_real_1Z3EF3226828092006__gettrackinfo", "UPS delivered, 15 events"],
    ["gls_spain_real_610003228800080017__gettrackinfo", "GLS Spain delivered, 12 events"],
    ["dhl_parcel_es_real_JJD00026866038333887001__gettrackinfo", "DHL Parcel ES, Exception_Returning, 11 events"],
  ])("%s → verified (%s): it exists at the carrier", (name) => {
    expect(verdictOf(name)).toBe("verified");
  });

  it.each([
    ["ctt_ordernumber_311595__gettrackinfo", "an order number: NotFound_Other, 0 events"],
    ["ctt_ordernumber_313127__gettrackinfo", "an order number: NotFound_Other, 0 events"],
    ["ctt_wrongkey_ups_DD516270548PT__gettrackinfo", "a real CTT number under UPS's key"],
    ["ctt_madeup__gettrackinfo", "a made-up CTT number: rejected -18019909"],
    ["ctt_real_DD516270548PT__gettrackinfo", "the real CTT number: rejected -18019909 (no events yet)"],
  ])("%s → unreadable (%s)", (name) => {
    expect(verdictOf(name)).toBe("unreadable");
  });

  it("correlated by number AND key, never by position: another key's or another number's item proves nothing", () => {
    const { response } = fixture("ups_real_1Z3EF3226828092006__gettrackinfo");
    expect(track17Item(response, "1Z3EF3226828092006", 100392)).toBeNull();
    expect(track17Item(response, "1Z3EF3226828092007", 100002)).toBeNull();
    const item = track17Item(response, "1z 3ef3226828092006", 100002)!;
    expect(track17Verdict(item, "1Z3EF3226828092006", 100392)).toBe("unreadable");
    expect(track17Verdict(item, "1Z3EF3226828092006", 100002)).toBe("verified");
  });

  it("NotFound_InvalidCode is unknown; a missing status, no events or an unparseable time is unreadable", () => {
    const { response } = fixture("ups_real_1Z3EF3226828092006__gettrackinfo");
    const base = track17Item(response, "1Z3EF3226828092006", 100002)!;
    const variant = (f: (i: any) => void) => {
      const copy = structuredClone(base);
      f(copy);
      return track17Verdict(copy, "1Z3EF3226828092006", 100002);
    };
    expect(variant((i) => (i.track_info.latest_status = { status: "NotFound", sub_status: "NotFound_InvalidCode" }))).toBe("unknown");
    expect(variant((i) => (i.track_info.latest_status = { status: "NotFound", sub_status: "NotFound_Other" }))).toBe("unreadable");
    expect(variant((i) => delete i.track_info.latest_status)).toBe("unreadable");
    expect(variant((i) => (i.track_info.tracking.providers[0].events = []))).toBe("unreadable");
    expect(variant((i) => i.track_info.tracking.providers[0].events.forEach((e: any) => (e.time_iso = "yesterday")))).toBe("unreadable");
    expect(variant((i) => delete i.track_info.tracking)).toBe("unreadable");
    expect(track17Verdict(null, "1Z3EF3226828092006", 100002)).toBe("unreadable");
  });
});

describe("track17Registration over the captures (R4-4): register is never evidence", () => {
  const reg = (name: string) => {
    const { request, response } = fixture(name);
    const r = Array.isArray(request) ? request[0] : request;
    return track17Registration(response, r.number, r.carrier);
  };
  it("accepted (even an order number, origin 2) or already registered → registered", () => {
    expect(reg("ctt_ordernumber_311595__register")).toEqual({ registered: true });
    expect(reg("ctt_madeup__register")).toEqual({ registered: true });
    expect(reg("ups_real_1Z3EF3226828092006__register")).toEqual({ registered: true }); // -18019901
    expect(reg("gls_spain_real_610003228800080017__register_with_postcode")).toEqual({ registered: true });
  });
  it("GLS Spain without the postcode is refused as such; anything unrecognised is malformed", () => {
    expect(reg("gls_spain_real_610003228800080017__register")).toEqual({ registered: false, failure: "postcode-required" });
    expect(track17Registration({ code: -1 }, "X", 1)).toEqual({ registered: false, failure: "malformed" });
    expect(track17Registration({ code: 0, data: { accepted: [], rejected: [{ number: "X", error: { code: -18019999 } }] } }, "X", 1)).toEqual({
      registered: false,
      failure: "code:-18019999",
    });
  });
});

describe("enabled carriers (R4-1): only proven keys", () => {
  it("UPS 100002, DHL Parcel ES 100392, GLS Spain 100189 (+postcode); nothing else asks 17track", () => {
    const enabled = CARRIERS.filter((c) => c.verify === "track17").map((c) => [c.id, c.code, c.track17Key, c.track17Postcode ?? false]);
    expect(enabled).toEqual([
      ["GLS_ES", "GLS", 100189, true],
      ["DHL_PARCEL_ES", "DHL", 100392, false],
      ["UPS", "UPS", 100002, false],
    ]);
    expect(carrierById("CTT")!.verify).toBeUndefined();
    expect(carrierById("DHL")!.verify).toBeUndefined();
    expect(carrierById("GLS")!.verify).toBeUndefined();
  });
});
