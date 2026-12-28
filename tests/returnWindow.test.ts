import { describe, expect, it } from "vitest";
import { madridMidnight, receivedOn, returnWindow, RETURN_WINDOW_DAYS } from "@/lib/returnWindow";

// The return window (Santi, 2026-12-07): 15 calendar days from the day the
// order was RECEIVED, in Madrid's calendar; Black Friday 2026 orders (placed
// 18 Nov – 2 Dec) until 10 Jan 2027; no delivery date → support.

const delivered = (at: string) => [{ status: "SUCCESS", deliveredAt: at }];
const at = (iso: string) => new Date(iso);

describe("returnWindow: 15 days from reception", () => {
  it("is 15", () => expect(RETURN_WINDOW_DAYS).toBe(15));

  // Delivered Thu 5 Mar 2026 (CET, UTC+1) → open through Fri 20 Mar 23:59:59 Madrid.
  const order = { orderedAt: at("2026-03-01T10:00:00Z"), fulfillments: delivered("2026-03-05T09:00:00Z") };

  it("is open on the last day, until 23:59:59 Madrid", () => {
    expect(returnWindow(order, at("2026-03-20T22:59:59Z")).kind).toBe("open");
  });
  it("closes at 00:00 Madrid on the 16th day", () => {
    const v = returnWindow(order, at("2026-03-20T23:00:00Z"));
    expect(v).toEqual({ kind: "closed", deadline: at("2026-03-20T23:00:00Z") });
  });

  it("counts the Madrid calendar day of delivery, not the UTC one", () => {
    // 23:30Z on 5 Mar is 00:30 on 6 Mar in Madrid → the window runs to 21 Mar.
    const late = { orderedAt: at("2026-03-01T10:00:00Z"), fulfillments: delivered("2026-03-05T23:30:00Z") };
    expect(returnWindow(late, at("2026-03-21T12:00:00Z")).kind).toBe("open");
    expect(returnWindow(late, at("2026-03-21T23:00:00Z")).kind).toBe("closed");
  });

  it("uses Madrid summer time (UTC+2) for the deadline", () => {
    // Delivered 1 Jul → last day 16 Jul; closes 00:00 CEST 17 Jul = 22:00Z 16 Jul.
    const summer = { orderedAt: at("2026-06-28T10:00:00Z"), fulfillments: delivered("2026-07-01T10:00:00Z") };
    expect(returnWindow(summer, at("2026-07-16T21:59:59Z")).kind).toBe("open");
    expect(returnWindow(summer, at("2026-07-16T22:00:00Z")).kind).toBe("closed");
  });

  it("is open before the order is old enough to matter", () => {
    expect(returnWindow(order, at("2026-03-06T10:00:00Z")).kind).toBe("open");
  });
});

describe("returnWindow: Black Friday 2026", () => {
  // Closes at 00:00 Madrid (CET) on 11 Jan 2027 = 23:00Z on 10 Jan.
  const BF_END = at("2027-01-10T23:00:00Z");
  const bf = (orderedAt: string, deliveredAt: string) => ({ orderedAt: at(orderedAt), fulfillments: delivered(deliveredAt) });

  it("an order placed on the first day keeps it open until 10 Jan 23:59:59 Madrid", () => {
    const o = bf("2026-11-18T08:00:00Z", "2026-11-20T10:00:00Z");
    expect(returnWindow(o, at("2027-01-10T22:59:59Z")).kind).toBe("open");
    expect(returnWindow(o, BF_END)).toEqual({ kind: "closed", deadline: BF_END });
  });

  it("an order placed on the last day (2 Dec, Madrid) is covered", () => {
    // 22:30Z on 2 Dec is 23:30 on 2 Dec in Madrid.
    const o = bf("2026-12-02T22:30:00Z", "2026-12-04T10:00:00Z");
    expect(returnWindow(o, at("2027-01-05T12:00:00Z")).kind).toBe("open");
  });

  it("an order placed just after midnight on 3 Dec (Madrid) is not", () => {
    // 23:30Z on 2 Dec is 00:30 on 3 Dec in Madrid.
    const o = bf("2026-12-02T23:30:00Z", "2026-12-04T10:00:00Z");
    // 15 days from 4 Dec → closes 00:00 Madrid on 20 Dec.
    expect(returnWindow(o, at("2026-12-19T22:59:59Z")).kind).toBe("open");
    expect(returnWindow(o, at("2026-12-19T23:00:00Z")).kind).toBe("closed");
  });

  it("an order placed the day before (17 Nov) is not", () => {
    const o = bf("2026-11-17T12:00:00Z", "2026-11-19T10:00:00Z");
    expect(returnWindow(o, at("2026-12-10T12:00:00Z")).kind).toBe("closed");
  });

  it("the later deadline wins: a campaign order received late keeps its 15 days", () => {
    // Placed 2 Dec, received 30 Dec → 15 days runs to 14 Jan, past 10 Jan.
    const o = bf("2026-12-02T10:00:00Z", "2026-12-30T10:00:00Z");
    expect(returnWindow(o, at("2027-01-14T12:00:00Z")).kind).toBe("open");
    expect(returnWindow(o, at("2027-01-14T23:00:00Z")).kind).toBe("closed");
  });

  it("a campaign order with no delivery date still goes to support", () => {
    const o = { orderedAt: at("2026-11-25T10:00:00Z"), fulfillments: [{ status: "SUCCESS", deliveredAt: null }] };
    expect(returnWindow(o, at("2026-12-07T10:00:00Z"))).toEqual({ kind: "no-delivery-date" });
  });
});

