import { describe, expect, it } from "vitest";
import { acceptTrackingNumber, canonicalTrackingNumber, sameTrackingNumber } from "@/lib/trackingNumber";
import { carrierById, checkTrackingNumber, nacexParts } from "@/lib/carriers";

// 17track plan R4-7, corrected by R4-9: two values. The LOCATOR is the
// carrier's form (whitespace and format characters removed, `-./` kept,
// upper-cased) — stored, shown, sent and pinned at Amphora. Its KEY (upper-
// case, only ASCII letters and digits) is the identity — the verifier's
// comparisons, the held checks and drizzle/0021's generated `number_key`.

describe("canonicalTrackingNumber", () => {
  it.each([
    ["1z\u00a0abc", "1ZABC", "1ZABC"], // NBSP
    ["1Z\ufeffABC", "1ZABC", "1ZABC"], // BOM (\p{Cf})
    ["1Z\u200bABC", "1ZABC", "1ZABC"], // zero-width space (\p{Cf})
    [" 1Z ABC ", "1ZABC", "1ZABC"],
    ["1z-AB.C/", "1Z-AB.C/", "1ZABC"],
    ["7280/13972666", "7280/13972666", "728013972666"],
    ["7280 /\u00a013972666", "7280/13972666", "728013972666"],
  ])("%j → locator %s, key %s", (raw, locator, key) => {
    expect(acceptTrackingNumber(raw)).toBe(locator);
    expect(acceptTrackingNumber(locator)).toBe(locator); // idempotent
    expect(canonicalTrackingNumber(raw)).toBe(key);
    expect(canonicalTrackingNumber(locator)).toBe(key);
  });

  it("is the SQL expression's result: only ASCII [A-Z0-9] survives", () => {
    for (const raw of ["ß1Z", "1Zé", "Ⅻ1Z", "１Ｚ"]) expect(canonicalTrackingNumber(raw)).toMatch(/^[A-Z0-9]*$/);
  });
});

describe("acceptTrackingNumber refuses what is not a tracking number", () => {
  it.each(["1Zé", "1Z#ABC", "1Z😀", "１Ｚ", "1Z_ABC", "1Z,ABC", "---", "   "])("%j", (raw) => {
    expect(acceptTrackingNumber(raw)).toBeNull();
  });

  it("sameTrackingNumber compares canonical forms; an empty one is no number", () => {
    expect(sameTrackingNumber("1z abc", "1ZABC")).toBe(true);
    expect(sameTrackingNumber("1ZABD", "1ZABC")).toBe(false);
    expect(sameTrackingNumber("--", "")).toBe(false);
    expect(sameTrackingNumber(null, "1ZABC")).toBe(false);
  });
});

describe("checkTrackingNumber: the portal and the server store the locator", () => {
  const order = { orderNumber: "#311174", id: "13221047697734" };
  it("returns the locator and builds the link from it", () => {
    const ups = carrierById("UPS")!;
    expect(checkTrackingNumber(ups, "1z 3ef3 226828092006", order)).toEqual({
      ok: true,
      number: "1Z3EF3226828092006",
      link: "https://www.ups.com/track?tracknum=1Z3EF3226828092006",
    });
  });

  it("refuses a character a tracking number cannot hold, before anything else is built", () => {
    expect(checkTrackingNumber(carrierById("UPS")!, "1Z3EF32268280920é6", order)).toEqual({ ok: false, reason: "invalid-tracking" });
  });

  it("the order's own reference is still named as such", () => {
    expect(checkTrackingNumber(carrierById("UPS")!, "#311174", order)).toEqual({ ok: false, reason: "order-number" });
  });

  it("NACEX (R4-9): the locator keeps its slash — stored and pinned as the carrier prints it", () => {
    expect(nacexParts("7280/13972666")).toEqual({ agency: "7280", note: "13972666" });
    expect(nacexParts("728013972666")).toBeNull();
    expect(nacexParts("13972666")).toBeNull();
    const nacex = checkTrackingNumber(carrierById("NACEX")!, "7280/13972666", order);
    expect(nacex).toEqual({
      ok: true,
      number: "7280/13972666",
      link: "https://www.nacex.es/seguimientoDetalle.do?agencia_origen=7280&numero_albaran=13972666&externo=N",
    });
  });
});
