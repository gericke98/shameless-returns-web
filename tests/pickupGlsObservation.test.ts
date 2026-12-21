import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { allowListGls, evidenceHash, newestEventAt, readGls } from "@/lib/pickup/glsObservation";

// Six live GLS answers captured on 2026-12-20 (PII stripped), plan
// docs/superpowers/plans/2026-12-20-pickup-point-mac-reader.md, step 0.
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(`docs/superpowers/plans/2026-12-20-pickup-point-alert/fixtures/gls-v5-${name}.json`, "utf8")
  );

const read = (name: string) => {
  const r = allowListGls(fixture(name));
  if (!r.ok) throw new Error(r.detail);
  return readGls(r.observation);
};

describe("readGls, from GLS's current state", () => {
  it("a parcel waiting at a shop gives the shop and GLS's own date, unchanged", () => {
    const r = read("waiting-at-shop");
    expect(r.kind).toBe("at_point");
    if (r.kind !== "at_point") return;
    expect(r.deadline).toBe("2026-12-26");
    expect(r.point.name).toBe("PS IBA SAT VIGO");
    expect(r.point.locality).toBe("Vigo");
    expect(r.point.schedules.length).toBeGreaterThan(0);
  });

  it("absent, then redirected to a shop: waiting, by the current state", () => {
    const r = read("absent-then-redirected-waiting");
    expect(r.kind).toBe("at_point");
  });

  it("an incidence is only an incidence: no failed-attempt meaning is inferred", () => {
    expect(read("absent-no-shop")).toEqual({ kind: "incidence" });
  });

  it("a delivered state after a shop deposit is a carrier report, nothing more (#315066)", () => {
    expect(read("collected-from-shop")).toEqual({ kind: "carrier_reported_delivered" });
    expect(read("absent-redirected-collected")).toEqual({ kind: "carrier_reported_delivered" });
  });

  it("picked by GLS is in transit", () => {
    expect(read("picked-in-transit")).toEqual({ kind: "in_transit" });
  });

  it("an unmapped state is unknown, never a guess", () => {
    const body = fixture("waiting-at-shop");
    body.found.state.code = "returnedToSender";
    const r = allowListGls(body);
    expect(r.ok && readGls(r.observation)).toEqual({ kind: "unknown", reason: "GLS state returnedToSender is not mapped" });
  });

  it("at a shop without GLS's date is unknown: no date is computed", () => {
    const body = fixture("waiting-at-shop");
    body.found.state.parcelShopExpirationDate = null;
    const r = allowListGls(body);
    expect(r.ok && readGls(r.observation).kind).toBe("unknown");
  });
});

describe("allowListGls", () => {
  it("drops everything outside the allow-list, nested fields included", () => {
    const body = fixture("waiting-at-shop");
    body.found.destination = { emails: [{ address: "x@example.com" }], phones: [{ number: "600000000" }] };
    body.found.state.parcelShop = { codeQr: "SECRET-QR" };
    body.found.state.info = "free text";
    body.found.parcelShop.phones = ["600000000"];
    body.found.parcelShop.address.location = { geometry: { coordinates: [1, 2] } };
    body.found.tracking[0].extra = "x";
    const r = allowListGls(body);
    expect(r.ok).toBe(true);
    const kept = JSON.stringify(r.ok && r.observation);
    for (const leaked of ["example.com", "600000000", "SECRET-QR", "free text", "coordinates", "extra"]) {
      expect(kept).not.toContain(leaked);
    }
  });

  it("refuses an answer that does not have GLS's shape", () => {
    expect(allowListGls({ found: { state: {} } }).ok).toBe(false);
    expect(allowListGls(null).ok).toBe(false);
  });
});

describe("ordering and evidence", () => {
  it("newestEventAt is the latest event regardless of array order", () => {
    const r = allowListGls(fixture("absent-redirected-collected"));
    expect(r.ok && newestEventAt(r.observation)).toBe("2026-12-19T13:54:00.000Z");
  });

  it("evidenceHash ignores key order and moves on any value change", () => {
    expect(evidenceHash({ a: 1, b: [1, 2] })).toBe(evidenceHash({ b: [1, 2], a: 1 }));
    expect(evidenceHash({ deadline: "2026-12-26" })).not.toBe(evidenceHash({ deadline: "2026-12-27" }));
  });
});

describe("toFoundShape", () => {
  it("round-trips through the allow-list unchanged", async () => {
    const { toFoundShape } = await import("@/lib/pickup/glsObservation");
    const r = allowListGls(fixture("waiting-at-shop"));
    if (!r.ok) throw new Error(r.detail);
    const again = allowListGls({ found: toFoundShape(r.observation) });
    expect(again.ok && again.observation).toEqual(r.observation);
  });
});

describe("Codex code review B7, M8, m1", () => {
  const edited = (edit: (f: any) => void) => {
    const body = fixture("waiting-at-shop");
    edit(body.found);
    const r = allowListGls(body);
    if (!r.ok) throw new Error(r.detail);
    return r.observation;
  };

  it("deliveredOnParcel as the CURRENT state is unknown, never waiting", () => {
    const r = readGls(edited((f) => (f.state.code = "deliveredOnParcel")));
    expect(r.kind).toBe("unknown");
  });

  it("an impossible calendar date is unknown, not a deadline", () => {
    const r = readGls(edited((f) => (f.state.parcelShopExpirationDate = "2026-02-31")));
    expect(r.kind).toBe("unknown");
  });

  it("event descriptions are not kept", () => {
    const o = edited((f) => (f.tracking[0].description = "Llamar al 600 000 000"));
    expect(JSON.stringify(o)).not.toContain("600 000 000");
    expect(Object.keys(o.events[0]).sort()).toEqual(["at", "code"]);
  });
});