describe("receivedOn", () => {
  it("is null with no fulfillments", () => expect(receivedOn([])).toBeNull());
  it("is null while any live fulfillment has no delivery date", () => {
    expect(
      receivedOn([
        { status: "SUCCESS", deliveredAt: "2026-11-20T10:00:00Z" },
        { status: "SUCCESS", deliveredAt: null },
      ])
    ).toBeNull();
  });
  it("is the LAST parcel's delivery when every live one arrived", () => {
    expect(
      receivedOn([
        { status: "SUCCESS", deliveredAt: "2026-11-20T10:00:00Z" },
        { status: "SUCCESS", deliveredAt: "2026-11-24T10:00:00Z" },
      ])
    ).toEqual(at("2026-11-24T10:00:00Z"));
  });
  it("ignores a cancelled fulfillment (it never shipped)", () => {
    expect(
      receivedOn([
        { status: "CANCELLED", deliveredAt: null },
        { status: "SUCCESS", deliveredAt: "2026-11-20T10:00:00Z" },
      ])
    ).toEqual(at("2026-11-20T10:00:00Z"));
  });
  it("is null when every fulfillment was cancelled", () => {
    expect(receivedOn([{ status: "CANCELLED", deliveredAt: null }])).toBeNull();
  });
});

describe("madridMidnight", () => {
  it("is 23:00Z the day before in winter and 22:00Z in summer", () => {
    expect(madridMidnight("2027-01-11")).toEqual(at("2027-01-10T23:00:00Z"));
    expect(madridMidnight("2026-07-17")).toEqual(at("2026-07-16T22:00:00Z"));
  });
  it("handles the DST change days", () => {
    // 29 Mar 2026: clocks go forward at 02:00 CET; midnight is still CET.
    expect(madridMidnight("2026-03-29")).toEqual(at("2026-03-28T23:00:00Z"));
    expect(madridMidnight("2026-03-30")).toEqual(at("2026-03-29T22:00:00Z"));
    // 25 Oct 2026: clocks go back at 03:00 CEST; midnight is still CEST.
    expect(madridMidnight("2026-10-25")).toEqual(at("2026-10-24T22:00:00Z"));
    expect(madridMidnight("2026-10-26")).toEqual(at("2026-10-25T23:00:00Z"));
  });
});

// drizzle/0038: a person's extension of ONE order (scripts/extend-window.ts).
describe("returnWindow: a per-order extension", () => {
  const order = { orderedAt: at("2026-03-01T10:00:00Z"), fulfillments: delivered("2026-03-05T09:00:00Z") };

  it("keeps the order open through the end of its last Madrid day", () => {
    const extended = { ...order, extendedUntil: "2026-04-10" };
    expect(returnWindow(extended, at("2026-04-10T21:59:59Z")).kind).toBe("open"); // 23:59:59 CEST
    expect(returnWindow(extended, at("2026-04-10T22:00:00Z"))).toEqual({ kind: "closed", deadline: at("2026-04-10T22:00:00Z") });
  });

  it("never shortens a window: an earlier day leaves the standard deadline", () => {
    const earlier = { ...order, extendedUntil: "2026-03-10" };
    expect(returnWindow(earlier, at("2026-03-15T12:00:00Z")).kind).toBe("open");
    expect(returnWindow(earlier, at("2026-03-20T23:00:00Z")).kind).toBe("closed");
  });

  it("beats a campaign when it is later, and loses to it when earlier", () => {
    const bf = { orderedAt: at("2026-11-25T10:00:00Z"), fulfillments: delivered("2026-11-28T10:00:00Z") };
    expect(returnWindow({ ...bf, extendedUntil: "2027-01-21" }, at("2027-01-15T12:00:00Z")).kind).toBe("open");
    expect(returnWindow({ ...bf, extendedUntil: "2027-01-21" }, at("2027-01-21T22:59:59Z")).kind).toBe("open");
    expect(returnWindow({ ...bf, extendedUntil: "2026-12-20" }, at("2027-01-05T12:00:00Z")).kind).toBe("open");
  });

  it("opens an order with no delivery date: the person decided for this order", () => {
    const undelivered = { orderedAt: at("2026-03-01T10:00:00Z"), fulfillments: [{ status: "SUCCESS", deliveredAt: null }], extendedUntil: "2026-04-01" };
    expect(returnWindow(undelivered, at("2026-03-30T12:00:00Z")).kind).toBe("open");
    expect(returnWindow(undelivered, at("2026-04-02T12:00:00Z")).kind).toBe("closed");
    expect(returnWindow({ ...undelivered, extendedUntil: null }, at("2026-03-30T12:00:00Z")).kind).toBe("no-delivery-date");
  });
});
