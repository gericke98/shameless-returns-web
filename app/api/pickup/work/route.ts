// The Mac reader asks what to read (plan 2026-12-20-pickup-point-mac-reader.md
// §3). Signed request only. The Mac asks every hour; the server decides when
// reading starts, by the Madrid clock: from 09:00 Madrid, today's run; before
// that, the latest earlier run's pending items (a Mac that slept catches up).
// The Mac's own time zone and daylight saving play no part.
import { NextResponse } from "next/server";
import { madridDate } from "@/lib/returnWindow";
import { verifyReaderRequest } from "@/lib/server/pickupReaderAuth";
import { readerWork } from "@/lib/server/pickupReaderStore";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const grant = await verifyReaderRequest(req, "");
  if (!grant) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const now = new Date();
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", hour: "2-digit", hour12: false }).format(now));
  const today = madridDate(now);
  // The previous Madrid CALENDAR day (not now − 24 h, which differs across a DST change).
  const [y, m, d] = today.split("-").map(Number);
  const yesterday = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  const day = hour >= 9 ? today : yesterday;
  return NextResponse.json({ work: await readerWork(grant, day) });
}
