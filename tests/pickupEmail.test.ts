import { describe, expect, it } from "vitest";
import { buildPickupNoticeEmail, pickupDateLabel, type PickupNoticeContent } from "@/lib/emails";

// Built from the #315090 capture (fixtures/gls-v5-waiting-at-shop.json).
const content: PickupNoticeContent = {
  purpose: "first",
  orderName: "#315090",
  point: {
    name: "PS IBA SAT VIGO",
    street: "Avenida de García Barbón 101",
    postalCode: "36201",
    locality: "Vigo",
    schedules: ["L a V, 10:00 a 14:00 y 17:00 a 20:00"],
  },
  deadline: "2026-12-26",
  trackingUrl: "https://mygls.gls-spain.es/e/000/36201",
};

describe("buildPickupNoticeEmail", () => {
  it("says where, GLS's own last day, the hours as GLS gives them, and how to collect", () => {
    const e = buildPickupNoticeEmail(content, "es");
    expect(e.Subject).toBe("Tu pedido #315090 te espera en un punto de recogida");
    for (const part of ["PS IBA SAT VIGO", "Avenida de García Barbón 101", "36201 Vigo", "26 de diciembre", "L a V, 10:00 a 14:00 y 17:00 a 20:00", "código QR", content.trackingUrl]) {
      expect(e.TextBody).toContain(part);
      expect(e.HtmlBody).toContain(part);
    }
  });

  it("promises nothing GLS did not say: no weekday, no computed date, no ID requirement", () => {
    const e = buildPickupNoticeEmail(content, "es");
    expect(e.TextBody).not.toMatch(/sábado|DNI|identificaci/i);
    expect(buildPickupNoticeEmail(content, "en").TextBody).not.toMatch(/saturday|\bID\b|passport/i);
  });

  it("the reminder names the date in its subject", () => {
    expect(buildPickupNoticeEmail({ ...content, purpose: "reminder" }, "en").Subject).toBe(
      "Reminder: your order is waiting for you until 26 December"
    );
  });

  it("escapes carrier text in the HTML", () => {
    const e = buildPickupNoticeEmail({ ...content, point: { ...content.point, name: "<b>x</b>" } }, "en");
    expect(e.HtmlBody).not.toContain("<b>x</b>");
    expect(e.TextBody).toContain("<b>x</b>");
  });

  it("reads the date as a calendar date", () => {
    expect(pickupDateLabel("2026-01-01", "es")).toBe("1 de enero");
    expect(pickupDateLabel("2026-12-31", "en")).toBe("31 December");
  });
});
