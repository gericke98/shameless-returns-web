import { describe, expect, it } from "vitest";
import { CARRIERS, carrierById, checkTrackingNumber, isOrderReference, nacexParts } from "@/lib/carriers";

// Each built link was opened in a browser on 2026-11-24 and lands on the
// number's tracking. These pin the exact shapes that were checked.
const CHECKED: Record<string, [string, string]> = {
  CORREOS: ["PQ0B7K0000043680128110B", "https://www.correos.es/es/es/herramientas/localizador/envios/detalle?tracking-number=PQ0B7K0000043680128110B"],
  DHL: ["CY444710999DE", "https://www.dhl.com/global-en/home/tracking.html?tracking-id=CY444710999DE&submit=1"],
  CTT: ["DB336280257PT", "https://appserver2.ctt.pt/feapl_2/app/open/objectSearch/objectSearch.jspx?objects=DB336280257PT"],
  NACEX: ["7280/13972666", "https://www.nacex.es/seguimientoDetalle.do?agencia_origen=7280&numero_albaran=13972666&externo=N"],
  ROYALMAIL: ["LE403951332GB", "https://www.royalmail.com/track-your-item#/tracking-results/LE403951332GB"],
  BPOST: ["CE643871536BE", "https://track.bpost.cloud/btr/web/#/search?itemCode=CE643871536BE&lang=en"],
  GLS: ["12345678901", "https://gls-group.com/ES/es/seguimiento-envio?match=12345678901"],
  ANPOST: ["CE123456789IE", "https://www.anpost.com/Post-Parcels/Track/History?item=CE123456789IE"],
  UPS: ["1Z999AA10123456784", "https://www.ups.com/track?tracknum=1Z999AA10123456784"],
  FEDEX: ["123456789012", "https://www.fedex.com/fedextrack/?trknbr=123456789012"],
};

describe("carrier tracking links", () => {
  it.each(Object.entries(CHECKED))("%s builds the link that was checked", (code, [n, url]) => {
    const c = carrierById(code)!;
    expect(c.link.kind).toBe("built");
    if (c.link.kind === "built") expect(c.link.build(n)).toBe(url);
  });

  it("every carrier has a link source, and the customer gives it only where we cannot build one", () => {
    const customer = CARRIERS.filter((c) => c.link.kind === "customer").map((c) => c.code);
    expect(customer.sort()).toEqual(["MRW", "OTHER"]);
  });

  it("option ids are unique; a service-specific option keeps its Amphora code (17track R4-1)", () => {
    const ids = CARRIERS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(carrierById("DHL_PARCEL_ES")!.code).toBe("DHL");
    expect(carrierById("GLS_ES")!.code).toBe("GLS");
    // Every code is one of the Amphora carriers that existed before the option ids.
    expect([...new Set(CARRIERS.map((c) => c.code))].sort()).toEqual(
      ["ANPOST", "BPOST", "CORREOS", "CTT", "DHL", "FEDEX", "GLS", "MRW", "NACEX", "OTHER", "ROYALMAIL", "SEUR", "UPS"]
    );
  });
});

describe("nacexParts", () => {
  it.each([["7280/13972666"], ["7280 / 13972666"], ["7280-13972666"]])("splits %s", (n) => {
    expect(nacexParts(n)).toEqual({ agency: "7280", note: "13972666" });
  });
  // "728013972666" is the canonical form of 7280/13972666 (17track R4-7): it splits.
  it("splits the canonical form 728013972666", () => expect(nacexParts("728013972666")).toEqual({ agency: "7280", note: "13972666" }));
  it.each([["13972666"], ["72/13972666"], ["ABCD/13972666"]])("refuses %s", (n) => {
    expect(nacexParts(n)).toBeNull();
  });
});

describe("isOrderReference", () => {
  const order = { orderNumber: "#313127", id: "13579117199686" };
  it.each(["313127", "#313127", " 313-127 ", "13579117199686"])("is the order's own reference: %s", (n) => {
    expect(isOrderReference(n, order)).toBe(true);
  });
  it.each(["CD0CPS0001314360028110S", "3131270", "7280/13972666", ""])("is not: %s", (n) => {
    expect(isOrderReference(n, order)).toBe(false);
  });
});

describe("checkTrackingNumber — the one check the portal and the server share", () => {
  const order = { orderNumber: "#313127", id: "13579117199686" };
  const dhl = carrierById("DHL")!;
  it.each([
    [dhl, { n: 1 }, "empty-tracking"],
    [dhl, "   ", "empty-tracking"],
    [dhl, "1".repeat(65), "too-long"],
    [dhl, "#313127", "order-number"],
    [carrierById("NACEX")!, "13972666", "wrong-format"],
  ] as const)("%#: refuses with %s", (carrier, raw, reason) => {
    expect(checkTrackingNumber(carrier, raw, order)).toEqual({ ok: false, reason });
  });

  it("returns the trimmed number and our link, or no link where the customer gives it", () => {
    expect(checkTrackingNumber(dhl, " CY444710999DE ", order)).toEqual({
      ok: true,
      number: "CY444710999DE",
      link: "https://www.dhl.com/global-en/home/tracking.html?tracking-id=CY444710999DE&submit=1",
    });
    expect(checkTrackingNumber(carrierById("OTHER")!, "X1", order)).toEqual({ ok: true, number: "X1", link: null });
  });
});
