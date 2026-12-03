import { describe, expect, it } from "vitest";
import { acceptTrackingNumber, canonicalTrackingNumber, sameTrackingNumber } from "@/lib/trackingNumber";
import { carrierByCode, checkTrackingNumber, nacexParts } from "@/lib/carriers";

// 17track plan R4-7: ONE identity for a carrier number — upper-case, only
// ASCII letters and digits — shared by the verifier, the stored locator, the
// carrier requests and drizzle/0021's generated `number_key`.

describe("canonicalTrackingNumber", () => {
  it.each([
    ["1z abc", "1ZABC"], // NBSP
    ["1Z﻿ABC", "1ZABC"], // BOM (\p{Cf})
    ["1Z​ABC", "1ZABC"], // zero-width space (\p{Cf})
    [" 1Z ABC ", "1ZABC"],
    ["1Z-AB.C/", "1ZABC"],
    ["7280/13972666", "728013972666"],
  ])("%j → %s", (raw, canonical) => {
    expect(canonicalTrackingNumber(raw)).toBe(canonical);
    expect(acceptTrackingNumber(raw)).toBe(canonical);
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

describe("checkTrackingNumber: the portal and the server store the canonical number", () => {
  const order = { orderNumber: "#311174", id: "13221047697734" };
  it("returns the canonical number and builds the link from it", () => {
    const ups = carrierByCode("UPS")!;
    expect(checkTrackingNumber(ups, "1z 3ef3 226828092006", order)).toEqual({
      ok: true,
      number: "1Z3EF3226828092006",
      link: "https://www.ups.com/track?tracknum=1Z3EF3226828092006",
    });
  });

  it("refuses a character a tracking number cannot hold, before anything else is built", () => {
    expect(checkTrackingNumber(carrierByCode("UPS")!, "1Z3EF32268280920é6", order)).toEqual({ ok: false, reason: "invalid-tracking" });
  });

  it("the order's own reference is still named as such", () => {
    expect(checkTrackingNumber(carrierByCode("UPS")!, "#311174", order)).toEqual({ ok: false, reason: "order-number" });
  });

  it("NACEX: agency and note read from the canonical number", () => {
    expect(nacexParts("7280/13972666")).toEqual({ agency: "7280", note: "13972666" });
    expect(nacexParts("728013972666")).toEqual({ agency: "7280", note: "13972666" });
    expect(nacexParts("13972666")).toBeNull();
    const nacex = checkTrackingNumber(carrierByCode("NACEX")!, "7280/13972666", order);
    expect(nacex).toEqual({
      ok: true,
      number: "728013972666",
      link: "https://www.nacex.es/seguimientoDetalle.do?agencia_origen=7280&numero_albaran=13972666&externo=N",
    });
  });
});
